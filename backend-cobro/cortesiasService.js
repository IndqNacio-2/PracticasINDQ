// Cortesías: códigos CT-XXXXXX para asistir a UNA clase sin costo. Tienen vigencia y se usan
// una sola vez: al reservar con el código (en recepción) queda ligado a esa reservación y al
// cliente. La reservación ocupa un lugar en la clase como cualquier otra.
//   GET    /api/cortesias?estado=&q=        administrador y recepción
//   GET    /api/cortesias/codigo/:codigo    administrador y recepción (validar antes de reservar)
//   POST   /api/cortesias                   administrador (emite 1 a 200 códigos)
//   PATCH  /api/cortesias/:id/cancelar      administrador (solo si no se ha usado)
const crypto = require('node:crypto');
const { accesoReservasCobros } = require('./permisosPersonal');

const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O ni 1/I para dictarlos sin errores
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const fallo = (message, status = 409) => Object.assign(new Error(message), { status });

const normalizarCodigo = (valor) => {
  const limpio = String(valor ?? '').trim().toUpperCase().replace(/\s+/g, '');
  const conGuion = /^CT[0-9A-Z]{6}$/.test(limpio) ? `CT-${limpio.slice(2)}` : limpio;
  return /^CT-[0-9A-Z]{6}$/.test(conGuion) ? conGuion : null;
};

// Por qué no se puede usar una cortesía para una clase en `fechaClase` (o null si sí se puede).
function motivoNoUsable(c, hoy, fechaClase) {
  if (!c) return 'El código de cortesía no existe.';
  if (c.estado === 'usada') return `La cortesía ${c.codigo} ya se usó.`;
  if (c.estado === 'cancelada') return `La cortesía ${c.codigo} fue cancelada.`;
  if (hoy > c.hasta) return `La cortesía ${c.codigo} venció el ${c.hasta}.`;
  if (fechaClase < c.desde) return `La cortesía ${c.codigo} es válida a partir del ${c.desde}.`;
  if (fechaClase > c.hasta) return `La cortesía ${c.codigo} solo es válida para clases hasta el ${c.hasta}.`;
  return null;
}

const COLUMNAS = `ct.id, ct.codigo, ct.descripcion, ct.destinatario, to_char(ct.vigente_desde, 'YYYY-MM-DD') AS desde,
  to_char(ct.vigente_hasta, 'YYYY-MM-DD') AS hasta, ct.estado, ct.lote, ct.creada_en, ct.usada_en, ct.reserva_id,
  cl.nombre AS cliente, r.clase, r.fecha AS fecha_clase, r.hora AS hora_clase, r.codigo AS codigo_reserva`;
const DESDE = `FROM webcobro.cortesias ct LEFT JOIN webcobro.clientes cl ON cl.id = ct.cliente_id
  LEFT JOIN webcobro.reservas r ON r.id = ct.reserva_id`;

const fechaLocal = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function aCortesia(r, hoy = fechaLocal()) {
  // "vencida" no se guarda: se deduce de la vigencia para que no haya que actualizar filas.
  const estado = r.estado === 'disponible' && hoy > r.hasta ? 'vencida' : r.estado;
  return {
    idCortesia: String(r.id), codigo: r.codigo, descripcion: r.descripcion, destinatario: r.destinatario,
    vigenteDesde: r.desde, vigenteHasta: r.hasta, estado, lote: r.lote,
    fechaCreacion: new Date(r.creada_en).toISOString(), fechaUso: r.usada_en ? new Date(r.usada_en).toISOString() : null,
    uso: r.reserva_id ? { idReservacion: String(r.reserva_id), cliente: r.cliente, clase: r.clase, fechaClase: r.fecha_clase, horaClase: r.hora_clase, codigoReserva: r.codigo_reserva } : null,
  };
}

