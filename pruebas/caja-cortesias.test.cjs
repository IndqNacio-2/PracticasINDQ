// Corte de caja a ciegas (cálculo y respuesta), cortesías y reglas puras de invitaciones.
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
const plano = (v) => JSON.parse(JSON.stringify(v));

function cargarCaja({ usuario = { nombre: 'Ana', apellidos: 'Ruiz' }, admins = [], correos = [] } = {}) {
  const module = { exports: {} };
  const src = fs.readFileSync(path.join(root, 'backend-administrativa/src/routes/caja.routes.ts'), 'utf8');
  const asyncHandler = (h) => (req, res, next) => Promise.resolve(h(req, res, next)).catch(next);
  const consulta = (filas) => ({ select() { return this; }, lean: async () => filas, catch() { return this; } });
  vm.runInNewContext(ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, {
    module, exports: module.exports, console, Date, process: { env: {} },
    require: (n) => ({
      express,
      // La sesión la pone la prueba con la cabecera x-rol / x-id.
      '../middleware/auth': {
        requireAuth: (req, _res, next) => { req.auth = { id: req.headers['x-id'] ?? 'u1', rol: req.headers['x-rol'] ?? 'recepcion' }; next(); },
        requireRole: (...roles) => (req, res, next) => (roles.includes(req.auth.rol) ? next() : res.status(403).json({ error: 'sin permiso' })),
      },
      '../lib/asynchandler': { asyncHandler, manejarErrores: (err, _req, res, _next) => res.status(500).json({ error: String(err.message) }) },
      '../models/Usuarios/usuarios': { Usuario: { findById: () => consulta(usuario), find: () => consulta(admins) } },
      '../lib/mailer': { correoConfigurado: () => true, enviarCorreo: async (m) => { correos.push(m); } },
    })[n] ?? (() => { throw Error('sin simular: ' + n); })(),
  });
  return module.exports;
}

// Base simulada: cobros de recepción pendientes, gastos/ingresos y la tabla de cortes.
function baseSimulada() {
  const estado = { cortes: [], pagosMarcados: [], movsMarcados: [] };
  const db = {
    release() {},
    async query(sql, args = []) {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /pg_advisory_xact_lock/.test(sql)) return { rows: [] };
      if (/FROM webcobro.caja_areas/.test(sql)) return { rows: [{ inicio: new Date('2026-11-01T00:00:00Z') }] };
      if (/FROM webcobro.pagos p WHERE corte_id IS NULL/.test(sql)) return { rows: [
        { id: 1, total: 500, metodo: 'efectivo', partes: null, usuario: 'Georgina Palazuelos' },
        { id: 2, total: 300, metodo: 'tarjeta', partes: null, usuario: 'Georgina Palazuelos' },
        { id: 3, total: 400, metodo: 'mixto', partes: [{ metodo: 'efectivo', monto: 150 }, { metodo: 'tarjeta', monto: 250 }], usuario: 'Luis Mora' },
      ] };
      if (/FROM webcobro.caja_movimientos\s+WHERE area = \$1 AND estado = 'activo' AND corte_id IS NULL/.test(sql)) return { rows: [
        { id: 9, tipo: 'gasto', total: 100, metodo: 'efectivo' }, { id: 10, tipo: 'ingreso', total: 40, metodo: 'efectivo' },
      ] };
      if (/SELECT MAX\(creado_en\)/.test(sql)) return { rows: [{ t: null }] };
      if (/SELECT COUNT\(\*\)::int \+ 1 AS n FROM webcobro.cortes_caja/.test(sql)) return { rows: [{ n: estado.cortes.length + 1 }] };
      if (/INSERT INTO webcobro.cortes_caja/.test(sql)) {
        const c = { id: estado.cortes.length + 1, folio: args[0], area: args[1], registrado_por: args[2], registrado_nombre: args[3], denominaciones: JSON.parse(args[4]), vouchers: JSON.parse(args[5]),
          efectivo_declarado: args[6], vouchers_declarado: args[7], sistema: JSON.parse(args[8]), efectivo_esperado: args[9], vouchers_esperado: args[10],
          diferencia_efectivo: args[11], diferencia_vouchers: args[12], diferencia_total: args[13], nota: args[14], desde: args[15], creado_en: new Date(), correo_enviado: false,
          transferencias: JSON.parse(args[16] ?? '[]'), transferencias_declarado: args[17], transferencias_esperado: args[18], diferencia_transferencias: args[19] };
        estado.cortes.push(c); return { rows: [c] };
      }
      if (/UPDATE webcobro.pagos SET corte_id/.test(sql)) { estado.pagosMarcados.push(...args[1]); return { rows: [] }; }
      if (/UPDATE webcobro.caja_movimientos SET corte_id/.test(sql)) { estado.movsMarcados.push(...args[1]); return { rows: [] }; }
      if (/UPDATE webcobro.cortes_caja SET correo_enviado/.test(sql)) { estado.cortes[0].correo_enviado = true; return { rows: [] }; }
      if (/FROM webcobro.cortes_caja WHERE registrado_por/.test(sql)) return { rows: estado.cortes };
      if (/FROM webcobro.cortes_caja/.test(sql)) return { rows: estado.cortes };
      throw Error('Consulta no simulada: ' + sql.slice(0, 90));
    },
  };
  return { estado, pool: { connect: async () => db, query: db.query } };
}

