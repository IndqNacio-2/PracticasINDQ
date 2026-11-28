// Activar cuenta en la app (cliente dado de alta en recepción): correo → código por correo →
// verificar → contraseña. Al terminar no inicia sesión: la app regresa al login.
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
const secret = 'pruebas-clientes-independiente-0123456789';

function cargar(file, mocks) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText,
  { module, exports: module.exports, console, Buffer, process: { env: { JWT_SECRET: 'personal' } },
    require(name) { if (name in mocks) return mocks[name]; throw Error('Importación sin simular: ' + name); } });
  return module.exports;
}

// Base simulada: un cliente dado de alta en recepción, sin cuenta de la app.
function baseSimulada() {
  const estado = { cliente: { id: 7, nombre: 'Ana', correo: 'ana@example.com', activo: true }, acceso: null };
  const vigente = (fecha) => fecha && fecha.getTime() > Date.now();
  const db = { release() {}, async query(sql, args = []) {
    const a = estado.acceso, c = estado.cliente;
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
    // Recuperar contraseña (cuenta ya activada).
    if (/activacion_solicitada FROM/.test(sql) && /a.password_hash IS NOT NULL FOR UPDATE OF a/.test(sql)) {
      return { rows: args[0] === c.correo && c.activo && a?.password_hash ? [{ id: 7, nombre: c.nombre, correo: c.correo, activacion_solicitada: a.activacion_solicitada ?? null }] : [] };
    }
    if (/SET activacion_hash = \$2, activacion_expira = NOW\(\)/.test(sql)) {
      Object.assign(a, { activacion_hash: args[1], activacion_expira: new Date(Date.now() + args[2] * 60000), activacion_intentos: 0, activacion_solicitada: new Date() });
      return { rows: [] };
    }
    if (/a.password_hash IS NOT NULL\s+AND a.activacion_hash IS NOT NULL/.test(sql)) {
      return { rows: args[0] === c.correo && a?.password_hash && a.activacion_hash && vigente(a.activacion_expira)
        ? [{ cliente_id: 7, activacion_hash: a.activacion_hash, activacion_intentos: a.activacion_intentos }] : [] };
    }
    if (/SET password_hash = \$2, activacion_hash = NULL/.test(sql)) {
      Object.assign(a, { password_hash: args[1], activacion_hash: null, activacion_expira: null, activacion_intentos: 0, token_version: a.token_version + 1 });
      return { rows: [] };
    }
    if (/LEFT JOIN webcobro.clientes_acceso_movil a/.test(sql) && /activacion_solicitada FROM/.test(sql)) {
      return { rows: args[0] === c.correo && c.activo ? [{ ...c, password_hash: a?.password_hash ?? null, activacion_solicitada: a?.activacion_solicitada ?? null }] : [] };
    }
    if (/INSERT INTO webcobro.clientes_acceso_movil/.test(sql)) {
      estado.acceso = { ...(a ?? { password_hash: null, token_version: 0 }), activacion_hash: args[1], activacion_expira: new Date(Date.now() + args[2] * 60000),
        activacion_intentos: 0, activacion_solicitada: new Date(), verificacion_hash: null, verificacion_expira: null };
      return { rows: [] };
    }
    if (/SELECT a.cliente_id, a.activacion_hash, a.activacion_intentos/.test(sql)) {
      return { rows: args[0] === c.correo && a && !a.password_hash && a.activacion_hash && vigente(a.activacion_expira)
        ? [{ cliente_id: 7, activacion_hash: a.activacion_hash, activacion_intentos: a.activacion_intentos }] : [] };
    }
    if (/SET activacion_intentos = \$2/.test(sql)) {
      a.activacion_intentos = args[1]; if (args[1] >= args[2]) a.activacion_hash = null; return { rows: [] };
    }
    if (/verificacion_hash = \$2, verificacion_expira = NOW\(\)/.test(sql)) {
      Object.assign(a, { activacion_hash: null, activacion_expira: null, verificacion_hash: args[1], verificacion_expira: new Date(Date.now() + args[2] * 60000) });
      return { rows: [] };
    }
    if (/SELECT c.id FROM webcobro.clientes c JOIN webcobro.clientes_acceso_movil a/.test(sql)) {
      return { rows: args[0] === c.correo && a && !a.password_hash && a.verificacion_hash === args[1] && vigente(a.verificacion_expira) ? [{ id: 7 }] : [] };
    }
    if (/SET password_hash = \$2, verificacion_hash = NULL/.test(sql)) {
      Object.assign(a, { password_hash: args[1], verificacion_hash: null, verificacion_expira: null, token_version: a.token_version + 1 }); return { rows: [] };
    }
    throw Error('Consulta no simulada: ' + sql.slice(0, 80));
  } };
  return { estado, pool: { connect: async () => db, query: db.query } };
}