function registrarRutas(app, pool, aleatorio = crypto.randomInt) {
  const soloAdmin = (req, res, next) => (req.personal?.rol === 'administrador'
    ? next() : res.status(403).json({ error: 'Solo el administrador puede emitir o cancelar cortesías.' }));
  const responder = (res, e, texto) => {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error(texto, e);
    res.status(500).json({ error: texto });
  };
  app.use('/api/cortesias', accesoReservasCobros);

  app.get('/api/cortesias', async (req, res) => {
    try {
      const filtros = [], args = [];
      const estado = String(req.query.estado ?? '');
      if (estado === 'usada' || estado === 'cancelada') { args.push(estado); filtros.push(`ct.estado = $${args.length}`); }
      if (estado === 'disponible') filtros.push(`ct.estado = 'disponible' AND ct.vigente_hasta >= CURRENT_DATE`);
      if (estado === 'vencida') filtros.push(`ct.estado = 'disponible' AND ct.vigente_hasta < CURRENT_DATE`);
      if (typeof req.query.q === 'string' && req.query.q.trim()) {
        args.push(`%${req.query.q.trim().slice(0, 60)}%`);
        filtros.push(`(ct.codigo ILIKE $${args.length} OR ct.descripcion ILIKE $${args.length} OR ct.destinatario ILIKE $${args.length} OR cl.nombre ILIKE $${args.length})`);
      }
      const filas = await pool.query(`SELECT ${COLUMNAS} ${DESDE} ${filtros.length ? 'WHERE ' + filtros.join(' AND ') : ''}
        ORDER BY ct.creada_en DESC, ct.id DESC LIMIT 1000`, args);
      const hoy = fechaLocal();
      res.json(filas.rows.map((r) => aCortesia(r, hoy)));
    } catch (e) { responder(res, e, 'No se pudieron consultar las cortesías.'); }
  });

  app.get('/api/cortesias/codigo/:codigo', async (req, res) => {
    const codigo = normalizarCodigo(req.params.codigo);
    if (!codigo) return res.status(400).json({ error: 'El código de cortesía debe tener el formato CT-XXXXXX.' });
    try {
      const r = (await pool.query(`SELECT ${COLUMNAS} ${DESDE} WHERE ct.codigo = $1`, [codigo])).rows[0];
      if (!r) return res.status(404).json({ error: 'El código de cortesía no existe.' });
      const cortesia = aCortesia(r);
      // Con ?fecha= se valida para una clase concreta; sin ella, para hoy.
      const fechaClase = FECHA.test(String(req.query.fecha ?? '')) ? String(req.query.fecha) : fechaLocal();
      const motivo = motivoNoUsable(r, fechaLocal(), fechaClase);
      res.json({ ...cortesia, usable: !motivo, motivo });
    } catch (e) { responder(res, e, 'No se pudo validar la cortesía.'); }
  });

  app.post('/api/cortesias', soloAdmin, async (req, res) => {
    const b = req.body ?? {};
    const cantidad = Number(b.cantidad ?? 1);
    const descripcion = typeof b.descripcion === 'string' ? b.descripcion.trim().replace(/\s+/g, ' ') : '';
    const destinatario = typeof b.destinatario === 'string' ? b.destinatario.trim().replace(/\s+/g, ' ') : '';
    const hoy = fechaLocal();
    const desde = b.vigenteDesde ?? hoy;
    const hasta = b.vigenteHasta;
    try {
      if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 200) throw fallo('Puedes emitir de 1 a 200 cortesías a la vez.', 400);
      if (descripcion.length < 3 || descripcion.length > 120) throw fallo('Escribe para qué es la cortesía (3 a 120 caracteres).', 400);
      if (destinatario.length > 120) throw fallo('El destinatario no puede pasar de 120 caracteres.', 400);
      if (!FECHA.test(String(desde)) || !FECHA.test(String(hasta ?? ''))) throw fallo('Indica la vigencia: desde y hasta (AAAA-MM-DD).', 400);
      if (hasta < desde) throw fallo('La fecha final de la vigencia no puede ser anterior a la inicial.', 400);
      if (hasta < hoy) throw fallo('La vigencia no puede terminar antes de hoy.', 400);
      const lote = cantidad > 1 ? `L-${Date.now().toString(36).toUpperCase()}` : '';
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const creadas = [];
        while (creadas.length < cantidad) {
          const codigo = 'CT-' + Array.from({ length: 6 }, () => ALFABETO[aleatorio(ALFABETO.length)]).join('');
          const r = await db.query(`INSERT INTO webcobro.cortesias (codigo, descripcion, destinatario, vigente_desde, vigente_hasta, creada_por, lote)
            VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (codigo) DO NOTHING RETURNING id`,
          [codigo, descripcion, destinatario, desde, hasta, req.personal.id, lote]);
          if (r.rows[0]) creadas.push(r.rows[0].id);
        }
        const filas = await db.query(`SELECT ${COLUMNAS} ${DESDE} WHERE ct.id = ANY($1::bigint[]) ORDER BY ct.id`, [creadas]);
        await db.query('COMMIT');
        res.status(201).json(filas.rows.map((r) => aCortesia(r, hoy)));
      } catch (e) { await db.query('ROLLBACK'); throw e; }
      finally { db.release(); }
    } catch (e) { responder(res, e, 'No se pudieron emitir las cortesías.'); }
  });

  app.patch('/api/cortesias/:id/cancelar', soloAdmin, async (req, res) => {
    if (!/^\d{1,12}$/.test(req.params.id)) return res.status(404).json({ error: 'Cortesía no encontrada.' });
    try {
      const r = await pool.query(`UPDATE webcobro.cortesias SET estado = 'cancelada' WHERE id = $1 AND estado = 'disponible' RETURNING id`, [req.params.id]);
      if (!r.rows[0]) {
        const actual = (await pool.query('SELECT estado FROM webcobro.cortesias WHERE id = $1', [req.params.id])).rows[0];
        throw actual ? fallo(actual.estado === 'usada' ? 'Esta cortesía ya se usó: no se puede cancelar.' : 'Esta cortesía ya estaba cancelada.') : fallo('Cortesía no encontrada.', 404);
      }
      res.json(aCortesia((await pool.query(`SELECT ${COLUMNAS} ${DESDE} WHERE ct.id = $1`, [req.params.id])).rows[0]));
    } catch (e) { responder(res, e, 'No se pudo cancelar la cortesía.'); }
  });
}

module.exports = { registrarRutas, normalizarCodigo, motivoNoUsable, aCortesia };