async function conServidor(fn, opciones = {}) {
  const correos = [];
  const caja = cargarCaja({ ...opciones, correos });
  const { estado, pool } = baseSimulada();
  const app = express(); app.use(express.json());
  app.use('/api/cortes', caja.crearRutasCortes(pool));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const pedir = async (metodo, url, body, rol = 'recepcion') => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: metodo, headers: { 'Content-Type': 'application/json', 'x-rol': rol }, body: body ? JSON.stringify(body) : undefined });
    return [r.status, await r.json()];
  };
  try { await fn({ pedir, estado, correos, caja }); } finally { await new Promise((r) => server.close(r)); }
}

test('corte a ciegas: quien lo hace solo recibe lo que declaró; el sistema guarda la comparación', () => conServidor(async ({ pedir, estado }) => {
  // Esperado: efectivo 500 + 150 (mixto) + 40 (ingreso) − 100 (gasto) = 590; tarjeta 300 + 250 = 550.
  const [st, d] = await pedir('POST', '/api/cortes', {
    denominaciones: { d500: 1, d50: 1, d20: 1, d0_50: 2 }, // 571
    vouchers: [{ monto: '300', operacion: 'OP-1' }, { monto: '250.00', operacion: 'OP-2' }],
  });
  assert.equal(st, 201);
  assert.equal(d.folio, 'CR-000001');
  assert.equal(d.declarado.efectivo, 571); assert.equal(d.declarado.vouchers, 550);
  for (const k of ['esperado', 'diferencia', 'sistema']) assert.equal(d[k], undefined, `la respuesta no revela ${k}`);
  const c = estado.cortes[0];
  assert.equal(c.efectivo_esperado, 590); assert.equal(c.vouchers_esperado, 550);
  assert.equal(c.diferencia_efectivo, -19); assert.equal(c.diferencia_total, -19);
  assert.deepEqual(plano(estado.pagosMarcados), [1, 2, 3]); assert.deepEqual(plano(estado.movsMarcados), [9, 10]);
  assert.equal(c.area, 'recepcion', 'recepción solo corta su caja');
  assert.deepEqual(plano(c.sistema.porUsuario), [{ nombre: 'Georgina Palazuelos', cantidad: 2, total: 800 }, { nombre: 'Luis Mora', cantidad: 1, total: 400 }], 'registrado por usuario');
}));

test('el personal no ve los reportes ni puede cortar otra caja; el administrador sí ve el resultado', () => conServidor(async ({ pedir }) => {
  assert.equal((await pedir('POST', '/api/cortes', { area: 'punto_venta', denominaciones: {} }))[0], 403);
  await pedir('POST', '/api/cortes', { denominaciones: { d100: 1 } });
  assert.equal((await pedir('GET', '/api/cortes'))[0], 403);
  const [, mios] = await pedir('GET', '/api/cortes/mios');
  assert.equal(mios[0].diferencia, undefined);
  const [st, reportes] = await pedir('GET', '/api/cortes', undefined, 'administrador');
  assert.equal(st, 200); assert.equal(reportes[0].diferencia.total, (100 - 590) + (0 - 550), 'efectivo y vouchers sin declarar');
  assert.equal((await pedir('POST', '/api/cortes', { denominaciones: {} }, 'administrador'))[0], 400, 'el administrador debe elegir la caja');
}));

test('declaración inválida se rechaza antes de escribir', () => conServidor(async ({ pedir, estado }) => {
  for (const body of [{}, { denominaciones: { d100: -1 } }, { denominaciones: { d100: 1.5 } },
    { denominaciones: {}, vouchers: [{ monto: '0', operacion: 'A1' }] }, { denominaciones: {}, vouchers: [{ monto: '10', operacion: '' }] },
    { denominaciones: {}, vouchers: [{ monto: '10', operacion: 'A1' }, { monto: '5', operacion: 'a1' }] }]) {
    assert.equal((await pedir('POST', '/api/cortes', body))[0], 400, JSON.stringify(body));
  }
  assert.equal(estado.cortes.length, 0);
}));