async function conServidor(fn) {
  const { estado, pool } = baseSimulada();
  const correos = [];
  const asyncHandler = h => (req, res, next) => Promise.resolve(h(req, res, next)).catch(next);
  const rutas = cargar('backend-administrativa/src/routes/clientes-movil.routes.ts', {
    express, bcryptjs: reqAdmin('bcryptjs'), jsonwebtoken: reqAdmin('jsonwebtoken'), 'node:crypto': require('node:crypto'),
    '../lib/cliente-compartido': { validarPassword: (p, c) => { if (typeof p !== 'string' || p.length < 8) throw Error('La contraseña debe tener al menos 8 caracteres.'); if (p !== c) throw Error('Las contraseñas no coinciden.'); return p; } },
    '../lib/asynchandler': { asyncHandler },
    '../lib/mailer': { correoConfigurado: () => true, enviarCorreo: async (m) => { correos.push(m); } },
    './consulta-movil.routes': { crearConsultasMovil: () => express.Router() },
    './reservas-movil.routes': { crearReservasMovil: () => express.Router(), crearSaludMovil: () => express.Router() },
  });
  const app = express(); app.use(express.json()); app.use('/api/movil', rutas.crearRutasClientesMovil(pool, () => secret));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const post = async (url, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/movil/auth${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  const codigo = () => /es (\d{6})\./.exec(correos.at(-1).text)[1];
  try { await fn({ post, estado, correos, codigo }); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('flujo completo: código por correo, verificar, contraseña y regresar al login', () => conServidor(async ({ post, estado, correos, codigo }) => {
  let [st, d] = await post('/activar-cuenta/solicitar', { correo: 'ANA@example.com ' });
  assert.equal(st, 200);
  assert.equal(correos.length, 1);
  assert.equal(correos[0].to, 'ana@example.com');
  assert.match(codigo(), /^\d{6}$/);
  assert.notEqual(estado.acceso.activacion_hash, codigo(), 'solo se guarda el hash del código');

  [st, d] = await post('/activar-cuenta/verificar', { correo: 'ana@example.com', codigo: codigo() });
  assert.equal(st, 200);
  assert.match(d.tokenActivacion, /^[a-f0-9]{64}$/);

  [st] = await post('/activar-cuenta/verificar', { correo: 'ana@example.com', codigo: codigo() });
  assert.equal(st, 401, 'el código es de un solo uso');

  [st, d] = await post('/activar-cuenta', { correo: 'ana@example.com', tokenActivacion: d.tokenActivacion, password: 'NuevaClave1', confirmarPassword: 'NuevaClave1' });
  assert.equal(st, 200);
  assert.equal(d.requiereLogin, true);
  assert.equal(d.token, undefined, 'no inicia sesión: la app regresa al login');
  assert.ok(estado.acceso.password_hash && estado.acceso.password_hash !== 'NuevaClave1');

  [st] = await post('/activar-cuenta/solicitar', { correo: 'ana@example.com' });
  assert.equal(st, 200, 'misma respuesta con la cuenta ya activada');
  assert.equal(correos.length, 1, 'ya no envía código a una cuenta activada');
}));

test('código incorrecto: 5 intentos invalidan el código', () => conServidor(async ({ post, codigo }) => {
  await post('/activar-cuenta/solicitar', { correo: 'ana@example.com' });
  const bueno = codigo(), malo = bueno === '000000' ? '111111' : '000000';
  for (let i = 1; i <= 4; i++) {
    const [st, d] = await post('/activar-cuenta/verificar', { correo: 'ana@example.com', codigo: malo });
    assert.equal(st, 401); assert.match(d.error, /no es correcto/);
  }
  const [st, d] = await post('/activar-cuenta/verificar', { correo: 'ana@example.com', codigo: malo });
  assert.equal(st, 401); assert.match(d.error, /Demasiados intentos/);
  const [st2] = await post('/activar-cuenta/verificar', { correo: 'ana@example.com', codigo: bueno });
  assert.equal(st2, 401, 'tras agotar intentos, ni el código correcto sirve');
}));

test('sin verificar el código no se puede guardar la contraseña', () => conServidor(async ({ post, estado }) => {
  await post('/activar-cuenta/solicitar', { correo: 'ana@example.com' });
  let [st] = await post('/activar-cuenta', { correo: 'ana@example.com', tokenActivacion: 'a'.repeat(64), password: 'NuevaClave1', confirmarPassword: 'NuevaClave1' });
  assert.equal(st, 401);
  [st] = await post('/activar-cuenta', { correo: 'ana@example.com', codigoAcceso: '123456', password: 'NuevaClave1', confirmarPassword: 'NuevaClave1' });
  assert.equal(st, 400, 'ya no se activa en un solo paso con el código');
  assert.equal(estado.acceso.password_hash, null);
}));

test('correo inexistente responde igual y no envía nada; reenvío limitado a uno por minuto', () => conServidor(async ({ post, correos }) => {
  const [st, d] = await post('/activar-cuenta/solicitar', { correo: 'nadie@example.com' });
  const [st2, d2] = await post('/activar-cuenta/solicitar', { correo: 'ana@example.com' });
  assert.equal(st, 200); assert.equal(st2, 200); assert.equal(d.message, d2.message);
  await post('/activar-cuenta/solicitar', { correo: 'ana@example.com' });
  assert.equal(correos.length, 1);
}));

test('las contraseñas deben coincidir', () => conServidor(async ({ post, codigo }) => {
  await post('/activar-cuenta/solicitar', { correo: 'ana@example.com' });
  const [, v] = await post('/activar-cuenta/verificar', { correo: 'ana@example.com', codigo: codigo() });
  const [st, d] = await post('/activar-cuenta', { correo: 'ana@example.com', tokenActivacion: v.tokenActivacion, password: 'NuevaClave1', confirmarPassword: 'OtraClave1' });
  assert.equal(st, 400); assert.match(d.error, /no coinciden/);
}));

test('olvidé mi contraseña: código por correo, restablecer y regresar al login', () => conServidor(async ({ post, estado, correos, codigo }) => {
  // Sin cuenta activada no se envía nada (misma respuesta).
  let [st, d] = await post('/recuperar', { correo: 'ana@example.com' });
  assert.equal(st, 200); assert.equal(correos.length, 0);
  const generico = d.mensaje;

  estado.acceso = { password_hash: 'hash-anterior', token_version: 3, activacion_hash: null, activacion_expira: null, activacion_intentos: 0, activacion_solicitada: null };
  [st, d] = await post('/recuperar', { correo: 'Ana@Example.com' });
  assert.equal(st, 200); assert.equal(d.mensaje, generico, 'no revela si la cuenta existe');
  assert.equal(correos.length, 1); assert.match(correos[0].subject, /restablecer/);

  const malo = codigo() === '000000' ? '111111' : '000000';
  [st] = await post('/restablecer', { correo: 'ana@example.com', codigo: malo, password: 'NuevaClave1', confirmarPassword: 'NuevaClave1' });
  assert.equal(st, 400);
  [st, d] = await post('/restablecer', { correo: 'ana@example.com', codigo: codigo(), password: 'NuevaClave1', confirmarPassword: 'NuevaClave1' });
  assert.equal(st, 200); assert.equal(d.requiereLogin, true); assert.equal(d.token, undefined);
  assert.notEqual(estado.acceso.password_hash, 'hash-anterior');
  assert.equal(estado.acceso.token_version, 4, 'cierra las sesiones abiertas');
  [st] = await post('/restablecer', { correo: 'ana@example.com', codigo: codigo(), password: 'OtraClave12', confirmarPassword: 'OtraClave12' });
  assert.equal(st, 400, 'el código es de un solo uso');
}));

test('restablecer: 5 códigos incorrectos invalidan el código', () => conServidor(async ({ post, estado, codigo }) => {
  estado.acceso = { password_hash: 'hash-anterior', token_version: 0, activacion_intentos: 0 };
  await post('/recuperar', { correo: 'ana@example.com' });
  const bueno = codigo(), malo = bueno === '000000' ? '111111' : '000000';
  const cuerpo = (c) => ({ correo: 'ana@example.com', codigo: c, password: 'NuevaClave1', confirmarPassword: 'NuevaClave1' });
  for (let i = 1; i <= 4; i++) assert.equal((await post('/restablecer', cuerpo(malo)))[0], 400);
  assert.equal((await post('/restablecer', cuerpo(malo)))[0], 429);
  assert.equal((await post('/restablecer', cuerpo(bueno)))[0], 400);
  assert.equal(estado.acceso.password_hash, 'hash-anterior');
}));
