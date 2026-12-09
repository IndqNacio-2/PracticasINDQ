/*
 * Reloj checador: entradas y salidas de clientes y del personal.
 *
 * Personal de la plataforma (código USR-<id>): se evalúa la PRIMERA entrada de cada día contra
 * una hora de referencia, con estas tolerancias (minutos contados "a partir de" la referencia):
 *
 *   rol          referencia                        retardo desde   falta desde
 *   entrenador   inicio de su primera clase del día     0 min          5 min
 *   recepción    hora de entrada del local             15 min         30 min
 *   vendedor     hora de entrada del local             15 min         30 min
 *
 * Si a la hora de la falta no ha checado, el sistema registra la falta sola (automatica = true).
 * Sin referencia ese día (el entrenador no tiene clases o el local no abre) la entrada queda
 * "sin_turno" y no hay falta automática.
 *
 * Empleados del esquema anterior (EMP-xxx): siguen usando webcobro.turnos solo si
 * ASISTENCIA_TURNOS_HABILITADOS=true (y sus faltas automáticas con ASISTENCIA_FALTAS_AUTOMATICAS=true).
 *
 * Las columnas estado/automatica/referencia y la tabla horario_local las crea db/checador-personal.sql.
 */
const ZONA = process.env.REPORTES_TZ || 'America/Mexico_City';

const TOLERANCIAS = {
  entrenador: { retardo: 0, falta: 5 },
  recepcion: { retardo: 15, falta: 30 },
  vendedor: { retardo: 15, falta: 30 },
};

/** turno = { horaInicio, retardoMinutos, faltaMinutos }. Minutos completos desde la referencia. */
function clasificarAsistencia(ahora, turno) {
  if (!turno) return 'sin_turno';
  const minutos = Math.floor((new Date(ahora) - new Date(turno.horaInicio)) / 60000);
  if (minutos >= turno.faltaMinutos) return 'inasistencia';
  return minutos >= turno.retardoMinutos ? 'retardo' : 'puntual';
}

