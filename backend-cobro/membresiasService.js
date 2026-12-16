// No abre conexiones: todas las escrituras usan la transacción del llamador.
const crypto = require('node:crypto');
const { imprimirTicket } = require('./ticketService');
const { validarMixto } = require('./pagoMixto');
const apartados = require('./apartadosMembresia');

function fallo(message, status = 409) { return Object.assign(new Error(message), { status }); }
function fechaLocal(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function finVigencia(inicio, opcion) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio)) throw fallo('Fecha de inicio inválida.', 400);
  const [y, m, d] = inicio.split('-').map(Number);
  const fecha = new Date(Date.UTC(y, m - 1, d));
  if (fecha.toISOString().slice(0, 10) !== inicio) throw fallo('Fecha de inicio inválida.', 400);
  const meses = opcion.unidadDuracion === 'meses';
  const duracion = Number(opcion.duracion ?? opcion.vigenciaDias);
  if (!Number.isSafeInteger(duracion) || duracion < 1 || duracion > 36500) throw fallo('La opción no tiene una vigencia válida.');
  if (meses) {
    fecha.setUTCDate(1);
    fecha.setUTCMonth(fecha.getUTCMonth() + duracion);
    const ultimo = new Date(Date.UTC(fecha.getUTCFullYear(), fecha.getUTCMonth() + 1, 0)).getUTCDate();
    fecha.setUTCDate(Math.min(d, ultimo));
  } else fecha.setUTCDate(fecha.getUTCDate() + duracion);
  // Intervalo inclusivo: una compra de un día vence el día de inicio.
  fecha.setUTCDate(fecha.getUTCDate() - 1);
  return fecha.toISOString().slice(0, 10);
}
function condicionesDe(membresia, opcionId) {
  const opcion = membresia?.opciones?.find(o => o.id === opcionId);
  if (membresia?.estatus !== 'activo' || !opcion) throw fallo('La membresía u opción ya no está disponible.');
  if (!Array.isArray(membresia.clasesIds) || !membresia.clasesIds.length) throw fallo('Vincula esta membresía con clases del catálogo antes de venderla.');
  if (opcion.costo === null || !Number.isFinite(Number(opcion.costo)) || Number(opcion.costo) < 0 || Number(opcion.costo) > 99999999.99) throw fallo('Define un precio válido de hasta $99,999,999.99 antes de venderla.');
  if (opcion.entradas !== null && (!Number.isSafeInteger(opcion.entradas) || opcion.entradas < 1)) throw fallo('Cantidad de entradas inválida.');
  if (opcion.distribucion === 'por_clase' && membresia.clasesIds.some(id => !Number.isSafeInteger(opcion.entradasPorClase?.[id]) || opcion.entradasPorClase[id] < 1)) throw fallo('Faltan las entradas por clase.');
  return { nombre: membresia.nombre, clasesIds: membresia.clasesIds, opcion: { ...opcion }, complementos: membresia.complementos, kit: membresia.kit };
}

// El historial de reservas es el libro de movimientos: cancelada devuelve saldo;
// asistida/inasistencia consume; pendiente/pagada aparta. No hay contador duplicado.
const USOS = `SELECT clase_id, estado, estado_cupo FROM webcobro.reservas
  WHERE membresia_compra_id = $1 AND estado <> 'cancelado'`;