test('las transferencias se capturan como comprobantes y se cotejan en el corte', () => conServidor(async ({ pedir, estado, caja }) => {
  // Cálculo puro: ventas e ingresos por transferencia son lo esperado; los gastos no las afectan.
  const m = (efectivo, tarjeta, transferencia) => ({ cantidad: 1, total: efectivo + tarjeta + transferencia, efectivo, tarjeta, transferencia });
  const c = caja.comparar(m(1000, 500, 30000), m(0, 0, 9999), m(0, 0, 2000), { efectivo: 1000, totalVouchers: 500, totalTransferencias: 30000 });
  assert.equal(c.transferenciasEsperado, 32000);
  assert.equal(c.difTransferencias, -2000);
  assert.equal(c.difTotal, -2000, 'una transferencia faltante es diferencia del corte');

  // Por la API: recepción declara una transferencia que el sistema no tiene (sobrante de $120).
  const [st, d] = await pedir('POST', '/api/cortes', {
    denominaciones: { d500: 1, d50: 1, d20: 2 }, vouchers: [{ monto: '550', operacion: 'OP-1' }],
    transferencias: [{ monto: '120.50', operacion: 'SPEI-778' }],
  });
  assert.equal(st, 201);
  assert.equal(d.declarado.transferencias, 120.5); assert.equal(d.declarado.cantidadTransferencias, 1);
  assert.equal(estado.cortes[0].transferencias_esperado, 0); assert.equal(estado.cortes[0].diferencia_transferencias, 120.5);
  for (const k of ['esperado', 'diferencia', 'sistema']) assert.equal(d[k], undefined, `la respuesta no revela ${k}`);
  assert.equal(estado.cortes[0].diferencia_total, 120.5, 'efectivo y vouchers cuadran; sobra la transferencia');

  // Referencias repetidas en transferencias se rechazan.
  const [st2, e] = await pedir('POST', '/api/cortes', { denominaciones: {}, transferencias: [{ monto: '10', operacion: 'R1' }, { monto: '5', operacion: 'r1' }] });
  assert.equal(st2, 400); assert.match(e.error, /repetido en transferencias/);
}));

test('aviso por correo a los administradores con el resultado', () => conServidor(async ({ pedir, correos }) => {
  await pedir('POST', '/api/cortes', { denominaciones: { d500: 1, d50: 1, d20: 2 } }); // 590: cuadra en efectivo; faltan 550 en vouchers
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(correos.length, 2);
  assert.match(correos[0].subject, /Corte de caja CR-000001 · Recepción · diferencia de \$550\.00/);
  assert.match(correos[0].text, /El usuario Ana Ruiz hizo un corte de caja de Recepción .* faltante de \$550\.00/);
}, { admins: [{ correo: 'a@x.mx' }, { correo: 'b@x.mx' }, { correo: 'sin-correo' }] }));

test('cortesías: formato del código y reglas de uso', () => {
  const c = require(path.join(root, 'backend-cobro/cortesiasService.js'));
  assert.equal(c.normalizarCodigo(' ct abc234 '), 'CT-ABC234');
  assert.equal(c.normalizarCodigo('CT-ABC23'), null);
  const base = { codigo: 'CT-ABC234', estado: 'disponible', desde: '2026-12-01', hasta: '2026-12-15' };
  assert.equal(c.motivoNoUsable(base, '2026-11-30', '2026-12-05'), null);
  assert.match(c.motivoNoUsable(base, '2026-11-30', '2026-11-30'), /a partir del/);
  assert.match(c.motivoNoUsable(base, '2026-12-16', '2026-12-16'), /venció/);
  assert.match(c.motivoNoUsable({ ...base, estado: 'usada' }, '2026-12-02', '2026-12-02'), /ya se usó/);
  assert.match(c.motivoNoUsable(null, '2026-12-02', '2026-12-02'), /no existe/);
});

test('invitaciones por mes salen de las condiciones de la compra', () => {
  const m = require(path.join(root, 'backend-cobro/membresiasService.js'));
  assert.equal(m.invitacionesPorMes({ condiciones: { complementos: { invitaciones: 2 } } }), 2);
  assert.equal(m.invitacionesPorMes({ condiciones: { complementos: {} } }), 0);
  assert.equal(m.invitacionesPorMes({ condiciones: { complementos: { invitaciones: -1 } } }), 0);
});
