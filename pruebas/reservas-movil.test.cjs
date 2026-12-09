// Rutas de reservaciones de la app (/movil/api): usan las funciones de Cobro (las de recepción),
// toman al cliente de la sesión y responden con la forma que usaba el backend móvil anterior.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const reqAdmin = createRequire(path.join(root, 'backend-administrativa/package.json'));
const express = reqAdmin('express');

function cargar(file, mocks) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText,
  { module, exports: module.exports, console, Buffer, Date, process: { env: {} },
    require(name) { if (name in mocks) return mocks[name]; throw Error('Importación sin simular: ' + name); } });
  return module.exports;
}

// Los objetos creados dentro de vm son de otro contexto: se comparan como JSON.
const plano = (v) => JSON.parse(JSON.stringify(v));
const dos = (n) => String(n).padStart(2, '0');
const fecha = (dias) => { const d = new Date(); d.setDate(d.getDate() + dias); return `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`; };
const H1 = 'aaaaaaaaaaaaaaaaaaaaaaaa', H2 = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const horarios = [
  { _id: H1, idClase: 'c1', nombreClase: 'Yoga', nombreEntrenador: 'Laura Pérez', fecha: fecha(1), horaInicio: '08:00', horaFin: '09:00', salon: 'A', capacidadTotal: 10, estatus: 'activo' },
  { _id: H2, idClase: 'c1', nombreClase: 'Yoga', nombreEntrenador: 'Laura Pérez', fecha: fecha(2), horaInicio: '08:00', horaFin: '09:00', salon: 'A', capacidadTotal: 10, estatus: 'activo' },
];
const reservaCobro = (extra = {}) => ({ id: 41, class: 'Yoga', time: '08:00', horaFin: '09:00', fecha: fecha(1), horarioId: H1, status: 'pendiente',
  paymentStatus: 'pendiente', capacityStatus: 'confirmada', price: 150, codigo: 'NU-12345', reagendada: false, creadoEn: new Date().toISOString(),
  puedeCancelar: true, puedeReagendar: true, motivoNoCancelar: null, motivoNoReagendar: null, ...extra });

function modelo(filas) {
  return {
    find() { const q = {}; for (const m of ['select', 'sort', 'skip', 'limit', 'collation']) q[m] = () => q; q.lean = async () => filas; return q; },
    findById(id) { const q = {}; q.select = () => q; q.lean = async () => filas.find((f) => f._id === id) ?? null; return q; },
  };
}

