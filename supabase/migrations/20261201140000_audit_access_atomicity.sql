BEGIN;

ALTER TABLE public.socios_y_clientes
  ADD COLUMN IF NOT EXISTS frecuencia_efectiva_desde date NOT NULL DEFAULT public.fn_hoy_mx();
COMMENT ON COLUMN public.socios_y_clientes.frecuencia_efectiva_desde IS
  'Fecha local desde la que aplica la frecuencia de aportación actual.';

-- Existing loans keep their already-recorded interest. New 15-day periods start
-- from this migration date for them; new loans start from their disbursement date.
ALTER TABLE public.prestamos
  ADD COLUMN IF NOT EXISTS fecha_ultimo_calculo_interes date;
ALTER TABLE public.prestamos
  ADD COLUMN IF NOT EXISTS periodos_interes_calculados integer NOT NULL DEFAULT 0;
UPDATE public.prestamos
   SET fecha_ultimo_calculo_interes = COALESCE(fecha_ultimo_calculo_interes, public.fn_hoy_mx()),
       periodos_interes_calculados = FLOOR(
         GREATEST(public.fn_hoy_mx() - fecha_desembolso, 0)::numeric / 15
       )::integer;
ALTER TABLE public.prestamos
  ALTER COLUMN fecha_ultimo_calculo_interes SET DEFAULT public.fn_hoy_mx(),
  ALTER COLUMN fecha_ultimo_calculo_interes SET NOT NULL;
ALTER TABLE public.prestamos
  DROP CONSTRAINT IF EXISTS prestamos_periodos_interes_calculados_check;
ALTER TABLE public.prestamos
  ADD CONSTRAINT prestamos_periodos_interes_calculados_check
  CHECK (periodos_interes_calculados >= 0);
COMMENT ON COLUMN public.prestamos.fecha_ultimo_calculo_interes IS
  'Último corte de interés acumulado. Los préstamos previos a esta migración conservan el interés ya guardado; los nuevos empiezan en su fecha de entrega.';
COMMENT ON COLUMN public.prestamos.periodos_interes_calculados IS
  'Corte de compatibilidad: periodos de 15 días ya procesados; se mantiene sincronizado con fecha_ultimo_calculo_interes.';

