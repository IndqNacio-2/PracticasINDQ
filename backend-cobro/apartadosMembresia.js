// Membresías apartadas (AP-XXXXX): se apartan en recepción o desde la app y se cobran después.
// No abre conexiones: todas las escrituras usan la transacción del llamador. Lo usan Cobro
// (recepción) y Administrativa (rutas de la app móvil), por eso no depende de Express.
const crypto = require('node:crypto');

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const fallo = (message, status = 409) => Object.assign(new Error(message), { status });

const COLUMNAS = `a.id, a.codigo, a.cliente_id, a.catalogo_id, a.opcion_id, a.condiciones, a.precio::float8 AS precio,
  a.origen, a.estado, a.compra_id, a.creado_en, a.solicitud_id, cl.nombre AS cliente`;

// Mismos nombres que la pantalla de Membresías y la app.
function aApartado(r) {
  return {
    idApartado: String(r.id), codigo: r.codigo, idCliente: String(r.cliente_id), nombreCliente: r.cliente,
    idMembresia: r.catalogo_id, idOpcion: r.opcion_id, nombre: r.condiciones?.nombre ?? 'Membresía',
    opcion: r.condiciones?.opcion ?? {}, precio: Number(r.precio), origen: r.origen, estado: r.estado,
    idCompra: r.compra_id == null ? null : String(r.compra_id), fechaCreacion: new Date(r.creado_en).toISOString(),
  };
}

async function generarCodigo(db, aleatorio = crypto.randomInt) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('webcobro-codigos-apartado'))");
  const inicio = aleatorio(100000);
  const r = await db.query(`SELECT 'AP-' || lpad(((n + $1) % 100000)::text, 5, '0') AS codigo
    FROM generate_series(0, 99999) AS n
    WHERE NOT EXISTS (SELECT 1 FROM webcobro.membresias_apartadas a
      WHERE a.codigo = 'AP-' || lpad(((n + $1) % 100000)::text, 5, '0'))
    ORDER BY n LIMIT 1`, [inicio]);
  if (!r.rows[0]) throw new Error('Se agotaron los códigos de apartado.');
  return r.rows[0].codigo;
}

const normalizarCodigoApartado = (valor) => {
  const limpio = String(valor ?? '').trim().toUpperCase();
  return /^AP-\d{5}$/.test(limpio) ? limpio : null;
};

async function obtener(db, id, bloquear = false) {
  const r = await db.query(`SELECT ${COLUMNAS} FROM webcobro.membresias_apartadas a
    JOIN webcobro.clientes cl ON cl.id = a.cliente_id WHERE a.id = $1${bloquear ? ' FOR UPDATE OF a' : ''}`, [id]);
  return r.rows[0] ?? null;
}

/*
 * Crea el apartado. `condiciones` ya viene validada con membresiasService.condicionesDe.
 * Repetir la misma solicitudId devuelve el mismo apartado (no duplica).
 */
async function crearApartado(db, { clienteId, membresiaId, opcionId, solicitudId, condiciones, origen }) {
  if (!Number.isSafeInteger(clienteId) || clienteId < 1 || !UUID.test(solicitudId || '')) throw fallo('Solicitud inválida.', 400);
  if (!['recepcion', 'app'].includes(origen)) throw fallo('Origen inválido.', 400);
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`webcobro-apartado-${solicitudId}`]);
  const anterior = (await db.query('SELECT id, cliente_id FROM webcobro.membresias_apartadas WHERE solicitud_id = $1', [solicitudId])).rows[0];
  if (anterior) {
    if (anterior.cliente_id !== clienteId) throw fallo('Esta solicitud ya fue utilizada para otro apartado.');
    return { apartado: aApartado(await obtener(db, anterior.id)), repetido: true };
  }
  const cliente = (await db.query('SELECT id, activo FROM webcobro.clientes WHERE id = $1 FOR SHARE', [clienteId])).rows[0];
  if (!cliente || !cliente.activo) throw fallo('El cliente no existe o está inactivo.');
  const pendientes = (await db.query(`SELECT COUNT(*)::int AS n FROM webcobro.membresias_apartadas
    WHERE cliente_id = $1 AND estado = 'apartada'`, [clienteId])).rows[0].n;
  if (pendientes >= 3) throw fallo('El cliente ya tiene 3 membresías apartadas sin pagar. Cobra o cancela alguna antes de apartar otra.');
  const codigo = await generarCodigo(db);
  const r = await db.query(`INSERT INTO webcobro.membresias_apartadas
      (codigo, solicitud_id, cliente_id, catalogo_id, opcion_id, condiciones, precio, origen)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id`,
  [codigo, solicitudId, clienteId, membresiaId, opcionId, JSON.stringify(condiciones), Number(condiciones.opcion.costo), origen]);
  await require('./expedienteCliente').registrarEvento(db, {
    clienteId, tipo: 'membresia_apartada', referencia: codigo, monto: Number(condiciones.opcion.costo), origen,
    descripcion: `Apartó la membresía ${condiciones.nombre ?? ''} (por pagar en recepción)`, datos: { apartadoId: r.rows[0].id, membresiaId, opcionId },
  });
  return { apartado: aApartado(await obtener(db, r.rows[0].id)), repetido: false };
}

/*
 * Cancela un apartado que aún no se cobra. Con clienteId (app móvil) solo encuentra los suyos.
 * Usa la transacción del llamador.
 */
async function cancelarApartado(db, id, clienteId = null) {
  const actual = /^\d+$/.test(String(id)) ? await obtener(db, id, true) : null;
  if (!actual || (clienteId !== null && actual.cliente_id !== clienteId)) throw fallo('Apartado no encontrado.', 404);
  if (actual.estado !== 'apartada') throw fallo(actual.estado === 'cobrada' ? 'Este apartado ya se cobró: no se puede cancelar.' : 'Este apartado ya estaba cancelado.');
  await db.query(`UPDATE webcobro.membresias_apartadas SET estado = 'cancelada', actualizado_en = NOW() WHERE id = $1`, [actual.id]);
  await require('./expedienteCliente').registrarEvento(db, {
    clienteId: actual.cliente_id, tipo: 'membresia_cancelada', referencia: actual.codigo, origen: clienteId !== null ? 'app' : 'recepcion',
    descripcion: `Canceló la membresía apartada ${actual.condiciones?.nombre ?? actual.nombre ?? ''}`.trim(), datos: { apartadoId: actual.id },
  });
  return aApartado({ ...actual, estado: 'cancelada' });
}

module.exports = { COLUMNAS, aApartado, obtener, crearApartado, cancelarApartado, normalizarCodigoApartado, UUID };
