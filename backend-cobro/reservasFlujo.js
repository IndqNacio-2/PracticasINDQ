// Reglas reutilizables sin abrir conexiones ni arrancar el servidor.
function puedeConfirmarAsistencia(reserva) {
  return reserva.paymentStatus === 'pagado'
    && ['pendiente', 'pagado'].includes(reserva.status)
    && reserva.capacityStatus !== 'espera';
}

function marcaLocal(fecha) {
  const dos = n => String(n).padStart(2, '0');
  return `${fecha.getFullYear()}-${dos(fecha.getMonth() + 1)}-${dos(fecha.getDate())} ${dos(fecha.getHours())}:${dos(fecha.getMinutes())}`;
}

const MARCAR = `UPDATE webcobro.reservas SET estado = 'no_asistio'
      WHERE estado IN ('pendiente', 'pagado') AND estado_cupo = 'confirmada'
        AND fecha <> ''
        AND ((hora_fin <> '' AND (fecha || ' ' || hora_fin) <= $1)
          OR (hora_fin = '' AND (fecha || ' ' || hora) < $2))`;

/*
 * Marca como inasistencia las clases que ya pasaron sin asistencia. Con `bloquear`, además
 * aplica el castigo de la app: el socio que no asistió ni canceló ya no puede reservar desde
 * la app hasta que recepción lo valide (PATCH /api/clientes/:id/desbloquear-app).
 */
// Expediente del cliente: cada inasistencia marcada queda en su bitácora.
async function registrarInasistencias(db, filas) {
  const { registrarEvento } = require('./expedienteCliente');
  for (const r of filas ?? []) {
    if (!r.cliente_id) continue;
    await registrarEvento(db, { clienteId: r.cliente_id, tipo: 'inasistencia_clase', referencia: r.codigo, origen: 'sistema',
      descripcion: `No asistió a ${r.clase} del ${r.fecha} a las ${r.hora} (sin cancelar)`, datos: { reservaId: r.id } });
  }
}

async function marcarInasistencias(db, ahora = new Date(), bloquear = false) {
  const limites = [marcaLocal(ahora), marcaLocal(new Date(ahora.getTime() - 15 * 60000))];
  if (!bloquear) {
    const r = await db.query(`${MARCAR} RETURNING id, cliente_id, codigo, clase, fecha, hora`, limites);
    await registrarInasistencias(db, r.rows);
    return r.rowCount;
  }
  const resultado = await db.query(
    `WITH marcadas AS (${MARCAR} RETURNING id, cliente_id, codigo, tipo, clase, fecha, hora),
     castigo AS (
       UPDATE webcobro.clientes c
          SET bloqueo_app = jsonb_build_object('activo', TRUE, 'desde', NOW(),
                'motivo', 'No asistió a una clase reservada y no la canceló.', 'codigoReservacion', COALESCE(m.codigo, ''))
         FROM (SELECT DISTINCT ON (cliente_id) cliente_id, codigo FROM marcadas
                WHERE tipo = 'cliente' AND cliente_id IS NOT NULL ORDER BY cliente_id, codigo) m
        WHERE c.id = m.cliente_id AND NOT COALESCE((c.bloqueo_app->>'activo')::boolean, FALSE)
        RETURNING c.id)
     SELECT (SELECT COUNT(*) FROM marcadas)::int AS marcadas, (SELECT COUNT(*) FROM castigo)::int AS bloqueados,
            (SELECT json_agg(marcadas) FROM marcadas) AS filas`,
    limites,
  );
  await registrarInasistencias(db, resultado.rows[0].filas);
  return resultado.rows[0].marcadas;
}

module.exports = { puedeConfirmarAsistencia, marcarInasistencias };