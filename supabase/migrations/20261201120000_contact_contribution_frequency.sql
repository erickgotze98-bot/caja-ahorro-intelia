BEGIN;

ALTER TABLE public.socios_y_clientes
  ADD COLUMN IF NOT EXISTS frecuencia_aportacion text NOT NULL DEFAULT 'semanal';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'public.socios_y_clientes'::regclass
       AND conname = 'socios_frecuencia_aportacion_check'
  ) THEN
    ALTER TABLE public.socios_y_clientes
      ADD CONSTRAINT socios_frecuencia_aportacion_check
      CHECK (frecuencia_aportacion IN ('semanal', 'quincenal'));
  END IF;
END;
$$;

COMMENT ON COLUMN public.socios_y_clientes.frecuencia_aportacion IS
  'Frecuencia con la que el socio aporta a la caja: semanal o quincenal.';

CREATE OR REPLACE FUNCTION public.crear_socio_cliente(
  p_nombre text,
  p_tipo text,
  p_limite_credito numeric,
  p_id uuid,
  p_frecuencia_aportacion text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_nombre text := pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_nombre, ''), '\s+', ' ', 'g'));
  v_limite numeric(12,2);
  v_id uuid;
  v_existente public.socios_y_clientes%ROWTYPE;
BEGIN
  IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  IF p_id IS NULL THEN RAISE EXCEPTION 'La solicitud de alta necesita un folio.'; END IF;
  IF v_nombre = '' OR pg_catalog.length(v_nombre) > 200 THEN
    RAISE EXCEPTION 'Escribe un nombre de hasta 200 caracteres.';
  END IF;
  IF p_tipo IS NULL OR p_tipo NOT IN ('socio', 'externo') THEN
    RAISE EXCEPTION 'El tipo de contacto no es válido.';
  END IF;
  IF p_tipo = 'socio' AND (p_frecuencia_aportacion IS NULL OR p_frecuencia_aportacion NOT IN ('semanal', 'quincenal')) THEN
    RAISE EXCEPTION 'Elige una frecuencia semanal o quincenal.';
  END IF;
  IF p_tipo = 'externo' AND p_frecuencia_aportacion IS DISTINCT FROM 'semanal' THEN
    RAISE EXCEPTION 'Los contactos externos no tienen frecuencia de aportación.';
  END IF;
  IF p_limite_credito IS NULL OR p_limite_credito < 0
     OR p_limite_credito <> pg_catalog.round(p_limite_credito, 2)
     OR p_limite_credito > 9999999999.99 THEN
    RAISE EXCEPTION 'El límite de crédito debe ser cero o mayor y tener hasta dos decimales.';
  END IF;
  v_limite := p_limite_credito::numeric(12,2);

  SELECT s.* INTO v_existente FROM public.socios_y_clientes AS s
   WHERE s.owner_id = v_owner AND s.p_id = p_id FOR UPDATE;
  IF FOUND THEN
    IF v_existente.nombre IS DISTINCT FROM v_nombre
       OR v_existente.tipo IS DISTINCT FROM p_tipo
       OR v_existente.limite_credito IS DISTINCT FROM v_limite
       OR (p_tipo = 'socio' AND v_existente.frecuencia_aportacion IS DISTINCT FROM p_frecuencia_aportacion) THEN
      RAISE EXCEPTION 'El folio de alta ya se usó con otros datos.';
    END IF;
    RETURN v_existente.id;
  END IF;

  INSERT INTO public.socios_y_clientes
    (owner_id, nombre, tipo, limite_credito, p_id, frecuencia_aportacion)
  VALUES
    (v_owner, v_nombre, p_tipo, v_limite, p_id,
     CASE WHEN p_tipo = 'socio' THEN p_frecuencia_aportacion ELSE 'semanal' END)
  ON CONFLICT (owner_id, p_id) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;

  SELECT s.* INTO v_existente FROM public.socios_y_clientes AS s
   WHERE s.owner_id = v_owner AND s.p_id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se pudo confirmar el alta. Intenta de nuevo con el mismo folio.';
  END IF;
  IF v_existente.nombre IS DISTINCT FROM v_nombre
     OR v_existente.tipo IS DISTINCT FROM p_tipo
     OR v_existente.limite_credito IS DISTINCT FROM v_limite
     OR (p_tipo = 'socio' AND v_existente.frecuencia_aportacion IS DISTINCT FROM p_frecuencia_aportacion) THEN
    RAISE EXCEPTION 'El folio de alta ya se usó con otros datos.';
  END IF;
  RETURN v_existente.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.crear_socio_cliente(
  p_nombre text, p_tipo text, p_limite_credito numeric, p_id uuid
)
RETURNS uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.crear_socio_cliente(p_nombre, p_tipo, p_limite_credito, p_id, 'semanal');
$$;

CREATE OR REPLACE FUNCTION public.actualizar_frecuencia_aportacion(
  p_participante_id uuid,
  p_frecuencia text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid := auth.uid();
  v_frecuencia text;
BEGIN
  IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
  IF p_frecuencia IS NULL OR p_frecuencia NOT IN ('semanal', 'quincenal') THEN
    RAISE EXCEPTION 'Elige una frecuencia semanal o quincenal.';
  END IF;
  PERFORM pg_catalog.set_config('app.actualizar_frecuencia_aportacion', 'on', true);
  UPDATE public.socios_y_clientes
     SET frecuencia_aportacion = p_frecuencia
   WHERE id = p_participante_id AND owner_id = v_owner AND tipo = 'socio'
  RETURNING frecuencia_aportacion INTO v_frecuencia;
  IF NOT FOUND THEN RAISE EXCEPTION 'No encontramos ese socio en tu cuenta.'; END IF;
  RETURN v_frecuencia;
END;
$$;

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
    IF (pg_catalog.to_jsonb(OLD) - 'frecuencia_aportacion')
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - 'frecuencia_aportacion') THEN
      RAISE EXCEPTION 'Solo se puede actualizar la frecuencia de aportación.';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.frecuencia_aportacion IS DISTINCT FROM NEW.frecuencia_aportacion THEN
    RAISE EXCEPTION 'La frecuencia solo se cambia desde una operación autorizada.';
  END IF;

  IF OLD.tipo IS DISTINCT FROM NEW.tipo AND (
    EXISTS (SELECT 1 FROM public.prestamos p WHERE p.participante_id = OLD.id AND p.owner_id = OLD.owner_id)
    OR EXISTS (
      SELECT 1 FROM public.transacciones t
       WHERE t.participante_id = OLD.id AND t.owner_id = OLD.owner_id
         AND t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','desembolso_prestamo')
    )
  ) THEN
    RAISE EXCEPTION 'No se puede cambiar el tipo despues de registrar operaciones.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.crear_socio_cliente(text, text, numeric, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.crear_socio_cliente(text, text, numeric, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.actualizar_frecuencia_aportacion(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crear_socio_cliente(text, text, numeric, uuid, text)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.crear_socio_cliente(text, text, numeric, uuid)
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.actualizar_frecuencia_aportacion(uuid, text)
  TO authenticated;

REVOKE INSERT, UPDATE ON public.socios_y_clientes FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS owner_insert_socios ON public.socios_y_clientes;
DROP POLICY IF EXISTS owner_update_socios ON public.socios_y_clientes;

NOTIFY pgrst, 'reload schema';
COMMIT;