async function saldo(db, compra, claseId) {
  const usos = (await db.query(USOS, [compra.id])).rows;
  const opcion = compra.condiciones.opcion;
  const relevantes = opcion.distribucion === 'por_clase' ? usos.filter(u => u.clase_id === claseId) : usos;
  const limite = opcion.distribucion === 'por_clase' ? opcion.entradasPorClase[claseId] : opcion.entradas;
  const consumidas = relevantes.filter(u => ['asistido', 'no_asistio'].includes(u.estado)).length;
  const apartadas = relevantes.length - consumidas;
  return { total: limite, consumidas, apartadas, disponibles: limite === null ? null : Math.max(0, limite - relevantes.length) };
}
async function buscarCobertura(db, clienteId, claseId, fecha) {
  // Bloqueo estable por compra impide gastar la última entrada dos veces.
  const compras = (await db.query(`SELECT *, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio,
      to_char(fecha_fin, 'YYYY-MM-DD') AS fin FROM webcobro.membresias_compras
      WHERE cliente_id = $1 AND fecha_inicio <= $2::date AND fecha_fin >= $2::date
      ORDER BY fecha_fin, id FOR UPDATE`, [clienteId, fecha])).rows;
  for (const compra of compras) {
    if (!compra.condiciones.clasesIds.includes(claseId)) continue;
    const balance = await saldo(db, compra, claseId);
    if (balance.disponibles === null || balance.disponibles > 0) return compra;
  }
  return null;
}
/*
 * Invitados: una membresía puede incluir N invitaciones por mes de calendario (complementos.invitaciones,
 * guardado en las condiciones de la compra). No se acumulan: cada mes empieza de nuevo. Una invitación
 * cancelada se devuelve; una inasistencia del invitado sí cuenta. Se pueden usar el mismo día para dos
 * personas o para la misma persona en dos sesiones.
 */