CREATE OR REPLACE FUNCTION public.fn_proteger_prestamo()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
     OR OLD.owner_id IS DISTINCT FROM NEW.owner_id
     OR OLD.ciclo_id IS DISTINCT FROM NEW.ciclo_id
     OR OLD.participante_id IS DISTINCT FROM NEW.participante_id
     OR OLD.fecha_desembolso IS DISTINCT FROM NEW.fecha_desembolso
     OR OLD.fecha_vencimiento IS DISTINCT FROM NEW.fecha_vencimiento
     OR OLD.capital_original IS DISTINCT FROM NEW.capital_original
     OR OLD.plazo_semanas IS DISTINCT FROM NEW.plazo_semanas
     OR OLD.tasa_interes IS DISTINCT FROM NEW.tasa_interes
     OR OLD.metodo_pago_desembolso IS DISTINCT FROM NEW.metodo_pago_desembolso
     OR OLD.nota IS DISTINCT FROM NEW.nota
     OR OLD.p_id IS DISTINCT FROM NEW.p_id
     OR OLD.creado_at IS DISTINCT FROM NEW.creado_at THEN
    RAISE EXCEPTION 'Los datos originales del préstamo son inmutables.';
  END IF;
  IF (OLD.interes_total IS DISTINCT FROM NEW.interes_total
      OR OLD.fecha_ultimo_calculo_interes IS DISTINCT FROM NEW.fecha_ultimo_calculo_interes
      OR OLD.periodos_interes_calculados IS DISTINCT FROM NEW.periodos_interes_calculados)
     AND (pg_catalog.current_setting('app.actualizar_interes_prestamo', true) IS DISTINCT FROM 'on'
          AND pg_catalog.current_setting('mi_caja.interes_prestamo', true) IS DISTINCT FROM 'on'
          OR auth.uid() IS DISTINCT FROM OLD.owner_id) THEN
    RAISE EXCEPTION 'Los réditos solo cambian mediante una operación autorizada.';
  END IF;
  IF OLD.estado IS DISTINCT FROM NEW.estado
     AND pg_catalog.current_setting('app.estado_prestamo', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'El estado del préstamo solo cambia desde una operación autorizada.';
  END IF;
  IF OLD.estado = 'anulado' AND NEW.estado IS DISTINCT FROM 'anulado' THEN
    RAISE EXCEPTION 'Un préstamo anulado no puede reactivarse.';
  END IF;
  RETURN NEW;
END;
$$;

-- A password-change requirement is authoritative server-side app metadata.
-- Clients cannot write raw_app_meta_data; changing the real password clears it.
CREATE OR REPLACE FUNCTION public.fn_mi_caja_actualizar_bandera_contrasena()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.raw_app_meta_data := COALESCE(NEW.raw_app_meta_data, '{}'::jsonb)
      || pg_catalog.jsonb_build_object(
        'mi_caja_requiere_cambio_contrasena',
        COALESCE(NEW.raw_user_meta_data->>'must_change_password', 'false') = 'true'
      );
  ELSIF OLD.encrypted_password IS DISTINCT FROM NEW.encrypted_password THEN
    NEW.raw_app_meta_data := COALESCE(NEW.raw_app_meta_data, '{}'::jsonb)
      || pg_catalog.jsonb_build_object('mi_caja_requiere_cambio_contrasena', false);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_mi_caja_actualizar_bandera_contrasena() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS mi_caja_access_gate_on_auth_insert ON auth.users;
CREATE TRIGGER mi_caja_access_gate_on_auth_insert
BEFORE INSERT ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.fn_mi_caja_actualizar_bandera_contrasena();
DROP TRIGGER IF EXISTS mi_caja_access_gate_on_password_change ON auth.users;
CREATE TRIGGER mi_caja_access_gate_on_password_change
BEFORE UPDATE OF encrypted_password ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.fn_mi_caja_actualizar_bandera_contrasena();

-- Migrate any existing client-side marker into the server-managed metadata.
UPDATE auth.users AS u
   SET raw_app_meta_data = COALESCE(u.raw_app_meta_data, '{}'::jsonb)
     || pg_catalog.jsonb_build_object('mi_caja_requiere_cambio_contrasena', true)
 WHERE u.raw_user_meta_data->>'must_change_password' = 'true'
   AND u.raw_app_meta_data->>'mi_caja_requiere_cambio_contrasena' IS DISTINCT FROM 'true';

CREATE OR REPLACE FUNCTION public.fn_mi_caja_usuario_listo()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM auth.users AS u
     WHERE u.id = auth.uid()
       AND COALESCE(u.raw_app_meta_data->>'mi_caja_requiere_cambio_contrasena', 'false') <> 'true'
  );
$$;

CREATE OR REPLACE FUNCTION public.mi_caja_requiere_cambio_contrasena()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT NOT public.fn_mi_caja_usuario_listo(); $$;

CREATE OR REPLACE FUNCTION public.fn_mi_caja_exigir_acceso()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  IF NOT public.fn_mi_caja_usuario_listo() THEN
    RAISE EXCEPTION 'Debes cambiar tu contraseña antes de consultar o modificar la caja.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_acumular_interes_prestamo(
  p_prestamo_id uuid,
  p_fecha date
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_prestamo public.prestamos%ROWTYPE;
  v_periodos integer;
  v_fecha_corte date;
  v_capital numeric(14,2);
  v_interes_total numeric(14,2) := 0;
  v_interes_periodo numeric(14,2);
  v_ultimo_abono date;