async function conServidor(fn, { conGateway = true } = {}) {
  const llamadas = [];
  const cobro = {
    async listar(id) { llamadas.push(['listar', id]); return [reservaCobro(), reservaCobro({ id: 40, fecha: fecha(-3), status: 'asistido' })]; },
    async obtener(id, r) { llamadas.push(['obtener', id, r]); return r === 41 ? reservaCobro() : null; },
    async crear(cliente, horario, extra) { llamadas.push(['crear', cliente, horario, extra]);
      return cliente.id === 9 ? { status: 403, body: { error: 'No asististe a una clase reservada.' } }
        : { status: 201, body: { mensaje: 'Reservación confirmada. Código: NU-12345.', reservacion: reservaCobro() } }; },
    async cancelar(id, r) { llamadas.push(['cancelar', id, r]); return { status: 200, body: { mensaje: 'Reservación cancelada.', reservacion: reservaCobro({ status: 'cancelado' }) } }; },
    async reagendar(id, r, h) { llamadas.push(['reagendar', id, r, h]); return { status: 200, body: { mensaje: 'Reagendada.', reservacion: reservaCobro({ horarioId: H2, fecha: fecha(2), reagendada: true }) } }; },
    async confirmar(id, r) { llamadas.push(['confirmar', id, r]);
      return r === 41 ? { status: 200, body: { mensaje: 'Asistencia confirmada.', reservacion: reservaCobro({ confirmadaClienteEn: new Date().toISOString(), asistenciaConfirmadaCliente: true }) } }
        : { status: 409, body: { error: 'La confirmación cierra 10 minutos antes de la clase.' } }; },
    async invitaciones(id, f) { llamadas.push(['invitaciones', id, f]); return id === 8 ? [] : [{ idCompra: '5', nombre: 'Club', mes: f.slice(0, 7), clasesIds: ['c1'], total: 2, usadas: 1, disponibles: 1 }]; },
    async invitar(anfitrion, invitado, horario) { llamadas.push(['invitar', anfitrion, invitado, horario]);
      return { status: 201, body: { mensaje: 'Reservación confirmada. Invitación de Ana López: le quedan 0 este mes.', reservacion: reservaCobro({ id: 42, invitadoPor: 7, invitadoPorNombre: 'Ana López', invitacionCompraId: 5, price: 0, paymentStatus: 'pagado' }) } }; },
  };
  const consultas = [];
  const pool = {
    async query(sql, args) {
      consultas.push({ sql, args });
      if (/INSERT INTO webcobro.clientes/.test(sql)) return { rows: [{ id: 55, nombre: args[0] }] };
      return { rows: [] };
    },
    async connect() { return { query: async (sql) => { consultas.push({ sql }); return { rows: [] }; }, release() {} }; },
  };
  const apartadosCancelados = [];
  const asyncHandler = (h) => (req, res, next) => Promise.resolve(h(req, res, next)).catch(next);
  const rutas = cargar('backend-administrativa/src/routes/reservas-movil.routes.ts', {
    express,
    '../models/Clases/clases': { Clase: modelo([{ _id: 'c1', precio: 150 }]) },
    '../models/Horarios/horarios': { Horario: modelo(horarios) },
    '../models/Usuarios/usuarios': { Usuario: modelo([{ _id: 'e1' }]) },
    '../models/Salud/catalogo': { BASE: { enfermedades: [], lesiones: [] }, Enfermedad: modelo([{ _id: 'x', nombre: 'Asma' }]), Lesion: modelo([]), prepararCatalogo: async () => {} },
    '../lib/asynchandler': { asyncHandler },
    '../lib/cliente-compartido': { normalizarCliente: (b) => ({ nombre: b.nombre, correo: String(b.correo).toLowerCase(), telefono: b.telefono ?? '', enfermedades: [], lesiones: [] }) },
    '../lib/membresias-compartidas': {
      buscarCobertura: async () => null, saldo: async () => ({ total: null, disponibles: null }),
      apartados: { cancelarApartado: async (_db, id, clienteId) => { apartadosCancelados.push([id, clienteId]); return { idApartado: id, estado: 'cancelada' }; } },
    },
  });
  const app = express();
  app.use(express.json());
  if (conGateway) app.locals.reservasCobro = cobro;
  app.use(rutas.crearSaludMovil());
  app.use((req, res, next) => { res.locals.cliente = { id: Number(req.headers['x-cliente'] ?? 7), nombre: 'Ana López', correo: 'ana@example.com' }; next(); });
  app.use(rutas.crearReservasMovil(pool));
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const pedir = async (metodo, url, body, cliente) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: metodo,
      headers: { 'Content-Type': 'application/json', ...(cliente ? { 'x-cliente': String(cliente) } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return [r.status, await r.json().catch(() => null)];
  };
  try { await fn({ pedir, llamadas, consultas, apartadosCancelados }); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('reservar: el cliente sale de la sesión y el horario de administrativa; responde con la forma de la app', () => conServidor(async ({ pedir, llamadas }) => {
  const [st, d] = await pedir('POST', '/reservaciones', { idHorario: H1, clienteId: 999, precio: 0 });
  assert.equal(st, 201);
  const [, cliente, horario] = llamadas.find((l) => l[0] === 'crear');
  assert.deepEqual(plano(cliente), { id: 7, nombre: 'Ana López' }, 'no acepta clienteId del cuerpo');
  assert.deepEqual(plano(horario), { idHorario: H1, nombreClase: 'Yoga', horaInicio: '08:00', fecha: fecha(1) });
  assert.equal(d.idReservacion, '41'); assert.equal(d.codigo, 'NU-12345'); assert.equal(d.estado, 'proxima');
  assert.equal(d.entrenador, 'Laura Pérez'); assert.equal(d.entrenadorIniciales, 'LP');
  assert.deepEqual(d.pago, { tipo: 'recepcion', monto: 150, estado: 'pendiente' }, 'sin membresía se paga en recepción');
  assert.equal(d.puedeCancelar, true);
}));

test('reservar: errores de Cobro (bloqueo, cupo, límite) llegan tal cual; horario inválido o inexistente se rechaza', () => conServidor(async ({ pedir }) => {
  const [st, d] = await pedir('POST', '/reservaciones', { idHorario: H1 }, 9);
  assert.equal(st, 403); assert.match(d.error, /No asististe/);
  assert.equal((await pedir('POST', '/reservaciones', { idHorario: 'x' }))[0], 400);
  assert.equal((await pedir('POST', '/reservaciones', { idHorario: 'cccccccccccccccccccccccc' }))[0], 404);
}));

test('cancelar y reagendar usan al cliente de la sesión', () => conServidor(async ({ pedir, llamadas }) => {
  let [st, d] = await pedir('POST', '/reservaciones/41/cancelar');
  assert.equal(st, 200); assert.equal(d.estado, 'cancelada');
  assert.deepEqual(plano(llamadas.at(-1)), ['cancelar', 7, 41]);
  [st, d] = await pedir('POST', '/reservaciones/41/reagendar', { idHorario: H2 });
  assert.equal(st, 200); assert.equal(d.reagendada, true); assert.equal(d.idHorario, H2);
  assert.deepEqual(plano(llamadas.at(-1)), ['reagendar', 7, 41, { idHorario: H2, nombreClase: 'Yoga', horaInicio: '08:00', fecha: fecha(2) }]);
  assert.equal((await pedir('POST', '/reservaciones/abc/cancelar'))[0], 404);
}));

test('detalle, mis reservas por pestaña y opciones para reagendar', () => conServidor(async ({ pedir }) => {
  let [st, d] = await pedir('GET', '/reservaciones/41');
  assert.equal(st, 200); assert.equal(d.idReservacion, '41');
  assert.equal((await pedir('GET', '/reservaciones/99'))[0], 404, 'otra persona: no se encuentra');
  [st, d] = await pedir('GET', '/reservaciones?tipo=todas');
  assert.equal(st, 200); assert.deepEqual(d.conteo, { proximas: 1, historial: 1 });
  assert.equal(d.historial[0].estado, 'asistio');
  [st, d] = await pedir('GET', '/reservaciones/41/opciones-reagendar');
  assert.equal(st, 200); assert.deepEqual(d.opciones.map((o) => o.idHorario), [H2], 'excluye el horario actual');
}));

test('horarios: días con clases y hoja de confirmación con políticas', () => conServidor(async ({ pedir }) => {
  let [st, d] = await pedir('GET', '/horarios/dias?cantidad=3');
  assert.equal(st, 200); assert.equal(d.dias.length, 3); assert.equal(d.dias[0].esHoy, true);
  assert.deepEqual(d.dias.map((x) => x.clases), [0, 1, 1]);
  [st, d] = await pedir('GET', `/horarios/${H1}`);
  assert.equal(st, 200); assert.equal(d.disponibles, 10); assert.equal(d.reservable, true);
  assert.equal(d.pago.tipo, 'recepcion'); assert.equal(d.pago.monto, 150); assert.ok(d.politicas.length >= 3);
}));

test('cancelar apartado de membresía solo del cliente de la sesión; salud es pública', () => conServidor(async ({ pedir, apartadosCancelados }) => {
  const [st, d] = await pedir('POST', '/membresias/12/cancelar');
  assert.equal(st, 200); assert.equal(d.estado, 'cancelada');
  assert.deepEqual(apartadosCancelados, [['12', 7]]);
  const [st2, d2] = await pedir('GET', '/salud/enfermedades');
  assert.equal(st2, 200); assert.deepEqual(d2, [{ id: 'x', nombre: 'Asma' }]);
}));

test('sin el gateway las reservaciones responden 503', () => conServidor(async ({ pedir }) => {
  assert.equal((await pedir('POST', '/reservaciones', { idHorario: H1 }))[0], 503);
}, { conGateway: false }));

test('el cliente confirma su asistencia desde la app; las reglas de Cobro llegan tal cual', () => conServidor(async ({ pedir, llamadas }) => {
  let [st, d] = await pedir('POST', '/reservaciones/41/confirmar-asistencia');
  assert.equal(st, 200); assert.equal(d.asistenciaConfirmadaCliente, true); assert.match(d.mensaje, /confirmada/);
  assert.deepEqual(plano(llamadas.at(-1)), ['confirmar', 7, 41]);
  [st, d] = await pedir('POST', '/reservaciones/40/confirmar-asistencia');
  assert.equal(st, 409); assert.match(d.error, /10 minutos/);
}));

test('invitado: se registra con los datos de cliente y se reserva con la invitación del socio', () => conServidor(async ({ pedir, llamadas, consultas }) => {
  const [st, d] = await pedir('POST', '/reservaciones/invitado', { idHorario: H1, invitado: { nombre: 'Luis Gómez', correo: 'Luis@Example.com', telefono: '5512345678' } });
  assert.equal(st, 201);
  assert.equal(d.invitadoRegistrado, true); assert.equal(d.pago.tipo, 'invitacion'); assert.equal(d.invitadoPor.nombre, 'Ana López');
  assert.ok(consultas.some((c) => /INSERT INTO webcobro.clientes/.test(c.sql) && c.args[1] === 'luis@example.com'), 'registra al invitado como cliente');
  const [, anfitrion, invitado, horario] = llamadas.find((l) => l[0] === 'invitar');
  assert.equal(anfitrion, 7, 'el anfitrión sale de la sesión');
  assert.deepEqual(plano(invitado), { id: 55, nombre: 'Luis Gómez' });
  assert.equal(horario.idHorario, H1);
}));

test('invitado: sin invitaciones no se registra a nadie; el invitado no puede ser el mismo socio', () => conServidor(async ({ pedir, consultas }) => {
  let [st, d] = await pedir('POST', '/reservaciones/invitado', { idHorario: H1, invitado: { nombre: 'Luis Gómez', correo: 'luis@example.com' } }, 8);
  assert.equal(st, 409); assert.match(d.error, /invitaciones disponibles/);
  assert.ok(!consultas.some((c) => /INSERT INTO webcobro.clientes/.test(c.sql)));
  [st] = await pedir('POST', '/reservaciones/invitado', { idHorario: H1, invitado: { nombre: 'Ana López', correo: 'ANA@example.com' } });
  assert.equal(st, 400);
  [st, d] = await pedir('GET', '/invitaciones?fecha=' + fecha(1));
  assert.equal(st, 200); assert.equal(d.disponibles, 1); assert.equal(d.membresias[0].total, 2);
}));

test('reservar con cortesía desde la app: el código se normaliza y llega a Cobro; formato inválido se rechaza', () => conServidor(async ({ pedir, llamadas }) => {
  const [st] = await pedir('POST', '/reservaciones', { idHorario: H1, cortesia: ' ct-abc234 ' });
  assert.equal(st, 201);
  assert.deepEqual(plano(llamadas.find((l) => l[0] === 'crear')[3]), { cortesia: 'CT-ABC234' });
  assert.equal((await pedir('POST', '/reservaciones', { idHorario: H1, cortesia: 'CT-12' }))[0], 400);
  const [st2] = await pedir('POST', '/reservaciones', { idHorario: H1 });
  assert.equal(st2, 201);
  assert.equal(llamadas.filter((l) => l[0] === 'crear').at(-1)[3], undefined, 'sin cortesía no se envía');
}));