function montarAsistencia(app, pool, opciones = {}) {
  const turnosHabilitados = opciones.turnosHabilitados === true;
  const faltasEmpleadosAnteriores = turnosHabilitados && opciones.faltasAutomaticas === true;
  // El gateway inyecta el acceso a Administración (Mongo); Cobro no abre otra conexión.
  const usuario = async (codigo) => (app.locals.asistenciaUsuarios ? app.locals.asistenciaUsuarios(codigo) : null);

  // ¿Ya existen las columnas de clasificación? Se revisa hasta encontrarlas (la migración corre al arrancar).
  let conClasificacion = false;
  const clasificacionLista = async (db = pool) => {
    if (conClasificacion) return true;
    const r = await db.query(`SELECT COUNT(*) = 3 AS ok FROM information_schema.columns
      WHERE table_schema = 'webcobro' AND table_name = 'asistencias' AND column_name IN ('estado', 'automatica', 'referencia')`);
    conClasificacion = r.rows[0]?.ok === true;
    return conClasificacion;
  };

  const normalizar = (valor) => {
    const codigo = String(valor ?? '').trim().toUpperCase();
    if (/^USR-[A-F0-9]{24}$/.test(codigo) || /^EMP-\d{3}$/.test(codigo) || /^CLI-\d+$/.test(codigo)) return codigo;
    return /^\d+$/.test(codigo) ? `CLI-${codigo}` : /^[A-Z0-9][A-Z0-9-]{2,29}$/.test(codigo) && !codigo.startsWith('EMP-') && !codigo.startsWith('CLI-') ? codigo : null;
  };
  // Día local del gimnasio (la base puede estar en UTC).
  const hoyLocal = `(now() AT TIME ZONE '${ZONA.replace(/'/g, '')}')::date`;
  const delDia = (col) => `(${col} AT TIME ZONE '${ZONA.replace(/'/g, '')}')::date = ${hoyLocal}`;

  // Turno del esquema anterior (EMP-xxx en webcobro.turnos).
  const turnoAnterior = async (db, codigo) => {
    if (!turnosHabilitados || !codigo.startsWith('EMP-')) return null;
    return (await db.query(`SELECT ((${hoyLocal} + hora_inicio) AT TIME ZONE $2) AS "horaInicio",
      retardo_minutos AS "retardoMinutos", falta_minutos AS "faltaMinutos"
      FROM webcobro.turnos WHERE codigo = $1 AND activo
      AND dia_semana = EXTRACT(DOW FROM ${hoyLocal})::int
      ORDER BY hora_inicio, id LIMIT 1`, [codigo, ZONA])).rows[0] || null;
  };

  /** Referencia de hoy para una persona del personal ({ id, rol }): null si ese día no se evalúa. */
  const turnoPersonal = async (db, persona) => {
    const tol = TOLERANCIAS[persona?.rol];
    if (!tol) return null;
    const { hoy, dow } = (await db.query(`SELECT to_char(${hoyLocal}, 'YYYY-MM-DD') AS hoy, EXTRACT(DOW FROM ${hoyLocal})::int AS dow`)).rows[0];
    let hora = null;
    if (persona.rol === 'entrenador') {
      hora = app.locals.primeraClaseDelDia ? await app.locals.primeraClaseDelDia(persona.id, hoy) : null;
    } else {
      hora = (await db.query(`SELECT to_char(hora_entrada, 'HH24:MI') AS h FROM webcobro.horario_local
        WHERE dia_semana = $1 AND hora_entrada IS NOT NULL`, [dow])).rows[0]?.h ?? null;
    }
    if (!hora || !/^\d{1,2}:\d{2}/.test(hora)) return null;
    const inicio = (await db.query(`SELECT (($1::date + $2::time) AT TIME ZONE $3) AS t`, [hoy, hora.slice(0, 5), ZONA])).rows[0].t;
    return { horaInicio: inicio, retardoMinutos: tol.retardo, faltaMinutos: tol.falta };
  };

  const persona = async (db, codigo) => (codigo.startsWith('USR-') ? usuario(codigo) : (await db.query(codigo.startsWith('EMP-')
    ? 'SELECT codigo, nombre, rol FROM webcobro.empleados WHERE codigo = $1'
    : 'SELECT id, nombre, membresia FROM webcobro.clientes WHERE id = $1',
  [codigo.startsWith('EMP-') ? codigo : codigo.slice(4)])).rows[0]);
  // Una falta automática NO es una entrada física ni debe activar la salida.
  const ultima = async (db, codigo, hoy = false) => {
    const reales = (await clasificacionLista(db)) ? 'AND NOT automatica' : '';
    return (await db.query(`SELECT tipo, creado_en FROM webcobro.asistencias WHERE codigo = $1 ${reales}
      ${hoy ? `AND ${delDia('creado_en')}` : ''}
      ORDER BY creado_en DESC, id DESC LIMIT 1`, [codigo])).rows[0];
  };
  const serializar = (r) => ({ _id: r.id, codigo: r.codigo, nombre: r.nombre,
    tipo: r.tipo, estado: r.estado ?? null, automatica: r.automatica === true,
    referencia: r.referencia ? new Date(r.referencia).toISOString() : null,
    fecha: new Date(r.creado_en).toISOString(), ts: new Date(r.creado_en).getTime() });
  const ruta = (handler) => async (req, res) => {
    let codigo = normalizar(req.params?.identificador ?? req.params?.codigo ?? req.body?.codigo);
    if (!codigo) return res.status(400).json({ error: 'Formato inválido. Escribe tu código de acceso.' });
    try {
      const codigoIngresado = codigo;
      if (codigo.startsWith('USR-')) {
        if (!await usuario(codigo)) return res.status(404).json({ error: 'Usuario no registrado o inactivo' });
      } else if (!/^CLI-\d+$/.test(codigo)) {
        const u = await usuario(codigo);
        const empleado = /^EMP-\d{3}$/.test(codigo) ? await persona(pool, codigo) : null;
        const cliente = (await pool.query(`SELECT id FROM webcobro.clientes
          WHERE UPPER(to_jsonb(clientes)->>'codigo_usuario') = $1`, [codigo])).rows[0];
        if ([u, empleado, cliente].filter(Boolean).length > 1) {
          return res.status(409).json({ error: 'Código compartido entre personas. Asigna un código único antes de marcar.' });
        }
        if (!u && !empleado && !cliente) return res.status(404).json({ error: `Código ${codigo} no registrado` });
        // Las marcas permanecen bajo la identidad original aunque cambie el código visible.
        codigo = u ? `USR-${u.id.toUpperCase()}` : empleado ? codigo : `CLI-${cliente.id}`;
      }
      req.codigoIngresado = codigoIngresado;
      return await handler(req, res, codigo);
    } catch (error) {
      console.error('Error de asistencia:', error.message);
      return res.status(500).json({ error: 'No se pudo procesar la asistencia' });
    }
  };

  /** Turno contra el que se evalúa la entrada de hoy (personal actual o empleados anteriores). */
  const turnoDe = async (db, codigo, p) => (codigo.startsWith('USR-') ? turnoPersonal(db, p) : turnoAnterior(db, codigo));
  const seEvalua = (codigo, p) => (codigo.startsWith('USR-') ? Boolean(TOLERANCIAS[p?.rol]) : turnosHabilitados && codigo.startsWith('EMP-'));

  app.get('/api/asistencia/historial/:identificador', ruta(async (_req, res, codigo) => {
    const extra = (await clasificacionLista()) ? 'estado, automatica, referencia' : 'NULL::text AS estado, false AS automatica, NULL::timestamptz AS referencia';
    const resultado = await pool.query(`SELECT id, codigo, nombre, tipo, creado_en, ${extra}
      FROM webcobro.asistencias WHERE codigo = $1 ORDER BY creado_en DESC, id DESC LIMIT 10`, [codigo]);
    res.json(resultado.rows.map(serializar));
  }));

  app.get('/api/asistencia/empleado/:codigo', ruta(async (req, res, codigo) => {
    const p = await persona(pool, codigo);
    if (!p) return res.status(404).json({ error: `Código ${codigo} no registrado` });
    const hoy = await ultima(pool, codigo, true);
    const ultimo = await ultima(pool, codigo);
    const turno = seEvalua(codigo, p) ? await turnoDe(pool, codigo, p) : null;
    res.json({ tipo: codigo.startsWith('CLI-') ? 'cliente' : 'empleado', codigo,
      codigoIngresado: req.codigoIngresado,
      nombre: p.nombre, rol: p.rol ?? null, membresia: p.membresia ?? null,
      marcoHoy: Boolean(hoy), ultimaMarcaHoy: hoy?.tipo ?? null,
      siguienteTipo: hoy?.tipo === 'entrada' ? 'salida' : 'entrada',
      ultimoRegistro: ultimo?.tipo ?? null, timestamp: ultimo ? new Date(ultimo.creado_en).toISOString() : null,
      horaInicio: turno ? new Date(turno.horaInicio).toISOString() : null,
      tolerancia: turno ? { retardoMinutos: turno.retardoMinutos, faltaMinutos: turno.faltaMinutos } : null });
  }));

  app.post('/api/asistencia/marcar', ruta(async (_req, res, codigo) => {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      // Serializa marcas y faltas del mismo código, incluso entre instancias.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`asistencia:${codigo}`]);
      const p = await persona(db, codigo);
      if (!p) { await db.query('ROLLBACK'); return res.status(404).json({ error: `Código ${codigo} no registrado` }); }
      const reloj = (await db.query('SELECT CURRENT_TIMESTAMP AS ahora')).rows[0].ahora;
      const ultimo = await ultima(db, codigo);
      if (ultimo && new Date(reloj) - new Date(ultimo.creado_en) < 60000) {
        await db.query('ROLLBACK'); return res.status(429).json({ error: 'Espera 1 minuto entre marcas' });
      }
      const hoy = await ultima(db, codigo, true);
      const tipo = hoy?.tipo === 'entrada' ? 'salida' : 'entrada';
      const clasifica = await clasificacionLista(db);
      let turno = null, estado = null;
      // Solo la primera entrada del día se evalúa (si ya hubo una evaluada o una falta automática, no se repite).
      if (clasifica && tipo === 'entrada' && seEvalua(codigo, p)) {
        const evaluada = (await db.query(`SELECT 1 FROM webcobro.asistencias WHERE codigo = $1 AND tipo = 'entrada'
          AND estado IS NOT NULL AND ${delDia('creado_en')} LIMIT 1`, [codigo])).rowCount > 0;
        if (!evaluada) {
          turno = await turnoDe(db, codigo, p);
          estado = clasificarAsistencia(reloj, turno);
        }
      }
      const resultado = clasifica
        ? await db.query(`INSERT INTO webcobro.asistencias (codigo, nombre, tipo, estado, referencia)
          VALUES ($1, $2, $3, $4, $5) RETURNING *`, [codigo, p.nombre, tipo, estado, turno?.horaInicio ?? null])
        : await db.query(`INSERT INTO webcobro.asistencias (codigo, nombre, tipo)
          VALUES ($1, $2, $3) RETURNING *`, [codigo, p.nombre, tipo]);
      if (codigo.startsWith('CLI-')) {
        await require('./expedienteCliente').registrarEvento(db, {
          clienteId: Number(codigo.slice(4)), tipo: tipo === 'entrada' ? 'acceso_entrada' : 'acceso_salida', origen: 'checador',
          descripcion: `${tipo === 'entrada' ? 'Entrada' : 'Salida'} en el checador`, datos: { asistenciaId: resultado.rows[0].id },
        });
      }
      await db.query('COMMIT');
      res.json({ ...serializar(resultado.rows[0]), horaInicio: turno ? new Date(turno.horaInicio).toISOString() : null });
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    finally { db.release(); }
  }));

  /** Registra la falta de quien ya pasó su hora de falta sin checar entrada hoy. */
  async function faltaSiNoCheco(codigo, nombre, turno) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`asistencia:${codigo}`]);
      const r = await db.query(`INSERT INTO webcobro.asistencias (codigo, nombre, tipo, estado, automatica, referencia)
        SELECT $1, $2, 'entrada', 'inasistencia', true, $3::timestamptz
        WHERE CURRENT_TIMESTAMP >= $3::timestamptz + $4::integer * interval '1 minute'
        AND NOT EXISTS (SELECT 1 FROM webcobro.asistencias WHERE codigo = $1
          AND ${delDia('creado_en')} AND (tipo = 'entrada' OR automatica))`,
      [codigo, nombre, turno.horaInicio, turno.faltaMinutos]);
      await db.query('COMMIT');
      return r.rowCount;
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    finally { db.release(); }
  }

  // Cada minuto: faltas automáticas del personal (y de los empleados anteriores si están habilitadas).
  async function registrarInasistencias() {
    if (!await clasificacionLista()) return 0;
    let total = 0;
    const personal = app.locals.personalChecador ? await app.locals.personalChecador() : [];
    for (const u of personal) {
      const turno = await turnoPersonal(pool, u);
      if (turno) total += await faltaSiNoCheco(`USR-${String(u.id).toUpperCase()}`, u.nombre, turno);
    }
    if (faltasEmpleadosAnteriores) {
      const empleados = await pool.query('SELECT DISTINCT t.codigo, e.nombre FROM webcobro.turnos t JOIN webcobro.empleados e ON e.codigo = t.codigo WHERE t.activo');
      for (const e of empleados.rows) {
        const turno = await turnoAnterior(pool, e.codigo);
        if (turno) total += await faltaSiNoCheco(e.codigo, e.nombre, turno);
      }
    }
    return total;
  }
  return { registrarInasistencias };
}

module.exports = { clasificarAsistencia, montarAsistencia, TOLERANCIAS };
