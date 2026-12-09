// Checador del personal (tolerancias, horario del local) y reporte de entradas y salidas de dinero.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const plano = (v) => JSON.parse(JSON.stringify(v));

function cargarTs(file, mocks) {
  const module = { exports: {} };
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  vm.runInNewContext(ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
    module, exports: module.exports, console, Date, Intl, process: { env: {} },
    require: (n) => { if (n in mocks) return mocks[n]; throw Error('sin simular: ' + n); },
  });
  return module.exports;
}

test('tolerancias: entrenador retardo desde el minuto 0 y falta a los 5; recepción 15 y 30', () => {
  const { clasificarAsistencia, TOLERANCIAS } = require(path.join(root, 'backend-cobro/asistenciaService.js'));
  const turno = (rol, hora) => ({ horaInicio: `2026-12-02T${hora}:00Z`, retardoMinutos: TOLERANCIAS[rol].retardo, faltaMinutos: TOLERANCIAS[rol].falta });
  const ent = turno('entrenador', '14:00');
  assert.equal(clasificarAsistencia('2026-12-02T13:59:30Z', ent), 'puntual');
  assert.equal(clasificarAsistencia('2026-12-02T14:00:00Z', ent), 'retardo', 'a partir del minuto 0 de su clase');
  assert.equal(clasificarAsistencia('2026-12-02T14:04:59Z', ent), 'retardo');
  assert.equal(clasificarAsistencia('2026-12-02T14:05:00Z', ent), 'inasistencia', '5 minutos después de su clase');
  for (const rol of ['recepcion', 'vendedor']) {
    const t = turno(rol, '13:00');
    assert.equal(clasificarAsistencia('2026-12-02T13:14:59Z', t), 'puntual');
    assert.equal(clasificarAsistencia('2026-12-02T13:15:00Z', t), 'retardo', '15 minutos después de la entrada');
    assert.equal(clasificarAsistencia('2026-12-02T13:29:59Z', t), 'retardo');
    assert.equal(clasificarAsistencia('2026-12-02T13:30:00Z', t), 'inasistencia', '30 minutos después de la entrada');
  }
  assert.equal(clasificarAsistencia('2026-12-02T13:00:00Z', null), 'sin_turno');
  assert.equal(TOLERANCIAS.administrador, undefined, 'el administrador no se evalúa');
});

test('horario del local: días 0-6 sin repetir, hora HH:MM o cerrado', () => {
  const c = cargarTs('backend-administrativa/src/routes/checador.routes.ts', {
    express: require(require.resolve('express', { paths: [path.join(root, 'backend-administrativa')] })),
    '../middleware/auth': { requireAuth: () => {}, requireRole: () => () => {} },
    '../lib/asynchandler': { asyncHandler: (h) => h },
  });
  assert.deepEqual(plano(c.validarHorario({ dias: [{ dia: 1, horaEntrada: '07:00' }, { dia: 0, horaEntrada: null }, { dia: 6, horaEntrada: '' }] })),
    [{ dia: 1, horaEntrada: '07:00' }, { dia: 0, horaEntrada: null }, { dia: 6, horaEntrada: null }]);
  for (const body of [{}, { dias: [] }, { dias: [{ dia: 7, horaEntrada: '07:00' }] }, { dias: [{ dia: 1, horaEntrada: '7:00' }] },
    { dias: [{ dia: 1, horaEntrada: '25:00' }] }, { dias: [{ dia: 1, horaEntrada: '07:00' }, { dia: 1, horaEntrada: '08:00' }] }]) {
    assert.throws(() => c.validarHorario(body), (e) => e.status === 400, JSON.stringify(body));
  }
});

