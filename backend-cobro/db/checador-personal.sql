-- Checador del personal (entrenadores, recepción y punto de venta) e inventario.
-- Migración aditiva e idempotente: Cobro la aplica al arrancar (aplicarEsquema). No borra datos.

-- Clasificación de cada entrada: puntual, retardo, inasistencia (falta) o sin_turno.
-- "automatica" = falta registrada por el sistema porque la persona no checó a tiempo.
-- "referencia" = hora contra la que se evaluó (primera clase del día o entrada del local).
ALTER TABLE webcobro.asistencias ADD COLUMN IF NOT EXISTS estado TEXT;
ALTER TABLE webcobro.asistencias ADD COLUMN IF NOT EXISTS automatica BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE webcobro.asistencias ADD COLUMN IF NOT EXISTS referencia TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'webcobro.asistencias'::regclass AND conname = 'asistencias_estado_check') THEN
    ALTER TABLE webcobro.asistencias ADD CONSTRAINT asistencias_estado_check
      CHECK (estado IN ('puntual', 'retardo', 'inasistencia', 'sin_turno'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS asistencias_codigo_creado_idx ON webcobro.asistencias (codigo, creado_en);

-- Horario del local: hora de entrada de recepción y punto de venta por día de la semana
-- (0 = domingo ... 6 = sábado). hora_entrada NULL = ese día no abre (no se evalúa a nadie).
CREATE TABLE IF NOT EXISTS webcobro.horario_local (
  dia_semana INTEGER PRIMARY KEY CHECK (dia_semana BETWEEN 0 AND 6),
  hora_entrada TIME,
  actualizado_por TEXT,
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Quién registró cada movimiento de inventario (id del usuario de la plataforma).
DO $$
BEGIN
  IF to_regclass('webpontoventa.inventory_movements') IS NOT NULL THEN
    ALTER TABLE webpontoventa.inventory_movements ADD COLUMN IF NOT EXISTS registered_by TEXT;
  END IF;
END $$;