const invitacionesPorMes = (compra) => {
  const n = Number(compra?.condiciones?.complementos?.invitaciones ?? 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
};
async function invitacionesUsadas(db, compraId, fecha) {
  return (await db.query(`SELECT COUNT(*)::int AS n FROM webcobro.reservas
    WHERE invitacion_compra_id = $1 AND estado <> 'cancelado' AND left(fecha, 7) = left($2, 7)`, [compraId, fecha])).rows[0].n;
}
// Compra vigente del anfitrión en esa fecha, que incluye la clase y aún tiene invitaciones ese mes.
// Bloquea las compras (misma regla que buscarCobertura) para no gastar la última invitación dos veces.
async function buscarInvitacion(db, anfitrionId, claseId, fecha) {
  const compras = (await db.query(`SELECT *, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio,
      to_char(fecha_fin, 'YYYY-MM-DD') AS fin FROM webcobro.membresias_compras
      WHERE cliente_id = $1 AND fecha_inicio <= $2::date AND fecha_fin >= $2::date
      ORDER BY fecha_fin, id FOR UPDATE`, [anfitrionId, fecha])).rows;
  for (const compra of compras) {
    const total = invitacionesPorMes(compra);
    if (!total || !compra.condiciones.clasesIds.includes(claseId)) continue;
    const usadas = await invitacionesUsadas(db, compra.id, fecha);
    if (usadas < total) return { compra, total, usadas, disponibles: total - usadas };
  }
  return null;
}
// Lo que ve el socio: cuántas invitaciones le quedan en el mes de `fecha` por cada membresía vigente.
async function resumenInvitaciones(db, clienteId, fecha) {
  const compras = (await db.query(`SELECT id, condiciones, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio,
      to_char(fecha_fin, 'YYYY-MM-DD') AS fin FROM webcobro.membresias_compras
      WHERE cliente_id = $1 AND fecha_fin >= $2::date ORDER BY fecha_fin, id`, [clienteId, fecha])).rows;
  const resultado = [];
  for (const c of compras) {
    const total = invitacionesPorMes(c);
    if (!total) continue;
    const usadas = await invitacionesUsadas(db, c.id, fecha);
    resultado.push({ idCompra: String(c.id), nombre: c.condiciones.nombre, mes: fecha.slice(0, 7), fechaInicio: c.inicio, fechaFin: c.fin,
      clasesIds: c.condiciones.clasesIds, total, usadas, disponibles: Math.max(0, total - usadas) });
  }
  return resultado;
}
async function validarReagenda(db, reserva, fecha, claseId) {
  if (reserva.invitacionCompraId) {
    // Invitado: el nuevo horario debe caer en la vigencia de la membresía del anfitrión y, si cambia
    // de mes, todavía debe quedar una invitación en ese mes.
    const compra = (await db.query(`SELECT id, condiciones, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio,
      to_char(fecha_fin, 'YYYY-MM-DD') AS fin FROM webcobro.membresias_compras WHERE id = $1 FOR UPDATE`, [reserva.invitacionCompraId])).rows[0];
    if (!compra || fecha < compra.inicio || fecha > compra.fin || !compra.condiciones.clasesIds.includes(claseId)) {
      throw fallo('El nuevo horario no está cubierto por la membresía de quien invitó.');
    }
    if (fecha.slice(0, 7) !== String(reserva.fecha).slice(0, 7) && await invitacionesUsadas(db, compra.id, fecha) >= invitacionesPorMes(compra)) {
      throw fallo('Quien invitó ya no tiene invitaciones disponibles en el mes del nuevo horario.');
    }
    return;
  }
  if (!reserva.membresiaCompraId) return;
  const compra = (await db.query(`SELECT condiciones, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio,
    to_char(fecha_fin, 'YYYY-MM-DD') AS fin FROM webcobro.membresias_compras WHERE id = $1`, [reserva.membresiaCompraId])).rows[0];
  if (!compra || fecha < compra.inicio || fecha > compra.fin || !compra.condiciones.clasesIds.includes(claseId)) {
    throw fallo('El nuevo horario no está cubierto por la vigencia y clases de la membresía comprada.');
  }
}
function ticketCompra(compra, pago, cliente) {
  return { contexto: 'membresia', folio: pago.folio, fecha: new Date(pago.creado_en).toISOString(), cliente,
    usuario: pago.usuario, metodoPago: pago.metodo_pago, pagos: pago.pagos ?? undefined, total: Number(pago.monto),
    efectivoRecibido: pago.efectivo_recibido == null ? null : Number(pago.efectivo_recibido),
    cambio: pago.cambio == null ? null : Number(pago.cambio), referencia: pago.referencia,
    membresia: compra.condiciones.nombre, fechaInicio: compra.inicio, fechaFin: compra.fin,
    items: [{ descripcion: `Membresía ${compra.condiciones.nombre}`, cantidad: 1, precioUnitario: Number(pago.monto), importe: Number(pago.monto) }] };
}
// Forma de pago de una compra: efectivo, tarjeta, transferencia o mixto (efectivo + otro método).
function datosPago(b, monto) {
  if (!['efectivo', 'tarjeta', 'transferencia', 'mixto'].includes(b.metodoPago)) throw fallo('Método de pago inválido.', 400);
  if (b.metodoPago === 'mixto') {
    const m = validarMixto(b, monto);
    return { metodo: 'mixto', efectivoRecibido: m.efectivoRecibido, cambio: m.cambio, referencia: m.referencia ? m.referencia.slice(0, 200) : null, pagos: m.pagos };
  }
  if (b.metodoPago === 'efectivo') {
    const r = b.efectivoRecibido;
    if (typeof r !== 'number' || !Number.isFinite(r) || r < monto) throw fallo('El efectivo recibido no cubre el total.', 400);
    return { metodo: 'efectivo', efectivoRecibido: r, cambio: Math.round((r - monto) * 100) / 100, referencia: null, pagos: null };
  }
  return { metodo: b.metodoPago, efectivoRecibido: null, cambio: null,
    referencia: String(b.referencia || '').trim().slice(0, 200) || null, pagos: null };
}

// Registra el pago y la compra dentro de la transacción del llamador.
async function registrarCompra(db, { cliente, solicitudId, membresiaId, opcionId, condiciones, inicio, cobro, usuario }) {
  if (inicio < fechaLocal()) throw fallo('La compra no puede comenzar en el pasado.', 400);
  const fin = finVigencia(inicio, condiciones.opcion);
  const monto = Number(condiciones.opcion.costo);
  const p = datosPago(cobro, monto);
  const pago = (await db.query(`INSERT INTO webcobro.pagos
    (cliente_id, cliente_nombre, monto, metodo_pago, efectivo_recibido, cambio, referencia, folio, usuario${p.pagos ? ', pagos' : ''})
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9${p.pagos ? ', $10::jsonb' : ''}) RETURNING *`, [cliente.id, cliente.nombre, monto, p.metodo,
    p.efectivoRecibido, p.cambio, p.referencia, `MEM-${crypto.randomBytes(8).toString('hex').toUpperCase()}`, usuario,
    ...(p.pagos ? [JSON.stringify(p.pagos)] : [])])).rows[0];
  const compra = (await db.query(`INSERT INTO webcobro.membresias_compras
    (solicitud_id, cliente_id, catalogo_id, opcion_id, condiciones, fecha_inicio, fecha_fin, pago_id)
    VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8) RETURNING *,
    to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio, to_char(fecha_fin, 'YYYY-MM-DD') AS fin`,
  [solicitudId, cliente.id, membresiaId, opcionId, JSON.stringify(condiciones), inicio, fin, pago.id])).rows[0];
  await require('./expedienteCliente').registrarEvento(db, {
    clienteId: cliente.id, tipo: 'membresia_comprada', referencia: pago.folio, monto, origen: 'recepcion', usuario,
    descripcion: `Compró la membresía ${condiciones.nombre ?? ''} (${p.metodo}), vigente del ${compra.inicio} al ${compra.fin}`,
    datos: { compraId: compra.id, pagoId: pago.id, membresiaId, opcionId, metodo: p.metodo, partes: p.pagos },
  });
  return { compra, pago };
}

function registrarRutas(app, pool, adminApi) {
  async function personal(req, res, next) {
    try {
      if (!req.headers.authorization?.startsWith('Bearer ')) return res.status(401).json({ error: 'Inicia sesión para operar membresías.' });
      let user;
      if (app.locals.validarPersonal) {
        // Con el gateway la sesión se valida dentro del mismo proceso (sin llamada HTTP a Administración).
        user = await app.locals.validarPersonal(req.headers.authorization);
        if (!user) return res.status(401).json({ error: 'Tu sesión venció. Vuelve a iniciar sesión.' });
      } else {
        const r = await fetch(`${adminApi}/auth/me`, { headers: { Authorization: req.headers.authorization }, signal: AbortSignal.timeout(8000) });
        if (!r.ok) return res.status(r.status === 401 ? 401 : 503).json({ error: 'No se pudo validar tu sesión.' });
        ({ user } = await r.json());
      }
      if (!user || !['administrador', 'recepcion'].includes(user.rol) || user.estatus !== 'activo') return res.status(403).json({ error: 'No tienes permiso para vender membresías.' });
      req.personalMembresias = user;
      next();
    } catch { res.status(503).json({ error: 'Administración no está disponible para validar la sesión.' }); }
  }
  const nombrePersonal = (req) => `${req.personalMembresias.nombre} ${req.personalMembresias.apellidos || ''}`.trim();
  const transaccion = async (fn) => {
    const db = await pool.connect();
    try { await db.query('BEGIN'); const r = await fn(db); await db.query('COMMIT'); return r; }
    catch (e) { await db.query('ROLLBACK'); throw e; }
    finally { db.release(); }
  };
  const responderError = (res, e, texto) => {
    if (!e.status) console.error(texto, e);
    res.status(e.status || 500).json({ error: e.status ? e.message : texto });
  };

  // ---------- Membresías apartadas (AP-XXXXX) ----------
  // Listado: ?estado=apartada|cobrada|cancelada (por defecto todas), ?codigo=AP-12345
  app.get('/api/membresias/apartadas', personal, async (req, res) => {
    const filtros = [], valores = [];
    if (['apartada', 'cobrada', 'cancelada'].includes(req.query.estado)) { valores.push(req.query.estado); filtros.push(`a.estado = $${valores.length}`); }
    if (req.query.codigo !== undefined) {
      const codigo = apartados.normalizarCodigoApartado(req.query.codigo);
      if (!codigo) return res.json([]);
      valores.push(codigo); filtros.push(`a.codigo = $${valores.length}`);
    }
    try {
      const filas = (await pool.query(`SELECT ${apartados.COLUMNAS} FROM webcobro.membresias_apartadas a
        JOIN webcobro.clientes cl ON cl.id = a.cliente_id ${filtros.length ? `WHERE ${filtros.join(' AND ')}` : ''}
        ORDER BY a.id DESC LIMIT 500`, valores)).rows;
      res.json(filas.map(apartados.aApartado));
    } catch (e) { responderError(res, e, 'No se pudieron consultar las membresías apartadas.'); }
  });

  // Apartar desde recepción: { clienteId, membresiaId, opcionId, solicitudId }
  app.post('/api/membresias/apartadas', personal, async (req, res) => {
    const b = req.body || {};
    if (!Number.isSafeInteger(b.clienteId) || !/^[a-f\d]{24}$/.test(b.membresiaId || '') || typeof b.opcionId !== 'string') {
      return res.status(400).json({ error: 'Selecciona cliente, membresía y opción válidos.' });
    }
    try {
      const respuesta = await fetch(`${adminApi}/membresias/${b.membresiaId}`, { headers: { Authorization: req.headers.authorization }, signal: AbortSignal.timeout(8000) });
      if (!respuesta.ok) throw fallo('No se pudo validar la membresía del catálogo.', 503);
      const condiciones = condicionesDe(await respuesta.json(), b.opcionId);
      const r = await transaccion(db => apartados.crearApartado(db, { clienteId: b.clienteId, membresiaId: b.membresiaId,
        opcionId: b.opcionId, solicitudId: b.solicitudId, condiciones, origen: 'recepcion' }));
      res.status(r.repetido ? 200 : 201).json(r.apartado);
    } catch (e) { responderError(res, e, 'No se pudo apartar la membresía.'); }
  });

  // Cobrar un apartado: { metodoPago, efectivoRecibido, referencia, payments (mixto), fechaInicio }
  app.post('/api/membresias/apartadas/:id/cobrar', personal, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Apartado inválido.' });
    const b = req.body || {};
    try {
      const r = await transaccion(async db => {
        const a = await apartados.obtener(db, req.params.id, true);
        if (!a) throw fallo('Apartado no encontrado.', 404);
        if (a.estado === 'cancelada') throw fallo('Este apartado fue cancelado: ya no se puede cobrar.');
        const cliente = (await db.query('SELECT id, nombre, activo FROM webcobro.clientes WHERE id = $1 FOR SHARE', [a.cliente_id])).rows[0];
        if (a.estado === 'cobrada') {
          // Reintento: devuelve el mismo comprobante sin cobrar dos veces.
          const compra = (await db.query(`SELECT *, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio, to_char(fecha_fin, 'YYYY-MM-DD') AS fin
            FROM webcobro.membresias_compras WHERE id = $1`, [a.compra_id])).rows[0];
          const pago = (await db.query('SELECT * FROM webcobro.pagos WHERE id = $1', [compra.pago_id])).rows[0];
          return { compra, pago, cliente, nuevo: false };
        }
        if (!cliente?.activo) throw fallo('El cliente está inactivo: reactívalo antes de cobrar.');
        await apartados.validarUnaMembresia(db, a.cliente_id, { excluirApartadoId: a.id });
        const { compra, pago } = await registrarCompra(db, { cliente, solicitudId: a.solicitud_id, membresiaId: a.catalogo_id, opcionId: a.opcion_id,
          condiciones: a.condiciones, inicio: b.fechaInicio || fechaLocal(), cobro: b, usuario: nombrePersonal(req) });
        await db.query(`UPDATE webcobro.membresias_apartadas SET estado = 'cobrada', compra_id = $2, actualizado_en = NOW() WHERE id = $1`, [a.id, compra.id]);
        return { compra, pago, cliente, nuevo: true };
      });
      const ticket = ticketCompra(r.compra, r.pago, r.pago.cliente_nombre || r.cliente.nombre);
      if (r.nuevo) void imprimirTicket(ticket).catch(e => console.error('Impresión de membresía:', e.message));
      res.status(r.nuevo ? 201 : 200).json({ compraId: r.compra.id, ticket });
    } catch (e) { responderError(res, e, 'No se pudo cobrar la membresía apartada.'); }
  });

  app.patch('/api/membresias/apartadas/:id/cancelar', personal, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Apartado inválido.' });
    try {
      const a = await transaccion(db => apartados.cancelarApartado(db, req.params.id));
      res.json(a);
    } catch (e) { responderError(res, e, 'No se pudo cancelar el apartado.'); }
  });
  app.get('/api/membresias/catalogo', personal, async (req, res) => {
    try {
      const respuesta = await fetch(`${adminApi}/membresias?estatus=activo`, { headers: { Authorization: req.headers.authorization }, signal: AbortSignal.timeout(8000) });
      if (!respuesta.ok) throw fallo('No se pudo consultar el catálogo.', 503);
      const catalogo = await respuesta.json();
      res.json(catalogo.filter(m => m.clasesIds?.length));
    } catch (e) { res.status(e.status || 503).json({ error: e.message }); }
  });
  app.get('/api/clientes/:id/membresias', personal, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Cliente inválido.' });
    try {
      const compras = (await pool.query(`SELECT c.*, to_char(c.fecha_inicio, 'YYYY-MM-DD') AS inicio,
        to_char(c.fecha_fin, 'YYYY-MM-DD') AS fin, p.folio FROM webcobro.membresias_compras c
        JOIN webcobro.pagos p ON p.id = c.pago_id WHERE c.cliente_id = $1 ORDER BY c.id DESC`, [id])).rows;
      res.json(await Promise.all(compras.map(async c => ({ id: c.id, nombre: c.condiciones.nombre,
        clasesIds: c.condiciones.clasesIds,
        fechaInicio: c.inicio, fechaFin: c.fin, folio: c.folio,
        vigente: c.inicio <= fechaLocal() && c.fin >= fechaLocal(),
        saldos: await Promise.all((c.condiciones.opcion.distribucion === 'por_clase' ? c.condiciones.clasesIds : [null])
          .map(async claseId => ({ claseId, ...await saldo(pool, c, claseId) }))) }))));
    } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo consultar el saldo.' }); }
  });
  // Listado de membresías vendidas (todas las del club, de la más reciente a la más antigua).
  app.get('/api/membresias/compras', personal, async (_req, res) => {
    try {
      const filas = (await pool.query(`SELECT c.id, c.cliente_id, c.catalogo_id, c.condiciones, c.creado_en,
          to_char(c.fecha_inicio, 'YYYY-MM-DD') AS inicio, to_char(c.fecha_fin, 'YYYY-MM-DD') AS fin,
          cl.nombre AS cliente, p.folio, p.monto::float8 AS monto, p.metodo_pago
        FROM webcobro.membresias_compras c
        JOIN webcobro.clientes cl ON cl.id = c.cliente_id
        LEFT JOIN webcobro.pagos p ON p.id = c.pago_id
        ORDER BY c.id DESC`)).rows;
      const hoy = fechaLocal();
      res.json(filas.map(c => ({
        idCompra: String(c.id), folio: c.folio ?? '', idCliente: String(c.cliente_id), nombreCliente: c.cliente,
        idMembresia: c.catalogo_id, fechaInicio: c.inicio, fechaFin: c.fin, precio: Number(c.monto ?? 0), metodoPago: c.metodo_pago ?? '',
        vigencia: c.inicio > hoy ? 'por_iniciar' : c.fin < hoy ? 'vencida' : 'vigente',
        condiciones: { nombre: c.condiciones?.nombre ?? 'Membresía', opcion: c.condiciones?.opcion ?? {} },
        fechaCreacion: new Date(c.creado_en).toISOString(),
      })));
    } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudieron consultar las membresías vendidas.' }); }
  });
  app.get('/api/membresias/compras/:id/ticket', personal, async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Compra inválida.' });
    try {
      const c = (await pool.query(`SELECT c.*, to_char(c.fecha_inicio, 'YYYY-MM-DD') AS inicio,
        to_char(c.fecha_fin, 'YYYY-MM-DD') AS fin, cl.nombre AS cliente FROM webcobro.membresias_compras c
        JOIN webcobro.clientes cl ON cl.id = c.cliente_id WHERE c.id = $1`, [req.params.id])).rows[0];
      if (!c) return res.status(404).json({ error: 'Compra no encontrada.' });
      const p = (await pool.query('SELECT * FROM webcobro.pagos WHERE id = $1', [c.pago_id])).rows[0];
      res.json(ticketCompra(c, p, p.cliente_nombre || c.cliente));
    } catch { res.status(500).json({ error: 'No se pudo recuperar el ticket.' }); }
  });
  app.post('/api/membresias/compras', personal, async (req, res) => {
    const b = req.body || {};
    if (!Number.isSafeInteger(b.clienteId) || b.clienteId < 1 || !/^[a-f\d]{24}$/.test(b.membresiaId || '')
      || typeof b.opcionId !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(b.solicitudId || '')) return res.status(400).json({ error: 'Selecciona cliente, membresía y opción válidos.' });
    if (!['efectivo', 'tarjeta', 'transferencia', 'mixto'].includes(b.metodoPago)) return res.status(400).json({ error: 'Método de pago inválido.' });
    let db;
    try {
      db = await pool.connect();
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`webcobro-compra-${b.solicitudId}`]);
      const anterior = (await db.query(`SELECT *, to_char(fecha_inicio, 'YYYY-MM-DD') AS inicio,
        to_char(fecha_fin, 'YYYY-MM-DD') AS fin FROM webcobro.membresias_compras WHERE solicitud_id = $1`, [b.solicitudId])).rows[0];
      const cliente = (await db.query('SELECT id, nombre, activo FROM webcobro.clientes WHERE id = $1 FOR SHARE', [b.clienteId])).rows[0];
      if (!cliente || !cliente.activo) throw fallo('El cliente no existe o está inactivo.');
      if (anterior) {
        if (anterior.cliente_id !== b.clienteId || anterior.catalogo_id !== b.membresiaId || anterior.opcion_id !== b.opcionId) throw fallo('Esta solicitud ya fue utilizada para otra compra.');
        const pago = (await db.query('SELECT * FROM webcobro.pagos WHERE id = $1', [anterior.pago_id])).rows[0];
        await db.query('COMMIT');
        return res.json({ compraId: anterior.id, ticket: ticketCompra(anterior, pago, pago.cliente_nombre || cliente.nombre) });
      }
      await apartados.validarUnaMembresia(db, cliente.id);
      const respuesta = await fetch(`${adminApi}/membresias/${b.membresiaId}`, { headers: { Authorization: req.headers.authorization }, signal: AbortSignal.timeout(8000) });
      if (!respuesta.ok) throw fallo('No se pudo validar la membresía del catálogo.', 503);
      const condiciones = condicionesDe(await respuesta.json(), b.opcionId);
      const { compra, pago } = await registrarCompra(db, { cliente, solicitudId: b.solicitudId, membresiaId: b.membresiaId, opcionId: b.opcionId,
        condiciones, inicio: b.fechaInicio || fechaLocal(), cobro: b, usuario: nombrePersonal(req) });
      await db.query('COMMIT');
      const ticket = ticketCompra(compra, pago, cliente.nombre);
      void imprimirTicket(ticket).catch(e => console.error('Impresión de membresía:', e.message));
      res.status(201).json({ compraId: compra.id, ticket });
    } catch (e) {
      if (db) await db.query('ROLLBACK');
      console.error('Venta de membresía:', e);
      res.status(e.status || 500).json({ error: e.status ? e.message : 'No se pudo registrar la compra. Puedes reintentar sin duplicarla.' });
    } finally { db?.release(); }
  });
}
module.exports = { registrarRutas, buscarCobertura, buscarInvitacion, resumenInvitaciones, invitacionesPorMes, validarReagenda, saldo, finVigencia, condicionesDe, ticketCompra, datosPago };