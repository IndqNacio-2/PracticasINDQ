/*
 * Expediente del cliente: bitácora de todo lo que le pasa a un cliente (reservaciones, cancelaciones,
 * reagendas, asistencias, accesos en el checador, pagos y membresías). Por ahora solo se guarda;
 * la pantalla de expediente se hará después leyendo webcobro.cliente_eventos.
 *
 * Se llama dentro de la misma transacción de la operación (si la operación se revierte, el evento
 * también). La tabla la crea db/cliente-eventos.sql al arrancar Cobro; mientras no exista, no se
 * guarda nada y la operación sigue normal.
 *
 * Tipos de evento:
 *   reserva_creada, reserva_cancelada, reserva_reagendada, asistencia_clase, inasistencia_clase,
 *   asistencia_confirmada (desde la app), pago_clase, membresia_comprada, membresia_apartada,
 *   membresia_cancelada, acceso_entrada, acceso_salida (checador)
 */
let tablaLista = false;

async function registrarEvento(db, { clienteId, tipo, descripcion = '', monto = null, referencia = null, datos = {}, origen = null, usuario = null }) {
  const id = Number(clienteId);
  if (!Number.isSafeInteger(id) || id <= 0 || !tipo) return;
  if (!tablaLista) {
    tablaLista = (await db.query("SELECT to_regclass('webcobro.cliente_eventos') IS NOT NULL AS ok")).rows[0]?.ok === true;
    if (!tablaLista) return;
  }
  await db.query(`INSERT INTO webcobro.cliente_eventos (cliente_id, tipo, descripcion, monto, referencia, datos, origen, usuario)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
  [id, tipo, String(descripcion).slice(0, 500), monto === null || monto === undefined ? null : Number(monto),
    referencia === null || referencia === undefined ? null : String(referencia), JSON.stringify(datos ?? {}), origen, usuario]);
}

/** Descripción corta de una reservación (filas con los alias de COLUMNAS_RESERVA). */
const describirReserva = (r) => `${r.class ?? ''} del ${r.fecha ?? ''} a las ${r.time ?? ''}`.trim();

module.exports = { registrarEvento, describirReserva };
