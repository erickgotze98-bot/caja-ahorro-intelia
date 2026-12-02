-- caja_ahorro_full_setup.sql
-- Caja de Ahorro y Cartera de Prestamos Intelia
-- Compatible con Supabase PostgreSQL 15+; ejecutar una sola vez en un proyecto vacio.
-- La transaccion completa se revierte si una sentencia falla.
--
-- SUPUESTOS CONTABLES QUE DEBEN CONFIRMARSE:
-- 1) La tasa es 5% (0.0500) por cada periodo completo de 15 dias sobre el capital pendiente, para socios y externos.
-- 2) Los abonos se aplican primero al interes pendiente y luego al capital.
-- 3) El limite externo suma el capital pendiente de todos sus prestamos activos.
-- 4) reserva_minima es un piso para efectivo + banco en cada saldo historico proyectado.
-- 5) El saldo real del ultimo arqueo inicia el calculo de liquidez posterior.
-- 6) Utilidades se distribuyen segun ahorros semanales acumulados del ciclo; el ultimo socio
--    absorbe el residuo de centavos.
--
-- El SQL no crea usuarios Auth ni modifica el ajuste de registros publicos.

BEGIN;
SET LOCAL search_path = public, extensions;

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;

-- 1. FUNCIONES BASE

CREATE OR REPLACE FUNCTION public.fn_hoy_mx()
RETURNS date
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT (pg_catalog.now() AT TIME ZONE 'America/Mexico_City')::date;
$$;

CREATE OR REPLACE FUNCTION public.fn_bloquear_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = '55000',
        MESSAGE = 'DELETE y TRUNCATE estan bloqueados; use anulacion logica auditada.';
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_bloquear_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = '55000',
        MESSAGE = 'La actualizacion directa esta bloqueada para esta tabla.';
END;
$$;

-- 2. TABLAS

CREATE TABLE public.ciclos (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    nombre text NOT NULL,
    fecha_inicio date NOT NULL,
    fecha_fin date NOT NULL,
    saldo_inicial_efectivo numeric(12,2) NOT NULL DEFAULT 0,
    saldo_inicial_transferencias numeric(12,2) NOT NULL DEFAULT 0,
    reserva_minima numeric(12,2) NOT NULL DEFAULT 0,
    activo boolean NOT NULL DEFAULT true,
    creado_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_ciclos_id_owner UNIQUE (id, owner_id),
    CONSTRAINT chk_ciclos_nombre CHECK (pg_catalog.length(pg_catalog.btrim(nombre)) > 0),
    CONSTRAINT chk_ciclos_rango CHECK (fecha_fin >= fecha_inicio),
    CONSTRAINT chk_ciclos_inicio_sabado CHECK (EXTRACT(DOW FROM fecha_inicio) = 6),
    CONSTRAINT chk_ciclos_fin_sabado CHECK (EXTRACT(DOW FROM fecha_fin) = 6),
    CONSTRAINT chk_ciclos_efectivo CHECK (saldo_inicial_efectivo >= 0),
    CONSTRAINT chk_ciclos_banco CHECK (saldo_inicial_transferencias >= 0),
    CONSTRAINT chk_ciclos_reserva CHECK (reserva_minima >= 0),
    CONSTRAINT ex_ciclos_sin_traslape EXCLUDE USING gist (
        owner_id WITH =,
        (daterange(fecha_inicio, fecha_fin, '[]')) WITH &&
    )
);

CREATE TABLE public.socios_y_clientes (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    nombre text NOT NULL,
    tipo text NOT NULL,
    estatus text NOT NULL DEFAULT 'activo',
    limite_credito numeric(12,2) NOT NULL DEFAULT 0,
    frecuencia_aportacion text NOT NULL DEFAULT 'semanal',
    creado_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_socios_id_owner UNIQUE (id, owner_id),
    CONSTRAINT chk_socios_nombre CHECK (pg_catalog.length(pg_catalog.btrim(nombre)) > 0),
    CONSTRAINT chk_socios_tipo CHECK (tipo IN ('socio', 'externo')),
    CONSTRAINT chk_socios_estatus CHECK (estatus IN ('activo', 'cartera_vencida', 'inactivo')),
    CONSTRAINT chk_socios_limite CHECK (limite_credito >= 0)
);