// Reporte de dinero con una base simulada: un cobro mixto en recepción, una venta y un gasto.
function cargarReportes(filas) {
  const consultas = [];
  class Pool { on() {} async query(sql, args) { consultas.push(sql);
    if (/FROM webcobro.pagos p/.test(sql)) return { rows: filas.pagos };
    if (/FROM webpontoventa.sales s/.test(sql)) return { rows: filas.ventas };
    if (/FROM webcobro.caja_movimientos m/.test(sql)) return { rows: filas.movs };
    throw Error('consulta no simulada: ' + sql.slice(0, 60)); } }
  const r = cargarTs('backend-administrativa/src/services/reportes.service.ts', {
    pg: { Pool },
    mongoose: { isValidObjectId: (v) => /^[a-f\d]{24}$/i.test(String(v)) },
    '../models/Horarios/horarios': { Horario: {} },
    '../models/Usuarios/usuarios': { Usuario: { find: () => ({ select: () => ({ lean: async () => [{ _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', nombre: 'Ana', apellidos: 'Ruiz' }] }) }) } },
  });
  return { r, consultas };
}
const filas = {
  pagos: [{ id: 'p1', fecha: new Date('2026-12-01T16:00:00Z'), area: 'recepcion', flujo: 'entrada', origen: 'Clase', folio: 'F1', concepto: 'Luis', metodo: 'mixto', monto: 300,
    partes: [{ metodo: 'efectivo', monto: 100 }, { metodo: 'tarjeta', monto: 200 }], usuario: 'aaaaaaaaaaaaaaaaaaaaaaaa' }],
  ventas: [{ id: 's1', fecha: new Date('2026-12-01T17:00:00Z'), area: 'punto_venta', flujo: 'entrada', origen: 'Venta de productos', folio: 'V1', concepto: 'Venta', metodo: 'efectivo', monto: 50, partes: null, usuario: '' }],
  movs: [{ id: 'm1', fecha: new Date('2026-12-01T18:00:00Z'), area: 'recepcion', flujo: 'salida', origen: 'Gasto', folio: '', concepto: 'Garrafones', metodo: 'efectivo', monto: 40, partes: null, usuario: 'Ana Ruiz' },
    { id: 'm2', fecha: new Date('2026-12-01T18:30:00Z'), area: 'punto_venta', flujo: 'entrada', origen: 'Otro ingreso', folio: '', concepto: 'Depósito', metodo: 'efectivo', monto: 500, partes: null, usuario: 'Ana Ruiz' }],
};
const F = { desde: '2026-12-01', hasta: '2026-12-01', horaDesde: 0, horaHasta: 23 };

test('entradas y salidas: suma las dos cajas, separa el pago mixto por método y resta los gastos', async () => {
  const { r } = cargarReportes(filas);
  const d = await r.reporteDinero(F, { area: null, flujo: null, metodo: null });
  assert.equal(d.resumen.entradas, 850); assert.equal(d.resumen.salidas, 40); assert.equal(d.resumen.neto, 810);
  assert.deepEqual(plano(d.resumen.porMetodo), [{ metodo: 'efectivo', entradas: 650, salidas: 40 }, { metodo: 'tarjeta', entradas: 200, salidas: 0 }, { metodo: 'transferencia', entradas: 0, salidas: 0 }]);
  assert.equal(d.movimientos.length, 5, 'el cobro mixto son dos líneas');
  assert.equal(d.movimientos.find((m) => m.folio === 'F1').registro, 'Ana Ruiz', 'el id del usuario se muestra con su nombre');
  assert.equal(d.porDia[0].entradas, 850);
});

test('entradas y salidas: filtros por caja, tipo y método', async () => {
  let { r, consultas } = cargarReportes(filas);
  let d = await r.reporteDinero(F, { area: 'recepcion', flujo: null, metodo: null });
  assert.equal(d.resumen.entradas, 300); assert.equal(d.resumen.salidas, 40);
  assert.ok(!consultas.some((s) => /webpontoventa.sales/.test(s)), 'no consulta ventas si la caja es recepción');
  ({ r } = cargarReportes(filas));
  d = await r.reporteDinero(F, { area: null, flujo: 'salida', metodo: null });
  assert.equal(d.resumen.entradas, 0); assert.equal(d.resumen.salidas, 40);
  d = await r.reporteDinero(F, { area: null, flujo: 'entrada', metodo: 'tarjeta' });
  assert.equal(d.resumen.entradas, 200, 'solo la parte con tarjeta del pago mixto');
  assert.equal(d.movimientos[0].metodo, 'tarjeta (pago mixto)');
  assert.equal(r.leerFiltrosDinero({ area: 'bodega' }).ok, false);
  assert.equal(r.leerFiltrosDinero({ metodo: 'cheque' }).ok, false);
  assert.deepEqual(plano(r.leerFiltrosDinero({ area: 'punto_venta', flujo: 'salidas', metodo: '' })), { ok: true, filtros: { area: 'punto_venta', flujo: 'salida', metodo: null } });
});

test('pago con varios métodos: 2 o 3 métodos distintos que suman el total; efectivo solo si hay parte en efectivo', () => {
  const { validarMixto } = require(path.join(root, 'backend-cobro/pagoMixto.js'));
  const tres = validarMixto({ payments: [{ method: 'efectivo', amount: 50 }, { method: 'tarjeta', amount: 100 }, { method: 'transferencia', amount: 50 }], efectivoRecibido: 100, referencia: ' R1 ' }, 200);
  assert.equal(tres.pagos.length, 3); assert.equal(tres.cambio, 50); assert.equal(tres.referencia, 'R1');
  const sinEfectivo = validarMixto({ payments: [{ method: 'tarjeta', amount: 120 }, { method: 'transferencia', amount: 80 }] }, 200);
  assert.equal(sinEfectivo.efectivoRecibido, null); assert.equal(sinEfectivo.cambio, null);
  for (const payments of [[{ method: 'tarjeta', amount: 200 }], [{ method: 'tarjeta', amount: 100 }, { method: 'tarjeta', amount: 100 }],
    [{ method: 'tarjeta', amount: 100 }, { method: 'cheque', amount: 100 }], [{ method: 'tarjeta', amount: 150 }, { method: 'transferencia', amount: 40 }],
    [{ method: 'tarjeta', amount: 200 }, { method: 'transferencia', amount: 0 }]]) {
    assert.throws(() => validarMixto({ payments }, 200), JSON.stringify(payments));
  }
  assert.throws(() => validarMixto({ payments: [{ method: 'efectivo', amount: 100 }, { method: 'tarjeta', amount: 100 }], efectivoRecibido: 90 }, 200), /efectivo recibido/);
});

test('códigos de reservación: CO para cortesía, IN para invitado, PQ con membresía y NU por pagar', async () => {
  const { generarCodigoReserva, normalizarCodigoReserva } = require(path.join(root, 'backend-cobro/codigosReserva.js'));
  const db = { query: async (sql, args) => (/generate_series/.test(sql) ? { rows: [{ codigo: `${args[0]}-00001` }] } : { rows: [] }) };
  for (const [tipo, esperado] of [['CO', 'CO-00001'], ['IN', 'IN-00001'], ['PQ', 'PQ-00001'], ['NU', 'NU-00001'], [true, 'PQ-00001'], [false, 'NU-00001']]) {
    assert.equal(await generarCodigoReserva(db, tipo, () => 0), esperado);
  }
  assert.equal(normalizarCodigoReserva('co-12345'), 'CO-12345');
  assert.equal(normalizarCodigoReserva('IN-12345'), 'IN-12345');
});