BEGIN
  PERFORM public.fn_mi_caja_exigir_acceso();
  IF v_owner IS NULL OR p_prestamo_id IS NULL OR p_fecha IS NULL THEN
    RAISE EXCEPTION 'Préstamo, sesión y fecha son obligatorios.';
  END IF;
  SELECT p.* INTO v_prestamo
    FROM public.prestamos p
   WHERE p.id = p_prestamo_id AND p.owner_id = v_owner
   FOR UPDATE;
  IF NOT FOUND OR v_prestamo.estado <> 'activo' THEN
    RAISE EXCEPTION 'Préstamo activo no encontrado.';
  END IF;
  SELECT max(t.fecha_operacion) INTO v_ultimo_abono
    FROM public.transacciones t
   WHERE t.owner_id = v_owner AND t.prestamo_id = p_prestamo_id
     AND t.tipo_movimiento = 'abono_prestamo' AND t.anulado = false;
  IF v_ultimo_abono IS NOT NULL AND p_fecha < v_ultimo_abono THEN
    RAISE EXCEPTION 'La fecha del abono debe ser igual o posterior al último pago de este préstamo.';
  END IF;
  IF p_fecha > public.fn_hoy_mx() THEN
    RAISE EXCEPTION 'No puedes calcular réditos en una fecha futura.';
  END IF;
  IF p_fecha < v_prestamo.fecha_ultimo_calculo_interes THEN
    RETURN;
  END IF;
  v_periodos := (p_fecha - v_prestamo.fecha_ultimo_calculo_interes) / 15;
  IF v_periodos <= 0 THEN RETURN; END IF;

  -- Calculate each full period on the principal outstanding at that cutoff.
  FOR v_fecha_corte IN
    SELECT v_prestamo.fecha_ultimo_calculo_interes + (serie.periodo * 15)
      FROM pg_catalog.generate_series(1, v_periodos) AS serie(periodo)
  LOOP
    SELECT GREATEST(
             v_prestamo.capital_original - COALESCE(SUM(t.capital_aplicado), 0),
             0
           )
      INTO v_capital
      FROM public.transacciones t
     WHERE t.owner_id = v_owner AND t.prestamo_id = p_prestamo_id
       AND t.tipo_movimiento = 'abono_prestamo' AND t.anulado = false
       AND t.fecha_operacion <= v_fecha_corte;
    v_interes_periodo := pg_catalog.round(COALESCE(v_capital, 0) * v_prestamo.tasa_interes, 2);
    v_interes_total := v_interes_total + v_interes_periodo;
  END LOOP;

  PERFORM pg_catalog.set_config('app.actualizar_interes_prestamo', 'on', true);
  UPDATE public.prestamos
     SET interes_total = interes_total + v_interes_total,
         fecha_ultimo_calculo_interes = fecha_ultimo_calculo_interes + (v_periodos * 15),
         periodos_interes_calculados = FLOOR(
           GREATEST(fecha_ultimo_calculo_interes + (v_periodos * 15) - fecha_desembolso, 0)::numeric / 15
         )::integer
   WHERE id = p_prestamo_id AND owner_id = v_owner;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_acumular_interes_prestamo(uuid,date) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.actualizar_frecuencia_aportacion(
  p_participante_id uuid,
  p_frecuencia text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE v_owner uuid := auth.uid(); v_frecuencia text;
BEGIN
  IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  PERFORM public.fn_mi_caja_exigir_acceso();
  IF p_frecuencia IS NULL OR p_frecuencia NOT IN ('semanal','quincenal') THEN
    RAISE EXCEPTION 'Elige una frecuencia semanal o quincenal.';
  END IF;
  PERFORM pg_catalog.set_config('app.actualizar_frecuencia_aportacion', 'on', true);
  UPDATE public.socios_y_clientes
     SET frecuencia_efectiva_desde = CASE
           WHEN frecuencia_aportacion IS DISTINCT FROM p_frecuencia THEN public.fn_hoy_mx()
           ELSE frecuencia_efectiva_desde
         END,
         frecuencia_aportacion = p_frecuencia
   WHERE id = p_participante_id AND owner_id = v_owner AND tipo = 'socio'
  RETURNING frecuencia_aportacion INTO v_frecuencia;
  IF NOT FOUND THEN RAISE EXCEPTION 'No encontramos ese socio en tu cuenta.'; END IF;
  RETURN v_frecuencia;
END;
$$;
REVOKE ALL ON FUNCTION public.actualizar_frecuencia_aportacion(uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.actualizar_frecuencia_aportacion(uuid,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_proteger_participante()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id THEN
    RAISE EXCEPTION 'No se puede cambiar el id ni el propietario del participante.';
  END IF;
  IF pg_catalog.current_setting('app.actualizar_frecuencia_aportacion', true) = 'on' THEN
    IF (pg_catalog.to_jsonb(OLD) - 'frecuencia_aportacion' - 'frecuencia_efectiva_desde')
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - 'frecuencia_aportacion' - 'frecuencia_efectiva_desde') THEN
      RAISE EXCEPTION 'Solo se puede actualizar la frecuencia de aportación.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.frecuencia_aportacion IS DISTINCT FROM NEW.frecuencia_aportacion
     OR OLD.frecuencia_efectiva_desde IS DISTINCT FROM NEW.frecuencia_efectiva_desde THEN
    RAISE EXCEPTION 'La frecuencia solo se cambia desde una operación autorizada.';
  END IF;
  IF OLD.tipo IS DISTINCT FROM NEW.tipo AND (
    EXISTS (SELECT 1 FROM public.prestamos p WHERE p.participante_id = OLD.id AND p.owner_id = OLD.owner_id)
    OR EXISTS (SELECT 1 FROM public.transacciones t
       WHERE t.participante_id = OLD.id AND t.owner_id = OLD.owner_id
         AND t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','desembolso_prestamo'))
  ) THEN
    RAISE EXCEPTION 'No se puede cambiar el tipo despues de registrar operaciones.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_mi_caja_usuario_listo() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mi_caja_requiere_cambio_contrasena() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_mi_caja_exigir_acceso() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_mi_caja_usuario_listo() TO authenticated;
GRANT EXECUTE ON FUNCTION public.mi_caja_requiere_cambio_contrasena() TO authenticated;

-- Keep the audited validation/idempotency implementation private. These public
-- RPC wrappers add dynamic interest and password-gate checks before delegation.
ALTER FUNCTION public.crear_prestamo(uuid,uuid,numeric,integer,date,text,uuid,text)
  RENAME TO crear_prestamo_impl;
REVOKE ALL ON FUNCTION public.crear_prestamo_impl(uuid,uuid,numeric,integer,date,text,uuid,text)
  FROM PUBLIC, anon, authenticated;
CREATE FUNCTION public.crear_prestamo(
  p_ciclo_id uuid,
  p_participante_id uuid,
  p_capital numeric,
  p_plazo_semanas integer,
  p_fecha_desembolso date,
  p_metodo_pago text,
  p_id uuid,
  p_nota text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_existente uuid;
  v_id uuid;
BEGIN
  IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  PERFORM public.fn_mi_caja_exigir_acceso();
  IF p_id IS NULL THEN RAISE EXCEPTION 'p_id es obligatorio para crear un préstamo de forma idempotente.'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_owner::text || p_id::text, 0));
  SELECT p.id INTO v_existente FROM public.prestamos p
   WHERE p.owner_id = v_owner AND p.p_id = p_id;
  v_id := public.crear_prestamo_impl(
    p_ciclo_id, p_participante_id, p_capital, p_plazo_semanas,
    p_fecha_desembolso, p_metodo_pago, p_id, p_nota
  );
  IF v_existente IS NULL THEN
    PERFORM pg_catalog.set_config('app.actualizar_interes_prestamo', 'on', true);
    UPDATE public.prestamos
       SET interes_total = 0,
           fecha_ultimo_calculo_interes = p_fecha_desembolso,
           periodos_interes_calculados = 0
     WHERE id = v_id AND owner_id = v_owner;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.crear_prestamo(uuid,uuid,numeric,integer,date,text,uuid,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crear_prestamo(uuid,uuid,numeric,integer,date,text,uuid,text)
  TO authenticated;

ALTER FUNCTION public.registrar_transaccion(uuid,text,numeric,text,date,uuid,uuid,text,uuid)
  RENAME TO registrar_transaccion_impl;
REVOKE ALL ON FUNCTION public.registrar_transaccion_impl(uuid,text,numeric,text,date,uuid,uuid,text,uuid)
  FROM PUBLIC, anon, authenticated;
CREATE FUNCTION public.registrar_transaccion(
  p_ciclo_id uuid,
  p_tipo_movimiento text,
  p_monto numeric,
  p_metodo_pago text,
  p_fecha_operacion date,
  p_participante_id uuid DEFAULT NULL,
  p_prestamo_id uuid DEFAULT NULL,
  p_nota text DEFAULT NULL,
  p_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_existente public.transacciones%ROWTYPE;
BEGIN
  PERFORM public.fn_mi_caja_exigir_acceso();
  IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  IF p_id IS NULL THEN RAISE EXCEPTION 'p_id es obligatorio para garantizar idempotencia.'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_owner::text || p_id::text, 0));
  SELECT t.* INTO v_existente
    FROM public.transacciones t
   WHERE t.owner_id = v_owner AND t.p_id = p_id;
  IF FOUND THEN
    IF v_existente.ciclo_id IS DISTINCT FROM p_ciclo_id
       OR v_existente.tipo_movimiento IS DISTINCT FROM p_tipo_movimiento
       OR v_existente.monto IS DISTINCT FROM p_monto
       OR v_existente.metodo_pago IS DISTINCT FROM p_metodo_pago
       OR v_existente.fecha_operacion IS DISTINCT FROM p_fecha_operacion
       OR v_existente.participante_id IS DISTINCT FROM p_participante_id
       OR v_existente.prestamo_id IS DISTINCT FROM p_prestamo_id
       OR v_existente.nota IS DISTINCT FROM p_nota THEN
      RAISE EXCEPTION 'p_id ya fue usado con datos diferentes.';
    END IF;
    RETURN v_existente.id;
  END IF;
  IF p_tipo_movimiento = 'abono_prestamo' AND p_prestamo_id IS NOT NULL THEN
    PERFORM public.fn_acumular_interes_prestamo(p_prestamo_id, p_fecha_operacion);
  END IF;
  RETURN public.registrar_transaccion_impl(
    p_ciclo_id, p_tipo_movimiento, p_monto, p_metodo_pago,
    p_fecha_operacion, p_participante_id, p_prestamo_id, p_nota, p_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.registrar_transaccion(uuid,text,numeric,text,date,uuid,uuid,text,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_transaccion(uuid,text,numeric,text,date,uuid,uuid,text,uuid)
  TO authenticated;

-- RLS now hides all account data until the server-side password gate is clear.
DROP POLICY IF EXISTS owner_select_ciclos ON public.ciclos;
CREATE POLICY owner_select_ciclos ON public.ciclos FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_insert_ciclos ON public.ciclos;
DROP POLICY IF EXISTS owner_update_ciclos ON public.ciclos;

DROP POLICY IF EXISTS owner_select_socios ON public.socios_y_clientes;
CREATE POLICY owner_select_socios ON public.socios_y_clientes FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_select_prestamos ON public.prestamos;
CREATE POLICY owner_select_prestamos ON public.prestamos FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_select_transacciones ON public.transacciones;
CREATE POLICY owner_select_transacciones ON public.transacciones FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_select_bitacora ON public.bitacora_anulaciones;
CREATE POLICY owner_select_bitacora ON public.bitacora_anulaciones FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_select_arqueos ON public.arqueos_semanales;
CREATE POLICY owner_select_arqueos ON public.arqueos_semanales FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_select_cierres ON public.cierres_ciclo;
CREATE POLICY owner_select_cierres ON public.cierres_ciclo FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());
DROP POLICY IF EXISTS owner_select_reparto ON public.reparto_utilidades;
CREATE POLICY owner_select_reparto ON public.reparto_utilidades FOR SELECT
  USING (owner_id = auth.uid() AND public.fn_mi_caja_usuario_listo());

-- Preserve read access through RLS while making every write RPC-only.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON
  public.ciclos, public.socios_y_clientes, public.prestamos, public.transacciones,
  public.bitacora_anulaciones, public.arqueos_semanales, public.cierres_ciclo,
  public.reparto_utilidades
FROM PUBLIC, anon, authenticated;

-- All SECURITY DEFINER writes still pass through these table triggers.
CREATE OR REPLACE FUNCTION public.fn_mi_caja_guardar_solo_con_acceso()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.fn_mi_caja_usuario_listo() THEN
    RAISE EXCEPTION 'Debes cambiar tu contraseña antes de modificar la caja.';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_mi_caja_guardar_solo_con_acceso() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'ciclos','socios_y_clientes','prestamos','transacciones',
    'bitacora_anulaciones','arqueos_semanales','cierres_ciclo','reparto_utilidades'
  ] LOOP
    EXECUTE pg_catalog.format('DROP TRIGGER IF EXISTS trg_mi_caja_access_gate ON public.%I', v_table);
    EXECUTE pg_catalog.format(
      'CREATE TRIGGER trg_mi_caja_access_gate BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_mi_caja_guardar_solo_con_acceso()',
      v_table
    );
  END LOOP;
END;
$$;

-- SECURITY DEFINER balance RPCs do not inherit RLS, so they enforce the gate directly.
CREATE OR REPLACE FUNCTION public.fn_efectivo_disponible(p_ciclo_id uuid, p_fecha date)
RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_base numeric(12,2);
    v_base_fecha date;
    v_cambio numeric(14,2);
BEGIN
    PERFORM public.fn_mi_caja_exigir_acceso();
    IF v_owner IS NULL OR p_fecha IS NULL THEN RAISE EXCEPTION 'Autenticacion y fecha de consulta son obligatorias.'; END IF;
    SELECT c.saldo_inicial_efectivo INTO v_base FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;
    SELECT a.fecha_sabado, a.efectivo_fisico_real INTO v_base_fecha, v_base
      FROM public.arqueos_semanales a WHERE a.owner_id = v_owner AND a.ciclo_id = p_ciclo_id AND a.fecha_sabado <= p_fecha
     ORDER BY a.fecha_sabado DESC LIMIT 1;
    IF NOT FOUND THEN
      SELECT c.saldo_inicial_efectivo, c.fecha_inicio - 1 INTO v_base, v_base_fecha
        FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    END IF;
    SELECT COALESCE(SUM(CASE WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso') THEN t.monto ELSE -t.monto END),0)
      INTO v_cambio FROM public.transacciones t
     WHERE t.owner_id = v_owner AND t.ciclo_id = p_ciclo_id AND t.metodo_pago = 'efectivo'
       AND t.anulado = false AND t.fecha_operacion > v_base_fecha AND t.fecha_operacion <= p_fecha;
    RETURN pg_catalog.round(COALESCE(v_base,0) + COALESCE(v_cambio,0),2);
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_saldo_transferencias(p_ciclo_id uuid, p_fecha date)
RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_base numeric(12,2);
    v_base_fecha date;
    v_cambio numeric(14,2);
BEGIN
    PERFORM public.fn_mi_caja_exigir_acceso();
    IF v_owner IS NULL OR p_fecha IS NULL THEN RAISE EXCEPTION 'Autenticacion y fecha de consulta son obligatorias.'; END IF;
    SELECT c.saldo_inicial_transferencias INTO v_base FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;
    SELECT a.fecha_sabado, a.saldo_banco_real INTO v_base_fecha, v_base
      FROM public.arqueos_semanales a WHERE a.owner_id = v_owner AND a.ciclo_id = p_ciclo_id AND a.fecha_sabado <= p_fecha
     ORDER BY a.fecha_sabado DESC LIMIT 1;
    IF NOT FOUND THEN
      SELECT c.saldo_inicial_transferencias, c.fecha_inicio - 1 INTO v_base, v_base_fecha
        FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    END IF;
    SELECT COALESCE(SUM(CASE WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso') THEN t.monto ELSE -t.monto END),0)
      INTO v_cambio FROM public.transacciones t
     WHERE t.owner_id = v_owner AND t.ciclo_id = p_ciclo_id AND t.metodo_pago = 'transferencia'
       AND t.anulado = false AND t.fecha_operacion > v_base_fecha AND t.fecha_operacion <= p_fecha;
    RETURN pg_catalog.round(COALESCE(v_base,0) + COALESCE(v_cambio,0),2);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_efectivo_disponible(uuid,date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_saldo_transferencias(uuid,date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_efectivo_disponible(uuid,date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_saldo_transferencias(uuid,date) TO authenticated;

CREATE OR REPLACE FUNCTION public.liquidez_actual(p_ciclo_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_reserva numeric(12,2);
  v_efectivo numeric(12,2);
  v_banco numeric(12,2);
  v_fecha date := public.fn_hoy_mx();
BEGIN
  PERFORM public.fn_mi_caja_exigir_acceso();
  IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  SELECT c.reserva_minima INTO v_reserva
    FROM public.ciclos c
   WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
  IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;
  v_efectivo := public.fn_efectivo_disponible(p_ciclo_id, v_fecha);
  v_banco := public.fn_saldo_transferencias(p_ciclo_id, v_fecha);
  RETURN pg_catalog.jsonb_build_object(
    'ciclo_id', p_ciclo_id,
    'fecha', v_fecha,
    'efectivo', COALESCE(v_efectivo, 0),
    'transferencias', COALESCE(v_banco, 0),
    'liquidez_total', COALESCE(v_efectivo, 0) + COALESCE(v_banco, 0),
    'reserva_minima', COALESCE(v_reserva, 0),
    'disponible_sobre_reserva', COALESCE(v_efectivo, 0) + COALESCE(v_banco, 0) - COALESCE(v_reserva, 0)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.liquidez_actual(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidez_actual(uuid) TO authenticated;

-- A loan for a new external contact is one database transaction: no orphan contact
-- remains if the loan, credit limit, balance or date validation fails.
CREATE OR REPLACE FUNCTION public.crear_prestamo_con_contacto(
  p_nombre text,
  p_contacto_id uuid,
  p_ciclo_id uuid,
  p_capital numeric,
  p_plazo_semanas integer,
  p_fecha_desembolso date,
  p_metodo_pago text,
  p_prestamo_id uuid,
  p_nota text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE v_participante_id uuid; v_prestamo_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  PERFORM public.fn_mi_caja_exigir_acceso();
  v_participante_id := public.crear_socio_cliente(
    p_nombre, 'externo', p_capital, p_contacto_id, 'semanal'
  );
  v_prestamo_id := public.crear_prestamo(
    p_ciclo_id, v_participante_id, p_capital, p_plazo_semanas,
    p_fecha_desembolso, p_metodo_pago, p_prestamo_id, p_nota
  );
  RETURN pg_catalog.jsonb_build_object('participante_id', v_participante_id, 'prestamo_id', v_prestamo_id);
END;
$$;
REVOKE ALL ON FUNCTION public.crear_prestamo_con_contacto(text,uuid,uuid,numeric,integer,date,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crear_prestamo_con_contacto(text,uuid,uuid,numeric,integer,date,text,uuid,text) TO authenticated;

-- PostgreSQL grants EXECUTE on new functions to PUBLIC by default. Revoke it
-- throughout the private API schema, then expose only the authenticated RPCs
-- used by the app and the predicate required by RLS.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_mi_caja_usuario_listo() TO authenticated;
GRANT EXECUTE ON FUNCTION public.mi_caja_requiere_cambio_contrasena() TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_hoy_mx() TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_efectivo_disponible(uuid,date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_saldo_transferencias(uuid,date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.liquidez_actual(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_transaccion(uuid,text,numeric,text,date,uuid,uuid,text,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.crear_prestamo(uuid,uuid,numeric,integer,date,text,uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.anular_transaccion(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cerrar_arqueo(uuid,date,numeric,numeric,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cerrar_ciclo(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_aportacion_cualquier_dia(uuid,numeric,text,date,uuid,uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.anular_aportacion_cualquier_dia(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.crear_socio_cliente(text,text,numeric,uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.crear_socio_cliente(text,text,numeric,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.actualizar_frecuencia_aportacion(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.asegurar_caja_automatica() TO authenticated;
GRANT EXECUTE ON FUNCTION public.cerrar_temporada_final(uuid,numeric,numeric,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.crear_prestamo_con_contacto(text,uuid,uuid,numeric,integer,date,text,uuid,text) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