CREATE TABLE public.prestamos (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    ciclo_id uuid NOT NULL,
    participante_id uuid NOT NULL,
    fecha_desembolso date NOT NULL,
    fecha_vencimiento date NOT NULL,
    capital_original numeric(12,2) NOT NULL,
    plazo_semanas integer NOT NULL,
    tasa_interes numeric(6,4) NOT NULL,
    interes_total numeric(12,2) NOT NULL,
    metodo_pago_desembolso text NOT NULL,
    estado text NOT NULL DEFAULT 'activo',
    nota text,
    p_id uuid,
    creado_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_prestamos_id_owner UNIQUE (id, owner_id),
    CONSTRAINT uq_prestamos_owner_pid UNIQUE (owner_id, p_id),
    CONSTRAINT fk_prestamos_ciclo_owner FOREIGN KEY (ciclo_id, owner_id)
        REFERENCES public.ciclos (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT fk_prestamos_participante_owner FOREIGN KEY (participante_id, owner_id)
        REFERENCES public.socios_y_clientes (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT chk_prestamos_capital CHECK (capital_original > 0 AND capital_original = pg_catalog.round(capital_original, 2)),
    CONSTRAINT chk_prestamos_plazo CHECK (plazo_semanas > 0),
    CONSTRAINT chk_prestamos_tasa CHECK (tasa_interes > 0 AND tasa_interes <= 1),
    CONSTRAINT chk_prestamos_interes CHECK (interes_total >= 0),
    CONSTRAINT chk_prestamos_metodo CHECK (metodo_pago_desembolso IN ('efectivo', 'transferencia')),
    CONSTRAINT chk_prestamos_fechas CHECK (fecha_vencimiento = fecha_desembolso + (plazo_semanas * 7)),
    CONSTRAINT chk_prestamos_estado CHECK (estado IN ('activo', 'liquidado', 'anulado')),
    CONSTRAINT chk_prestamos_nota CHECK (nota IS NULL OR pg_catalog.length(nota) <= 1000)
);

CREATE TABLE public.transacciones (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    ciclo_id uuid NOT NULL,
    participante_id uuid,
    prestamo_id uuid,
    fecha_operacion date NOT NULL,
    tipo_movimiento text NOT NULL,
    monto numeric(12,2) NOT NULL,
    metodo_pago text NOT NULL,
    capital_aplicado numeric(12,2) NOT NULL DEFAULT 0,
    interes_aplicado numeric(12,2) NOT NULL DEFAULT 0,
    nota text,
    p_id uuid,
    anulado boolean NOT NULL DEFAULT false,
    anulado_at timestamptz,
    creado_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_transacciones_id_owner UNIQUE (id, owner_id),
    CONSTRAINT uq_transacciones_owner_pid UNIQUE (owner_id, p_id),
    CONSTRAINT fk_transacciones_ciclo_owner FOREIGN KEY (ciclo_id, owner_id)
        REFERENCES public.ciclos (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT fk_transacciones_participante_owner FOREIGN KEY (participante_id, owner_id)
        REFERENCES public.socios_y_clientes (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT fk_transacciones_prestamo_owner FOREIGN KEY (prestamo_id, owner_id)
        REFERENCES public.prestamos (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT chk_transacciones_tipo CHECK (tipo_movimiento IN (
        'ahorro_semanal', 'abono_prestamo', 'pago_multa', 'desembolso_prestamo',
        'retiro_caja', 'gasto', 'ajuste_ingreso', 'ajuste_egreso'
    )),
    CONSTRAINT chk_transacciones_monto CHECK (monto > 0 AND monto = pg_catalog.round(monto, 2)),
    CONSTRAINT chk_transacciones_metodo CHECK (metodo_pago IN ('efectivo', 'transferencia')),
    CONSTRAINT chk_transacciones_desglose CHECK (
        (tipo_movimiento = 'abono_prestamo'
         AND capital_aplicado >= 0 AND interes_aplicado >= 0
         AND capital_aplicado + interes_aplicado = monto)
        OR
        (tipo_movimiento <> 'abono_prestamo'
         AND capital_aplicado = 0 AND interes_aplicado = 0)
    ),
    CONSTRAINT chk_transacciones_participante CHECK (
        tipo_movimiento NOT IN ('ahorro_semanal', 'abono_prestamo', 'pago_multa', 'desembolso_prestamo')
        OR participante_id IS NOT NULL
    ),
    CONSTRAINT chk_transacciones_prestamo CHECK (
        tipo_movimiento NOT IN ('abono_prestamo', 'desembolso_prestamo')
        OR prestamo_id IS NOT NULL
    ),
    CONSTRAINT chk_transacciones_nota CHECK (nota IS NULL OR pg_catalog.length(nota) <= 1000),
    CONSTRAINT chk_transacciones_anulacion CHECK (
        (anulado = false AND anulado_at IS NULL)
        OR (anulado = true AND anulado_at IS NOT NULL)
    )
);

CREATE TABLE public.bitacora_anulaciones (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    transaccion_id uuid NOT NULL,
    motivo text NOT NULL,
    usuario_id uuid NOT NULL DEFAULT auth.uid(),
    anulada_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_bitacora_transaccion UNIQUE (owner_id, transaccion_id),
    CONSTRAINT fk_bitacora_transaccion_owner FOREIGN KEY (transaccion_id, owner_id)
        REFERENCES public.transacciones (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT chk_bitacora_motivo CHECK (pg_catalog.length(pg_catalog.btrim(motivo)) >= 5)
);

CREATE TABLE public.arqueos_semanales (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    ciclo_id uuid NOT NULL,
    fecha_sabado date NOT NULL,
    efectivo_teorico numeric(12,2) NOT NULL,
    efectivo_fisico_real numeric(12,2) NOT NULL,
    diferencia numeric(12,2) NOT NULL,
    banco_teorico numeric(12,2) NOT NULL,
    saldo_banco_real numeric(12,2) NOT NULL,
    diferencia_banco numeric(12,2) NOT NULL,
    estatus_cierre text NOT NULL,
    nota_ajuste text,
    arqueado_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_arqueos_fecha UNIQUE (owner_id, ciclo_id, fecha_sabado),
    CONSTRAINT uq_arqueos_id_owner UNIQUE (id, owner_id),
    CONSTRAINT fk_arqueos_ciclo_owner FOREIGN KEY (ciclo_id, owner_id)
        REFERENCES public.ciclos (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT chk_arqueos_sabado CHECK (EXTRACT(DOW FROM fecha_sabado) = 6),
    CONSTRAINT chk_arqueos_efectivo CHECK (efectivo_teorico >= 0 AND efectivo_fisico_real >= 0),
    CONSTRAINT chk_arqueos_banco CHECK (banco_teorico >= 0 AND saldo_banco_real >= 0),
    CONSTRAINT chk_arqueos_dif_efectivo CHECK (diferencia = efectivo_fisico_real - efectivo_teorico),
    CONSTRAINT chk_arqueos_dif_banco CHECK (diferencia_banco = saldo_banco_real - banco_teorico),
    CONSTRAINT chk_arqueos_estatus CHECK (estatus_cierre IN ('cerrado', 'cerrado_con_discrepancia')),
    CONSTRAINT chk_arqueos_nota CHECK (nota_ajuste IS NULL OR pg_catalog.length(nota_ajuste) <= 1000)
);

CREATE TABLE public.cierres_ciclo (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    ciclo_id uuid NOT NULL UNIQUE,
    ultimo_arqueo date NOT NULL,
    efectivo_final numeric(12,2) NOT NULL,
    banco_final numeric(12,2) NOT NULL,
    intereses_cobrados numeric(12,2) NOT NULL,
    multas_cobradas numeric(12,2) NOT NULL,
    gastos numeric(12,2) NOT NULL,
    utilidad_neta numeric(12,2) NOT NULL,
    total_ahorro numeric(12,2) NOT NULL,
    cerrado_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    CONSTRAINT uq_cierres_id_owner UNIQUE (id, owner_id),
    CONSTRAINT fk_cierres_ciclo_owner FOREIGN KEY (ciclo_id, owner_id)
        REFERENCES public.ciclos (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT chk_cierres_saldos CHECK (efectivo_final >= 0 AND banco_final >= 0),
    CONSTRAINT chk_cierres_componentes CHECK (intereses_cobrados >= 0 AND multas_cobradas >= 0 AND gastos >= 0),
    CONSTRAINT chk_cierres_ahorro CHECK (total_ahorro > 0)
);

CREATE TABLE public.reparto_utilidades (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    owner_id uuid NOT NULL DEFAULT auth.uid(),
    cierre_id uuid NOT NULL,
    participante_id uuid NOT NULL,
    ahorro_base numeric(12,2) NOT NULL,
    porcentaje numeric(7,4) NOT NULL,
    monto_utilidad numeric(12,2) NOT NULL,
    CONSTRAINT uq_reparto_cierre_participante UNIQUE (cierre_id, participante_id),
    CONSTRAINT uq_reparto_id_owner UNIQUE (id, owner_id),
    CONSTRAINT fk_reparto_cierre_owner FOREIGN KEY (cierre_id, owner_id)
        REFERENCES public.cierres_ciclo (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT fk_reparto_participante_owner FOREIGN KEY (participante_id, owner_id)
        REFERENCES public.socios_y_clientes (id, owner_id) ON DELETE RESTRICT,
    CONSTRAINT chk_reparto_ahorro CHECK (ahorro_base > 0),
    CONSTRAINT chk_reparto_porcentaje CHECK (porcentaje >= 0 AND porcentaje <= 100)
);

CREATE INDEX idx_socios_owner_estatus ON public.socios_y_clientes (owner_id, estatus, tipo);
CREATE INDEX idx_prestamos_owner_ciclo_participante ON public.prestamos (owner_id, ciclo_id, participante_id, estado);
CREATE INDEX idx_transacciones_owner_ciclo_fecha ON public.transacciones (owner_id, ciclo_id, fecha_operacion, creado_at, id);
CREATE INDEX idx_transacciones_owner_participante ON public.transacciones (owner_id, participante_id, fecha_operacion);
CREATE INDEX idx_transacciones_owner_prestamo ON public.transacciones (owner_id, prestamo_id, fecha_operacion);
CREATE INDEX idx_bitacora_owner_fecha ON public.bitacora_anulaciones (owner_id, anulada_at);
CREATE INDEX idx_arqueos_owner_ciclo_fecha ON public.arqueos_semanales (owner_id, ciclo_id, fecha_sabado DESC);
CREATE INDEX idx_reparto_owner_cierre ON public.reparto_utilidades (owner_id, cierre_id);

-- 3. RLS Y POLITICAS

ALTER TABLE public.ciclos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.socios_y_clientes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prestamos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transacciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bitacora_anulaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arqueos_semanales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cierres_ciclo ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reparto_utilidades ENABLE ROW LEVEL SECURITY;

CREATE POLICY owner_select_ciclos ON public.ciclos FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_insert_ciclos ON public.ciclos FOR INSERT WITH CHECK (owner_id = auth.uid());
CREATE POLICY owner_update_ciclos ON public.ciclos FOR UPDATE USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());

CREATE POLICY owner_select_socios ON public.socios_y_clientes FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_insert_socios ON public.socios_y_clientes FOR INSERT WITH CHECK (owner_id = auth.uid());
CREATE POLICY owner_update_socios ON public.socios_y_clientes FOR UPDATE USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid());

CREATE POLICY owner_select_prestamos ON public.prestamos FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_select_transacciones ON public.transacciones FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_select_bitacora ON public.bitacora_anulaciones FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_select_arqueos ON public.arqueos_semanales FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_select_cierres ON public.cierres_ciclo FOR SELECT USING (owner_id = auth.uid());
CREATE POLICY owner_select_reparto ON public.reparto_utilidades FOR SELECT USING (owner_id = auth.uid());

-- 4. PROTECCION DE EDICION Y TRIGGERS

CREATE OR REPLACE FUNCTION public.fn_proteger_ciclo()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    IF OLD.id IS DISTINCT FROM NEW.id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id THEN
        RAISE EXCEPTION 'No se puede cambiar el id ni el propietario del ciclo.';
    END IF;
    IF (
        OLD.fecha_inicio IS DISTINCT FROM NEW.fecha_inicio
        OR OLD.fecha_fin IS DISTINCT FROM NEW.fecha_fin
        OR OLD.saldo_inicial_efectivo IS DISTINCT FROM NEW.saldo_inicial_efectivo
        OR OLD.saldo_inicial_transferencias IS DISTINCT FROM NEW.saldo_inicial_transferencias
        OR OLD.reserva_minima IS DISTINCT FROM NEW.reserva_minima
    ) AND (
        EXISTS (SELECT 1 FROM public.transacciones t WHERE t.ciclo_id = OLD.id AND t.owner_id = OLD.owner_id)
        OR EXISTS (SELECT 1 FROM public.prestamos p WHERE p.ciclo_id = OLD.id AND p.owner_id = OLD.owner_id)
        OR EXISTS (SELECT 1 FROM public.arqueos_semanales a WHERE a.ciclo_id = OLD.id AND a.owner_id = OLD.owner_id)
    ) THEN
        RAISE EXCEPTION 'Con movimientos, prestamos o arqueos, fechas y saldos iniciales son inmutables.';
    END IF;
    IF OLD.activo IS DISTINCT FROM NEW.activo
       AND pg_catalog.current_setting('app.cerrando_ciclo', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'El estado del ciclo solo cambia mediante cerrar_ciclo().';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_proteger_participante()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    IF OLD.id IS DISTINCT FROM NEW.id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id THEN
        RAISE EXCEPTION 'No se puede cambiar el id ni el propietario del participante.';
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

CREATE OR REPLACE FUNCTION public.fn_proteger_prestamo()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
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
       OR OLD.interes_total IS DISTINCT FROM NEW.interes_total
       OR OLD.metodo_pago_desembolso IS DISTINCT FROM NEW.metodo_pago_desembolso
       OR OLD.nota IS DISTINCT FROM NEW.nota
       OR OLD.p_id IS DISTINCT FROM NEW.p_id
       OR OLD.creado_at IS DISTINCT FROM NEW.creado_at THEN
        RAISE EXCEPTION 'Los datos originales del prestamo son inmutables.';
    END IF;
    IF OLD.estado IS DISTINCT FROM NEW.estado
       AND pg_catalog.current_setting('app.estado_prestamo', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'El estado del prestamo solo cambia desde una RPC autorizada.';
    END IF;
    IF OLD.estado = 'anulado' AND NEW.estado IS DISTINCT FROM 'anulado' THEN
        RAISE EXCEPTION 'Un prestamo anulado no puede reactivarse.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_proteger_transaccion_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
    IF pg_catalog.current_setting('app.anulando', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'Las transacciones solo se modifican mediante anular_transaccion().';
    END IF;
    IF OLD.anulado OR NEW.anulado IS DISTINCT FROM true OR NEW.anulado_at IS NULL THEN
        RAISE EXCEPTION 'La anulacion logica solo permite pasar de no anulada a anulada.';
    END IF;
    IF OLD.id IS DISTINCT FROM NEW.id
       OR OLD.owner_id IS DISTINCT FROM NEW.owner_id
       OR OLD.ciclo_id IS DISTINCT FROM NEW.ciclo_id
       OR OLD.participante_id IS DISTINCT FROM NEW.participante_id
       OR OLD.prestamo_id IS DISTINCT FROM NEW.prestamo_id
       OR OLD.fecha_operacion IS DISTINCT FROM NEW.fecha_operacion
       OR OLD.tipo_movimiento IS DISTINCT FROM NEW.tipo_movimiento
       OR OLD.monto IS DISTINCT FROM NEW.monto
       OR OLD.metodo_pago IS DISTINCT FROM NEW.metodo_pago
       OR OLD.capital_aplicado IS DISTINCT FROM NEW.capital_aplicado
       OR OLD.interes_aplicado IS DISTINCT FROM NEW.interes_aplicado
       OR OLD.nota IS DISTINCT FROM NEW.nota
       OR OLD.p_id IS DISTINCT FROM NEW.p_id
       OR OLD.creado_at IS DISTINCT FROM NEW.creado_at THEN
        RAISE EXCEPTION 'La anulacion no puede alterar los datos originales.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_proteger_ciclo BEFORE UPDATE ON public.ciclos
    FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_ciclo();
CREATE TRIGGER trg_proteger_participante BEFORE UPDATE ON public.socios_y_clientes
    FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_participante();
CREATE TRIGGER trg_proteger_prestamo BEFORE UPDATE ON public.prestamos
    FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_prestamo();
CREATE TRIGGER trg_proteger_transaccion_update BEFORE UPDATE ON public.transacciones
    FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_transaccion_update();

CREATE TRIGGER trg_no_update_bitacora BEFORE UPDATE ON public.bitacora_anulaciones
    FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_update();
CREATE TRIGGER trg_no_update_arqueos BEFORE UPDATE ON public.arqueos_semanales
    FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_update();
CREATE TRIGGER trg_no_update_cierres BEFORE UPDATE ON public.cierres_ciclo
    FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_update();
CREATE TRIGGER trg_no_update_reparto BEFORE UPDATE ON public.reparto_utilidades
    FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_update();

DO $$
DECLARE v_tabla text;
BEGIN
    FOREACH v_tabla IN ARRAY ARRAY[
        'ciclos','socios_y_clientes','prestamos','transacciones',
        'bitacora_anulaciones','arqueos_semanales','cierres_ciclo','reparto_utilidades'
    ] LOOP
        EXECUTE pg_catalog.format(
            'CREATE TRIGGER %I BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_delete()',
            'trg_no_delete_' || v_tabla, v_tabla
        );
        EXECUTE pg_catalog.format(
            'CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.fn_bloquear_delete()',
            'trg_no_truncate_' || v_tabla, v_tabla
        );
    END LOOP;
END;
$$;

-- 5. FUNCIONES AUXILIARES

CREATE OR REPLACE FUNCTION public.fn_verificar_periodo_abierto(
    p_owner uuid, p_ciclo_id uuid, p_fecha date
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_inicio date; v_fin date; v_activo boolean;
BEGIN
    IF p_owner IS NULL OR p_owner IS DISTINCT FROM auth.uid() THEN
        RAISE EXCEPTION 'No autenticado o propietario invalido.';
    END IF;
    IF p_fecha IS NULL OR EXTRACT(DOW FROM p_fecha) <> 6 THEN
        RAISE EXCEPTION 'La fecha de operacion debe ser sabado.';
    END IF;
    IF p_fecha > public.fn_hoy_mx() THEN
        RAISE EXCEPTION 'No se permiten operaciones futuras.';
    END IF;
    SELECT c.fecha_inicio, c.fecha_fin, c.activo
      INTO v_inicio, v_fin, v_activo
      FROM public.ciclos c
     WHERE c.id = p_ciclo_id AND c.owner_id = p_owner;
    IF NOT FOUND OR v_activo IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'No se encontro un ciclo activo para este propietario.';
    END IF;
    IF p_fecha < v_inicio OR p_fecha > v_fin THEN
        RAISE EXCEPTION 'La fecha queda fuera del ciclo.';
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.arqueos_semanales a
         WHERE a.owner_id = p_owner AND a.ciclo_id = p_ciclo_id
           AND a.fecha_sabado >= p_fecha
    ) THEN
        RAISE EXCEPTION 'El periodo ya fue cerrado por un arqueo.';
    END IF;
END;
$$;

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
    IF v_owner IS NULL OR p_fecha IS NULL THEN
        RAISE EXCEPTION 'Autenticacion y fecha de consulta son obligatorias.';
    END IF;
    SELECT c.saldo_inicial_efectivo INTO v_base
      FROM public.ciclos c
     WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;

    SELECT a.fecha_sabado, a.efectivo_fisico_real
      INTO v_base_fecha, v_base
      FROM public.arqueos_semanales a
     WHERE a.owner_id = v_owner AND a.ciclo_id = p_ciclo_id
       AND a.fecha_sabado <= p_fecha
     ORDER BY a.fecha_sabado DESC LIMIT 1;
    IF NOT FOUND THEN
        SELECT c.saldo_inicial_efectivo, c.fecha_inicio - 1
          INTO v_base, v_base_fecha
          FROM public.ciclos c
         WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    END IF;

    SELECT COALESCE(SUM(CASE
        WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso')
            THEN t.monto
        ELSE -t.monto
    END), 0)
      INTO v_cambio
      FROM public.transacciones t
     WHERE t.owner_id = v_owner AND t.ciclo_id = p_ciclo_id
       AND t.metodo_pago = 'efectivo' AND t.anulado = false
       AND t.fecha_operacion > v_base_fecha AND t.fecha_operacion <= p_fecha;
    RETURN pg_catalog.round(COALESCE(v_base,0) + COALESCE(v_cambio,0), 2);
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
    IF v_owner IS NULL OR p_fecha IS NULL THEN
        RAISE EXCEPTION 'Autenticacion y fecha de consulta son obligatorias.';
    END IF;
    SELECT c.saldo_inicial_transferencias INTO v_base
      FROM public.ciclos c
     WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;

    SELECT a.fecha_sabado, a.saldo_banco_real
      INTO v_base_fecha, v_base
      FROM public.arqueos_semanales a
     WHERE a.owner_id = v_owner AND a.ciclo_id = p_ciclo_id
       AND a.fecha_sabado <= p_fecha
     ORDER BY a.fecha_sabado DESC LIMIT 1;
    IF NOT FOUND THEN
        SELECT c.saldo_inicial_transferencias, c.fecha_inicio - 1
          INTO v_base, v_base_fecha
          FROM public.ciclos c
         WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    END IF;

    SELECT COALESCE(SUM(CASE
        WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso')
            THEN t.monto
        ELSE -t.monto
    END), 0)
      INTO v_cambio
      FROM public.transacciones t
     WHERE t.owner_id = v_owner AND t.ciclo_id = p_ciclo_id
       AND t.metodo_pago = 'transferencia' AND t.anulado = false
       AND t.fecha_operacion > v_base_fecha AND t.fecha_operacion <= p_fecha;
    RETURN pg_catalog.round(COALESCE(v_base,0) + COALESCE(v_cambio,0), 2);
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_validar_saldos(p_owner uuid, p_ciclo_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_inicio date;
    v_base_fecha date;
    v_base_efectivo numeric(12,2);
    v_base_banco numeric(12,2);
    v_reserva numeric(12,2);
    v_min_efectivo numeric(14,2);
    v_min_banco numeric(14,2);
    v_min_total numeric(14,2);
BEGIN
    IF p_owner IS NULL OR p_owner IS DISTINCT FROM auth.uid() THEN
        RAISE EXCEPTION 'No autenticado o propietario invalido.';
    END IF;
    SELECT c.fecha_inicio, c.saldo_inicial_efectivo,
           c.saldo_inicial_transferencias, c.reserva_minima
      INTO v_inicio, v_base_efectivo, v_base_banco, v_reserva
      FROM public.ciclos c
     WHERE c.id = p_ciclo_id AND c.owner_id = p_owner
     FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;

    SELECT a.fecha_sabado, a.efectivo_fisico_real, a.saldo_banco_real
      INTO v_base_fecha, v_base_efectivo, v_base_banco
      FROM public.arqueos_semanales a
     WHERE a.owner_id = p_owner AND a.ciclo_id = p_ciclo_id
     ORDER BY a.fecha_sabado DESC LIMIT 1;
    IF NOT FOUND THEN
        v_base_fecha := v_inicio - 1;
        SELECT c.saldo_inicial_efectivo, c.saldo_inicial_transferencias
          INTO v_base_efectivo, v_base_banco
          FROM public.ciclos c
         WHERE c.id = p_ciclo_id AND c.owner_id = p_owner;
    END IF;

    SELECT COALESCE(MIN(q.saldo), v_base_efectivo)
      INTO v_min_efectivo
      FROM (
        SELECT COALESCE(v_base_efectivo,0) + SUM(CASE
            WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso')
                THEN t.monto
            ELSE -t.monto
        END) OVER (ORDER BY t.fecha_operacion,t.creado_at,t.id) AS saldo
          FROM public.transacciones t
         WHERE t.owner_id = p_owner AND t.ciclo_id = p_ciclo_id
           AND t.anulado = false AND t.metodo_pago = 'efectivo'
           AND t.fecha_operacion > v_base_fecha
      ) q;

    SELECT COALESCE(MIN(q.saldo), v_base_banco)
      INTO v_min_banco
      FROM (
        SELECT COALESCE(v_base_banco,0) + SUM(CASE
            WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso')
                THEN t.monto
            ELSE -t.monto
        END) OVER (ORDER BY t.fecha_operacion,t.creado_at,t.id) AS saldo
          FROM public.transacciones t
         WHERE t.owner_id = p_owner AND t.ciclo_id = p_ciclo_id
           AND t.anulado = false AND t.metodo_pago = 'transferencia'
           AND t.fecha_operacion > v_base_fecha
      ) q;

    SELECT COALESCE(MIN(q.saldo),COALESCE(v_base_efectivo,0)+COALESCE(v_base_banco,0))
      INTO v_min_total
      FROM (
        SELECT COALESCE(v_base_efectivo,0)+COALESCE(v_base_banco,0)
               + SUM(CASE
                   WHEN t.tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa','ajuste_ingreso')
                       THEN t.monto
                   ELSE -t.monto
                 END) OVER (ORDER BY t.fecha_operacion,t.creado_at,t.id) AS saldo
          FROM public.transacciones t
         WHERE t.owner_id = p_owner AND t.ciclo_id = p_ciclo_id
           AND t.anulado = false AND t.fecha_operacion > v_base_fecha
      ) q;

    IF COALESCE(v_min_efectivo,0) < 0 THEN
        RAISE EXCEPTION 'La operacion dejaria efectivo negativo; minimo proyectado: %.', v_min_efectivo;
    END IF;
    IF COALESCE(v_min_banco,0) < 0 THEN
        RAISE EXCEPTION 'La operacion dejaria saldo bancario negativo; minimo proyectado: %.', v_min_banco;
    END IF;
    IF COALESCE(v_min_total,0) < COALESCE(v_reserva,0) THEN
        RAISE EXCEPTION 'La operacion vulneraria reserva_minima; liquidez minima %, reserva %.',
            v_min_total, v_reserva;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.liquidez_actual(p_ciclo_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_reserva numeric(12,2);
    v_efectivo numeric(12,2);
    v_banco numeric(12,2);
    v_fecha date := public.fn_hoy_mx();
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
    SELECT c.reserva_minima INTO v_reserva
      FROM public.ciclos c
     WHERE c.id = p_ciclo_id AND c.owner_id = v_owner;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;
    v_efectivo := public.fn_efectivo_disponible(p_ciclo_id, v_fecha);
    v_banco := public.fn_saldo_transferencias(p_ciclo_id, v_fecha);
    RETURN pg_catalog.jsonb_build_object(
        'ciclo_id',p_ciclo_id,'fecha',v_fecha,
        'efectivo',COALESCE(v_efectivo,0),
        'transferencias',COALESCE(v_banco,0),
        'liquidez_total',COALESCE(v_efectivo,0)+COALESCE(v_banco,0),
        'reserva_minima',COALESCE(v_reserva,0),
        'disponible_sobre_reserva',COALESCE(v_efectivo,0)+COALESCE(v_banco,0)-COALESCE(v_reserva,0)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_actualizar_estado_prestamo(p_owner uuid, p_prestamo_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_capital numeric(12,2);
    v_interes numeric(12,2);
    v_estado text;
    v_pagado numeric(14,2);
    v_nuevo_estado text;
BEGIN
    IF p_owner IS NULL OR p_owner IS DISTINCT FROM auth.uid() THEN
        RAISE EXCEPTION 'No autenticado o propietario invalido.';
    END IF;
    SELECT p.capital_original,p.interes_total,p.estado
      INTO v_capital,v_interes,v_estado
      FROM public.prestamos p
     WHERE p.id = p_prestamo_id AND p.owner_id = p_owner;
    IF NOT FOUND OR v_estado = 'anulado' THEN RETURN; END IF;

    SELECT COALESCE(SUM(t.monto),0) INTO v_pagado
      FROM public.transacciones t
     WHERE t.owner_id = p_owner AND t.prestamo_id = p_prestamo_id
       AND t.tipo_movimiento = 'abono_prestamo' AND t.anulado = false;
    v_nuevo_estado := CASE
        WHEN COALESCE(v_capital,0)+COALESCE(v_interes,0)-COALESCE(v_pagado,0) <= 0.01
            THEN 'liquidado'
        ELSE 'activo'
    END;
    IF v_estado IS DISTINCT FROM v_nuevo_estado THEN
        PERFORM pg_catalog.set_config('app.estado_prestamo','on',true);
        UPDATE public.prestamos SET estado = v_nuevo_estado
         WHERE id = p_prestamo_id AND owner_id = p_owner;
    END IF;
END;
$$;

-- 6. RPC DE NEGOCIO

CREATE OR REPLACE FUNCTION public.registrar_transaccion(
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
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_id uuid;
    v_existente public.transacciones%ROWTYPE;
    v_prestamo public.prestamos%ROWTYPE;
    v_participante public.socios_y_clientes%ROWTYPE;
    v_activo boolean;
    v_interes_pagado numeric(12,2);
    v_capital_pagado numeric(12,2);
    v_interes_pendiente numeric(12,2);
    v_capital_pendiente numeric(12,2);
    v_interes_aplicado numeric(12,2) := 0;
    v_capital_aplicado numeric(12,2) := 0;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
    IF p_id IS NULL THEN RAISE EXCEPTION 'p_id es obligatorio para garantizar idempotencia.'; END IF;
    IF p_tipo_movimiento = 'abono_prestamo' AND p_participante_id IS NULL THEN
        RAISE EXCEPTION 'Un abono requiere participante_id para conservar la idempotencia.';
    END IF;
    IF p_id IS NOT NULL THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_owner::text||p_id::text,0));
        SELECT t.* INTO v_existente FROM public.transacciones t
         WHERE t.owner_id = v_owner AND t.p_id = $9;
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
    END IF;

    IF p_tipo_movimiento IS NULL OR p_tipo_movimiento NOT IN (
        'ahorro_semanal','abono_prestamo','pago_multa',
        'retiro_caja','gasto','ajuste_ingreso','ajuste_egreso'
    ) THEN RAISE EXCEPTION 'Tipo de movimiento no permitido en esta funcion.'; END IF;
    IF p_monto IS NULL OR p_monto <= 0 OR p_monto <> pg_catalog.round(p_monto,2) THEN
        RAISE EXCEPTION 'El monto debe ser mayor que cero y tener maximo dos decimales.';
    END IF;
    IF p_metodo_pago IS NULL OR p_metodo_pago NOT IN ('efectivo','transferencia') THEN
        RAISE EXCEPTION 'Metodo de pago invalido.';
    END IF;
    IF p_nota IS NOT NULL AND pg_catalog.length(p_nota) > 1000 THEN
        RAISE EXCEPTION 'La nota no puede exceder 1000 caracteres.';
    END IF;

    SELECT c.activo INTO v_activo FROM public.ciclos c
     WHERE c.id = p_ciclo_id AND c.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND OR v_activo IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'No se encontro un ciclo activo para este propietario.';
    END IF;
    PERFORM public.fn_verificar_periodo_abierto(v_owner,p_ciclo_id,p_fecha_operacion);

    IF p_tipo_movimiento = 'abono_prestamo' THEN
        IF p_prestamo_id IS NULL THEN RAISE EXCEPTION 'Un abono requiere prestamo_id.'; END IF;
        SELECT p.* INTO v_prestamo FROM public.prestamos p
         WHERE p.id = p_prestamo_id AND p.owner_id = v_owner AND p.ciclo_id = p_ciclo_id
         FOR UPDATE;
        IF NOT FOUND OR v_prestamo.estado <> 'activo' THEN
            RAISE EXCEPTION 'Prestamo activo no encontrado en el ciclo.';
        END IF;
        IF p_participante_id IS DISTINCT FROM v_prestamo.participante_id THEN
            RAISE EXCEPTION 'El participante no coincide con el prestamo.';
        END IF;
        SELECT COALESCE(SUM(t.interes_aplicado),0),COALESCE(SUM(t.capital_aplicado),0)
          INTO v_interes_pagado,v_capital_pagado
          FROM public.transacciones t
         WHERE t.owner_id = v_owner AND t.prestamo_id = p_prestamo_id
           AND t.tipo_movimiento = 'abono_prestamo' AND t.anulado = false;
        v_interes_pendiente := GREATEST(v_prestamo.interes_total-COALESCE(v_interes_pagado,0),0);
        v_capital_pendiente := GREATEST(v_prestamo.capital_original-COALESCE(v_capital_pagado,0),0);
        IF p_monto > v_interes_pendiente+v_capital_pendiente THEN
            RAISE EXCEPTION 'El abono excede el saldo pendiente.';
        END IF;
        v_interes_aplicado := LEAST(p_monto,v_interes_pendiente);
        v_capital_aplicado := p_monto-v_interes_aplicado;
        IF v_capital_aplicado > v_capital_pendiente THEN
            RAISE EXCEPTION 'El abono excede el capital pendiente.';
        END IF;
    ELSIF p_prestamo_id IS NOT NULL THEN
        RAISE EXCEPTION 'prestamo_id solo se usa para abono_prestamo.';
    END IF;

    IF p_tipo_movimiento IN ('ahorro_semanal','abono_prestamo','pago_multa')
       AND p_participante_id IS NULL THEN
        RAISE EXCEPTION 'Este movimiento requiere participante_id.';
    END IF;
    IF p_participante_id IS NOT NULL THEN
        SELECT s.* INTO v_participante FROM public.socios_y_clientes s
         WHERE s.id = p_participante_id AND s.owner_id = v_owner FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Participante no encontrado.'; END IF;
        IF v_participante.estatus = 'inactivo' THEN
            RAISE EXCEPTION 'Un participante inactivo no puede operar.';
        END IF;
        IF v_participante.estatus = 'cartera_vencida'
           AND p_tipo_movimiento NOT IN ('abono_prestamo','pago_multa') THEN
            RAISE EXCEPTION 'Cartera vencida solo permite abonos y pago de multas.';
        END IF;
        IF p_tipo_movimiento = 'ahorro_semanal' AND v_participante.tipo <> 'socio' THEN
            RAISE EXCEPTION 'Los externos no pueden registrar ahorro semanal.';
        END IF;
    END IF;

    INSERT INTO public.transacciones (
        owner_id,ciclo_id,participante_id,prestamo_id,fecha_operacion,tipo_movimiento,
        monto,metodo_pago,capital_aplicado,interes_aplicado,nota,p_id
    )
    VALUES (
        v_owner,p_ciclo_id,p_participante_id,p_prestamo_id,p_fecha_operacion,p_tipo_movimiento,
        p_monto,p_metodo_pago,v_capital_aplicado,v_interes_aplicado,p_nota,p_id
    )
    ON CONFLICT ON CONSTRAINT uq_transacciones_owner_pid DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
        SELECT t.* INTO v_existente FROM public.transacciones t
         WHERE t.owner_id = v_owner AND t.p_id = $9;
        IF NOT FOUND
           OR v_existente.ciclo_id IS DISTINCT FROM p_ciclo_id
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

    IF p_tipo_movimiento = 'abono_prestamo' THEN
        PERFORM public.fn_actualizar_estado_prestamo(v_owner,p_prestamo_id);
    END IF;
    PERFORM public.fn_validar_saldos(v_owner,p_ciclo_id);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.crear_prestamo(
    p_ciclo_id uuid,
    p_participante_id uuid,
    p_capital numeric,
    p_plazo_semanas integer,
    p_fecha_desembolso date,
    p_metodo_pago text,
    p_id uuid,
    p_nota text DEFAULT NULL
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_id uuid;
    v_existente public.prestamos%ROWTYPE;
    v_participante public.socios_y_clientes%ROWTYPE;
    v_activo boolean;
    v_fin date;
    v_reserva numeric(12,2);
    v_tasa numeric(6,4);
    v_interes numeric(12,2);
    v_vencimiento date;
    v_liquidez numeric(14,2);
    v_credito_pendiente numeric(14,2);
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
    IF p_id IS NULL THEN RAISE EXCEPTION 'p_id es obligatorio para crear un prestamo de forma idempotente.'; END IF;
    IF p_id IS NOT NULL THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_owner::text||p_id::text,0));
        SELECT p.* INTO v_existente FROM public.prestamos p
         WHERE p.owner_id = v_owner AND p.p_id = $7;
        IF FOUND THEN
            IF v_existente.ciclo_id IS DISTINCT FROM p_ciclo_id
               OR v_existente.participante_id IS DISTINCT FROM p_participante_id
               OR v_existente.capital_original IS DISTINCT FROM p_capital
               OR v_existente.plazo_semanas IS DISTINCT FROM p_plazo_semanas
               OR v_existente.fecha_desembolso IS DISTINCT FROM p_fecha_desembolso
               OR v_existente.nota IS DISTINCT FROM p_nota
               OR v_existente.metodo_pago_desembolso IS DISTINCT FROM p_metodo_pago THEN
                RAISE EXCEPTION 'p_id ya fue usado con datos diferentes.';
            END IF;
            RETURN v_existente.id;
        END IF;
    END IF;
    IF p_capital IS NULL OR p_capital <= 0 OR p_capital <> pg_catalog.round(p_capital,2) THEN
        RAISE EXCEPTION 'El capital debe ser mayor que cero y tener maximo dos decimales.';
    END IF;
    IF p_plazo_semanas IS NULL OR p_plazo_semanas <= 0 THEN
        RAISE EXCEPTION 'El plazo debe ser al menos una semana.';
    END IF;
    IF p_metodo_pago IS NULL OR p_metodo_pago NOT IN ('efectivo','transferencia') THEN
        RAISE EXCEPTION 'Metodo de desembolso invalido.';
    END IF;
    IF p_nota IS NOT NULL AND pg_catalog.length(p_nota) > 1000 THEN
        RAISE EXCEPTION 'La nota no puede exceder 1000 caracteres.';
    END IF;

    SELECT c.fecha_fin,c.activo,c.reserva_minima INTO v_fin,v_activo,v_reserva
      FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND OR v_activo IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'No se encontro un ciclo activo.';
    END IF;
    PERFORM public.fn_verificar_periodo_abierto(v_owner,p_ciclo_id,p_fecha_desembolso);

    SELECT s.* INTO v_participante FROM public.socios_y_clientes s
     WHERE s.id = p_participante_id AND s.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND OR v_participante.estatus <> 'activo' THEN
        RAISE EXCEPTION 'Solo participantes activos pueden recibir prestamos.';
    END IF;

    v_vencimiento := p_fecha_desembolso + (p_plazo_semanas*7);
    IF v_vencimiento > v_fin THEN
        RAISE EXCEPTION 'El vencimiento excede la fecha final del ciclo.';
    END IF;
    v_tasa := 0.0500;
    v_interes := pg_catalog.round(p_capital*v_tasa,2);
    v_liquidez := public.fn_efectivo_disponible(p_ciclo_id,p_fecha_desembolso)
                 + public.fn_saldo_transferencias(p_ciclo_id,p_fecha_desembolso);
    IF v_liquidez-p_capital < v_reserva THEN
        RAISE EXCEPTION 'El desembolso vulneraria reserva_minima.';
    END IF;

    IF v_participante.tipo = 'externo' THEN
        SELECT COALESCE(SUM(GREATEST(p.capital_original-COALESCE(pagos.capital_pagado,0),0)),0)
          INTO v_credito_pendiente
          FROM public.prestamos p
          LEFT JOIN (
              SELECT t.prestamo_id,SUM(t.capital_aplicado) AS capital_pagado
                FROM public.transacciones t
               WHERE t.owner_id = v_owner AND t.tipo_movimiento = 'abono_prestamo'
                 AND t.anulado = false
               GROUP BY t.prestamo_id
          ) pagos ON pagos.prestamo_id = p.id
         WHERE p.owner_id = v_owner AND p.participante_id = p_participante_id
           AND p.estado = 'activo';
        IF COALESCE(v_credito_pendiente,0)+p_capital > v_participante.limite_credito THEN
            RAISE EXCEPTION 'El prestamo excede el limite de credito externo.';
        END IF;
    END IF;

    INSERT INTO public.prestamos (
        owner_id,ciclo_id,participante_id,fecha_desembolso,fecha_vencimiento,
        capital_original,plazo_semanas,tasa_interes,interes_total,metodo_pago_desembolso,
        estado,nota,p_id
    )
    VALUES (
        v_owner,p_ciclo_id,p_participante_id,p_fecha_desembolso,v_vencimiento,
        p_capital,p_plazo_semanas,v_tasa,v_interes,p_metodo_pago,'activo',p_nota,p_id
    )
    ON CONFLICT ON CONSTRAINT uq_prestamos_owner_pid DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
        SELECT p.* INTO v_existente FROM public.prestamos p
         WHERE p.owner_id = v_owner AND p.p_id = $7;
        IF NOT FOUND
           OR v_existente.ciclo_id IS DISTINCT FROM p_ciclo_id
           OR v_existente.participante_id IS DISTINCT FROM p_participante_id
           OR v_existente.capital_original IS DISTINCT FROM p_capital
           OR v_existente.plazo_semanas IS DISTINCT FROM p_plazo_semanas
           OR v_existente.fecha_desembolso IS DISTINCT FROM p_fecha_desembolso
           OR v_existente.nota IS DISTINCT FROM p_nota
           OR v_existente.metodo_pago_desembolso IS DISTINCT FROM p_metodo_pago THEN
            RAISE EXCEPTION 'p_id ya fue usado con datos diferentes.';
        END IF;
        RETURN v_existente.id;
    END IF;

    INSERT INTO public.transacciones (
        owner_id,ciclo_id,participante_id,prestamo_id,fecha_operacion,
        tipo_movimiento,monto,metodo_pago,nota
    )
    VALUES (
        v_owner,p_ciclo_id,p_participante_id,v_id,p_fecha_desembolso,
        'desembolso_prestamo',p_capital,p_metodo_pago,p_nota
    );
    PERFORM public.fn_validar_saldos(v_owner,p_ciclo_id);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.anular_transaccion(p_transaccion_id uuid,p_motivo text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_ciclo_id uuid;
    v_tx public.transacciones%ROWTYPE;
    v_log_id uuid;
    v_hay_abonos boolean;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
    IF p_motivo IS NULL OR pg_catalog.length(pg_catalog.btrim(p_motivo)) < 5 THEN
        RAISE EXCEPTION 'El motivo debe tener al menos cinco caracteres.';
    END IF;
    SELECT t.ciclo_id INTO v_ciclo_id FROM public.transacciones t
     WHERE t.id = p_transaccion_id AND t.owner_id = v_owner;
    IF NOT FOUND THEN RAISE EXCEPTION 'Transaccion no encontrada.'; END IF;
    PERFORM 1 FROM public.ciclos c
     WHERE c.id = v_ciclo_id AND c.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Ciclo no encontrado.'; END IF;
    SELECT t.* INTO v_tx FROM public.transacciones t
     WHERE t.id = p_transaccion_id AND t.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Transaccion no encontrada.'; END IF;

    IF v_tx.anulado THEN
        SELECT b.id INTO v_log_id FROM public.bitacora_anulaciones b
         WHERE b.owner_id = v_owner AND b.transaccion_id = p_transaccion_id;
        RETURN v_log_id;
    END IF;
    PERFORM public.fn_verificar_periodo_abierto(v_owner,v_tx.ciclo_id,v_tx.fecha_operacion);

    IF v_tx.tipo_movimiento = 'desembolso_prestamo' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.transacciones t
             WHERE t.owner_id = v_owner AND t.prestamo_id = v_tx.prestamo_id
               AND t.tipo_movimiento = 'abono_prestamo' AND t.anulado = false
        ) INTO v_hay_abonos;
        IF v_hay_abonos THEN
            RAISE EXCEPTION 'No se puede anular un desembolso con abonos registrados.';
        END IF;
    END IF;

    PERFORM pg_catalog.set_config('app.anulando','on',true);
    UPDATE public.transacciones SET anulado = true, anulado_at = pg_catalog.now()
     WHERE id = p_transaccion_id AND owner_id = v_owner;
    INSERT INTO public.bitacora_anulaciones(owner_id,transaccion_id,motivo,usuario_id)
    VALUES (v_owner,p_transaccion_id,pg_catalog.btrim(p_motivo),v_owner)
    RETURNING id INTO v_log_id;

    IF v_tx.tipo_movimiento = 'desembolso_prestamo' THEN
        PERFORM pg_catalog.set_config('app.estado_prestamo','on',true);
        UPDATE public.prestamos SET estado = 'anulado'
         WHERE id = v_tx.prestamo_id AND owner_id = v_owner;
    ELSIF v_tx.tipo_movimiento = 'abono_prestamo' THEN
        PERFORM public.fn_actualizar_estado_prestamo(v_owner,v_tx.prestamo_id);
    END IF;
    PERFORM public.fn_validar_saldos(v_owner,v_tx.ciclo_id);
    RETURN v_log_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.cerrar_arqueo(
    p_ciclo_id uuid,
    p_fecha_sabado date,
    p_efectivo_fisico_real numeric,
    p_saldo_banco_real numeric,
    p_nota_ajuste text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_inicio date;
    v_fin date;
    v_activo boolean;
    v_anterior date;
    v_siguiente date;
    v_efectivo_teorico numeric(12,2);
    v_banco_teorico numeric(12,2);
    v_diferencia numeric(12,2);
    v_diferencia_banco numeric(12,2);
    v_estatus text;
    v_id uuid;
    c_tolerancia constant numeric(12,2) := 10.00;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
    IF p_efectivo_fisico_real IS NULL OR p_efectivo_fisico_real < 0
       OR p_efectivo_fisico_real <> pg_catalog.round(p_efectivo_fisico_real,2) THEN
        RAISE EXCEPTION 'El efectivo fisico debe ser >= 0 y tener maximo dos decimales.';
    END IF;
    IF p_saldo_banco_real IS NULL OR p_saldo_banco_real < 0
       OR p_saldo_banco_real <> pg_catalog.round(p_saldo_banco_real,2) THEN
        RAISE EXCEPTION 'El saldo bancario debe ser >= 0 y tener maximo dos decimales.';
    END IF;
    IF p_fecha_sabado IS NULL OR EXTRACT(DOW FROM p_fecha_sabado) <> 6 THEN
        RAISE EXCEPTION 'La fecha del arqueo debe ser sabado.';
    END IF;
    IF p_fecha_sabado > public.fn_hoy_mx() THEN
        RAISE EXCEPTION 'No se puede cerrar un sabado futuro.';
    END IF;
    IF p_nota_ajuste IS NOT NULL AND pg_catalog.length(p_nota_ajuste) > 1000 THEN
        RAISE EXCEPTION 'La nota no puede exceder 1000 caracteres.';
    END IF;

    SELECT c.fecha_inicio,c.fecha_fin,c.activo INTO v_inicio,v_fin,v_activo
      FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND OR v_activo IS DISTINCT FROM true THEN RAISE EXCEPTION 'Ciclo activo no encontrado.'; END IF;
    IF p_fecha_sabado < v_inicio OR p_fecha_sabado > v_fin THEN
        RAISE EXCEPTION 'La fecha queda fuera del ciclo.';
    END IF;

    SELECT a.fecha_sabado INTO v_anterior FROM public.arqueos_semanales a
     WHERE a.owner_id = v_owner AND a.ciclo_id = p_ciclo_id
     ORDER BY a.fecha_sabado DESC LIMIT 1;
    IF NOT FOUND THEN v_siguiente := v_inicio; ELSE v_siguiente := v_anterior + 7; END IF;
    IF p_fecha_sabado <> v_siguiente THEN
        RAISE EXCEPTION 'El arqueo debe ser secuencial. Fecha esperada: %.',v_siguiente;
    END IF;

    v_efectivo_teorico := public.fn_efectivo_disponible(p_ciclo_id,p_fecha_sabado);
    v_banco_teorico := public.fn_saldo_transferencias(p_ciclo_id,p_fecha_sabado);
    v_diferencia := p_efectivo_fisico_real-v_efectivo_teorico;
    v_diferencia_banco := p_saldo_banco_real-v_banco_teorico;

    IF v_efectivo_teorico < 0 OR v_banco_teorico < 0
       OR pg_catalog.abs(v_diferencia) > c_tolerancia
       OR pg_catalog.abs(v_diferencia_banco) > c_tolerancia THEN
        IF p_nota_ajuste IS NULL OR pg_catalog.length(pg_catalog.btrim(p_nota_ajuste)) < 5 THEN
            RAISE EXCEPTION 'Se requiere nota de ajuste de al menos cinco caracteres por discrepancia.';
        END IF;
        v_estatus := 'cerrado_con_discrepancia';
    ELSE
        v_estatus := 'cerrado';
    END IF;

    INSERT INTO public.arqueos_semanales(
        owner_id,ciclo_id,fecha_sabado,efectivo_teorico,efectivo_fisico_real,diferencia,
        banco_teorico,saldo_banco_real,diferencia_banco,estatus_cierre,nota_ajuste
    )
    VALUES (
        v_owner,p_ciclo_id,p_fecha_sabado,v_efectivo_teorico,p_efectivo_fisico_real,v_diferencia,
        v_banco_teorico,p_saldo_banco_real,v_diferencia_banco,v_estatus,p_nota_ajuste
    )
    RETURNING id INTO v_id;

    RETURN pg_catalog.jsonb_build_object(
        'id',v_id,'fecha_sabado',p_fecha_sabado,
        'efectivo_teorico',v_efectivo_teorico,'efectivo_fisico_real',p_efectivo_fisico_real,
        'diferencia',v_diferencia,'banco_teorico',v_banco_teorico,
        'saldo_banco_real',p_saldo_banco_real,'diferencia_banco',v_diferencia_banco,
        'estatus_cierre',v_estatus
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.cerrar_ciclo(p_ciclo_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    v_owner uuid := auth.uid();
    v_inicio date;
    v_fin date;
    v_activo boolean;
    v_ultimo_arqueo public.arqueos_semanales%ROWTYPE;
    v_prestamo_pendiente boolean;
    v_intereses numeric(12,2);
    v_multas numeric(12,2);
    v_gastos numeric(12,2);
    v_utilidad numeric(12,2);
    v_total_ahorro numeric(12,2);
    v_cierre_id uuid;
    v_num_socios integer;
    v_indice integer := 0;
    v_porcentaje numeric(7,4);
    v_porcentaje_asignado numeric(7,4) := 0;
    v_monto numeric(12,2);
    v_monto_asignado numeric(12,2) := 0;
    r record;
BEGIN
    IF v_owner IS NULL THEN RAISE EXCEPTION 'No autenticado.'; END IF;
    SELECT c.fecha_inicio,c.fecha_fin,c.activo INTO v_inicio,v_fin,v_activo
      FROM public.ciclos c WHERE c.id = p_ciclo_id AND c.owner_id = v_owner FOR UPDATE;
    IF NOT FOUND OR v_activo IS DISTINCT FROM true THEN RAISE EXCEPTION 'Ciclo activo no encontrado.'; END IF;

    SELECT a.* INTO v_ultimo_arqueo FROM public.arqueos_semanales a
     WHERE a.owner_id = v_owner AND a.ciclo_id = p_ciclo_id AND a.fecha_sabado = v_fin;
    IF NOT FOUND THEN RAISE EXCEPTION 'El ultimo sabado del ciclo debe tener un arqueo.'; END IF;

    SELECT EXISTS (
        SELECT 1
          FROM public.prestamos p
          LEFT JOIN (
              SELECT t.prestamo_id,SUM(t.capital_aplicado) AS capital_pagado,
                     SUM(t.interes_aplicado) AS interes_pagado
                FROM public.transacciones t
               WHERE t.owner_id = v_owner AND t.tipo_movimiento = 'abono_prestamo'
                 AND t.anulado = false
               GROUP BY t.prestamo_id
          ) pagos ON pagos.prestamo_id = p.id
         WHERE p.owner_id = v_owner AND p.ciclo_id = p_ciclo_id AND p.estado = 'activo'
           AND p.capital_original+p.interes_total
               -COALESCE(pagos.capital_pagado,0)-COALESCE(pagos.interes_pagado,0) > 0.01
    ) INTO v_prestamo_pendiente;
    IF v_prestamo_pendiente THEN
        RAISE EXCEPTION 'No se cierra el ciclo con prestamos cuyo saldo exceda $0.01.';
    END IF;

    SELECT COALESCE(SUM(t.interes_aplicado) FILTER (WHERE t.tipo_movimiento='abono_prestamo'),0),
           COALESCE(SUM(t.monto) FILTER (WHERE t.tipo_movimiento='pago_multa'),0),
           COALESCE(SUM(t.monto) FILTER (WHERE t.tipo_movimiento='gasto'),0)
      INTO v_intereses,v_multas,v_gastos
      FROM public.transacciones t
     WHERE t.owner_id=v_owner AND t.ciclo_id=p_ciclo_id AND t.anulado=false;
    v_utilidad := pg_catalog.round(COALESCE(v_intereses,0)+COALESCE(v_multas,0)-COALESCE(v_gastos,0),2);

    SELECT COALESCE(SUM(t.monto),0) INTO v_total_ahorro
      FROM public.transacciones t
      JOIN public.socios_y_clientes s ON s.id=t.participante_id AND s.owner_id=t.owner_id
     WHERE t.owner_id=v_owner AND t.ciclo_id=p_ciclo_id
       AND t.tipo_movimiento='ahorro_semanal' AND t.anulado=false AND s.tipo='socio';
    IF COALESCE(v_total_ahorro,0) <= 0 THEN
        RAISE EXCEPTION 'No hay ahorro positivo para repartir.';
    END IF;

    INSERT INTO public.cierres_ciclo(
        owner_id,ciclo_id,ultimo_arqueo,efectivo_final,banco_final,
        intereses_cobrados,multas_cobradas,gastos,utilidad_neta,total_ahorro
    )
    VALUES (
        v_owner,p_ciclo_id,v_fin,v_ultimo_arqueo.efectivo_fisico_real,v_ultimo_arqueo.saldo_banco_real,
        COALESCE(v_intereses,0),COALESCE(v_multas,0),COALESCE(v_gastos,0),v_utilidad,v_total_ahorro
    )
    RETURNING id INTO v_cierre_id;

    SELECT pg_catalog.count(*) INTO v_num_socios FROM (
        SELECT t.participante_id
          FROM public.transacciones t
          JOIN public.socios_y_clientes s ON s.id=t.participante_id AND s.owner_id=t.owner_id
         WHERE t.owner_id=v_owner AND t.ciclo_id=p_ciclo_id
           AND t.tipo_movimiento='ahorro_semanal' AND t.anulado=false AND s.tipo='socio'
         GROUP BY t.participante_id HAVING SUM(t.monto)>0
    ) socios_con_ahorro;

    FOR r IN
        SELECT t.participante_id,SUM(t.monto)::numeric(12,2) AS ahorro
          FROM public.transacciones t
          JOIN public.socios_y_clientes s ON s.id=t.participante_id AND s.owner_id=t.owner_id
         WHERE t.owner_id=v_owner AND t.ciclo_id=p_ciclo_id
           AND t.tipo_movimiento='ahorro_semanal' AND t.anulado=false AND s.tipo='socio'
         GROUP BY t.participante_id HAVING SUM(t.monto)>0
         ORDER BY t.participante_id
    LOOP
        v_indice := v_indice+1;
        IF v_indice=v_num_socios THEN
            v_porcentaje := pg_catalog.round(100.0000-v_porcentaje_asignado,4);
            v_monto := pg_catalog.round(v_utilidad-v_monto_asignado,2);
        ELSE
            v_porcentaje := pg_catalog.round((r.ahorro/v_total_ahorro)*100,4);
            v_monto := pg_catalog.round((v_utilidad*r.ahorro)/v_total_ahorro,2);
            v_porcentaje_asignado := v_porcentaje_asignado+v_porcentaje;
            v_monto_asignado := v_monto_asignado+v_monto;
        END IF;
        INSERT INTO public.reparto_utilidades(
            owner_id,cierre_id,participante_id,ahorro_base,porcentaje,monto_utilidad
        )
        VALUES(v_owner,v_cierre_id,r.participante_id,r.ahorro,v_porcentaje,v_monto);
    END LOOP;

    PERFORM pg_catalog.set_config('app.cerrando_ciclo','on',true);
    UPDATE public.ciclos SET activo=false WHERE id=p_ciclo_id AND owner_id=v_owner;
    RETURN v_cierre_id;
END;
$$;

-- 7. VISTAS ANALITICAS

CREATE OR REPLACE VIEW public.v_ganancias
WITH (security_invoker = true)
AS
SELECT c.owner_id,c.id AS ciclo_id,c.nombre AS ciclo,
       COALESCE(SUM(t.interes_aplicado) FILTER (WHERE t.tipo_movimiento='abono_prestamo'),0)::numeric(12,2) AS intereses_cobrados,
       COALESCE(SUM(t.monto) FILTER (WHERE t.tipo_movimiento='pago_multa'),0)::numeric(12,2) AS multas_cobradas,
       COALESCE(SUM(t.monto) FILTER (WHERE t.tipo_movimiento='gasto'),0)::numeric(12,2) AS gastos,
       (
          COALESCE(SUM(t.interes_aplicado) FILTER (WHERE t.tipo_movimiento='abono_prestamo'),0)
          +COALESCE(SUM(t.monto) FILTER (WHERE t.tipo_movimiento='pago_multa'),0)
          -COALESCE(SUM(t.monto) FILTER (WHERE t.tipo_movimiento='gasto'),0)
       )::numeric(12,2) AS utilidad_neta
  FROM public.ciclos c
  LEFT JOIN public.transacciones t
    ON t.ciclo_id=c.id AND t.owner_id=c.owner_id AND t.anulado=false
 GROUP BY c.owner_id,c.id,c.nombre;

CREATE OR REPLACE VIEW public.v_flujo_semanal
WITH (security_invoker = true)
AS
WITH sabados AS (
    SELECT c.owner_id,c.id AS ciclo_id,gs::date AS semana_sabado
      FROM public.ciclos c
      CROSS JOIN LATERAL pg_catalog.generate_series(
          c.fecha_inicio::timestamp,
          LEAST(c.fecha_fin,public.fn_hoy_mx())::timestamp,
          interval '7 days'
      ) AS gs
),
movimientos AS (
    SELECT t.owner_id,t.ciclo_id,t.fecha_operacion AS semana_sabado,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='ahorro_semanal') AS ahorro,
           SUM(t.capital_aplicado) FILTER (WHERE t.tipo_movimiento='abono_prestamo') AS abono_capital,
           SUM(t.interes_aplicado) FILTER (WHERE t.tipo_movimiento='abono_prestamo') AS abono_interes,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='pago_multa') AS multas,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='ajuste_ingreso') AS ajuste_ingreso,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='desembolso_prestamo') AS desembolsos,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='gasto') AS gastos,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='retiro_caja') AS retiros,
           SUM(t.monto) FILTER (WHERE t.tipo_movimiento='ajuste_egreso') AS ajuste_egreso
      FROM public.transacciones t
     WHERE t.anulado=false
     GROUP BY t.owner_id,t.ciclo_id,t.fecha_operacion
)
SELECT s.owner_id,s.ciclo_id,s.semana_sabado,
       COALESCE(m.ahorro,0)::numeric(12,2) AS ahorro,
       COALESCE(m.abono_capital,0)::numeric(12,2) AS abono_capital,
       COALESCE(m.abono_interes,0)::numeric(12,2) AS abono_interes,
       COALESCE(m.multas,0)::numeric(12,2) AS multas,
       COALESCE(m.ajuste_ingreso,0)::numeric(12,2) AS ajuste_ingreso,
       COALESCE(m.desembolsos,0)::numeric(12,2) AS desembolsos,
       COALESCE(m.gastos,0)::numeric(12,2) AS gastos,
       COALESCE(m.retiros,0)::numeric(12,2) AS retiros,
       COALESCE(m.ajuste_egreso,0)::numeric(12,2) AS ajuste_egreso,
       (
          COALESCE(m.ahorro,0)+COALESCE(m.abono_capital,0)+COALESCE(m.abono_interes,0)
          +COALESCE(m.multas,0)+COALESCE(m.ajuste_ingreso,0)-COALESCE(m.desembolsos,0)
          -COALESCE(m.gastos,0)-COALESCE(m.retiros,0)-COALESCE(m.ajuste_egreso,0)
       )::numeric(12,2) AS flujo_neto,
       a.efectivo_teorico,a.efectivo_fisico_real,a.saldo_banco_real,
       a.diferencia,a.diferencia_banco,a.estatus_cierre
  FROM sabados s
  LEFT JOIN movimientos m
    ON m.owner_id=s.owner_id AND m.ciclo_id=s.ciclo_id AND m.semana_sabado=s.semana_sabado
  LEFT JOIN public.arqueos_semanales a
    ON a.owner_id=s.owner_id AND a.ciclo_id=s.ciclo_id AND a.fecha_sabado=s.semana_sabado;

-- 8. PERMISOS FINALES

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT ON
    public.ciclos,public.socios_y_clientes,public.prestamos,public.transacciones,
    public.bitacora_anulaciones,public.arqueos_semanales,public.cierres_ciclo,
    public.reparto_utilidades,public.v_ganancias,public.v_flujo_semanal
TO authenticated;
GRANT INSERT,UPDATE ON public.ciclos,public.socios_y_clientes TO authenticated;

GRANT EXECUTE ON FUNCTION public.fn_hoy_mx() TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_efectivo_disponible(uuid,date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_saldo_transferencias(uuid,date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.liquidez_actual(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_transaccion(uuid,text,numeric,text,date,uuid,uuid,text,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.crear_prestamo(uuid,uuid,numeric,integer,date,text,uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.anular_transaccion(uuid,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cerrar_arqueo(uuid,date,numeric,numeric,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cerrar_ciclo(uuid) TO authenticated;

COMMIT;
