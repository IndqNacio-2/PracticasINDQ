// Backend de la aplicación web de cobro (front desk).
//
// Antes guardaba todo en arreglos en memoria; ahora usa el PostgreSQL
// compartido de la carpeta de punto de venta, dentro del esquema webcobro.
// Los campos de las respuestas se mantienen igual que antes (client, class,
// time, status, price) para que las pantallas sigan funcionando sin cambios.
require('dotenv/config');
// Zona horaria del gimnasio: La Paz, BCS (America/Mazatlan, UTC-7). Node la usa para
// "hoy" y las horas; cada conexión a PostgreSQL, para CURRENT_DATE y los ::date.
process.env.REPORTES_TZ ||= 'America/Mazatlan';
process.env.TZ = process.env.REPORTES_TZ;

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const { imprimirTicket } = require('./ticketService');
const flujoReservas = require('./reservasFlujo');
const { esCorreoValido, esNombreValido, esTelefonoValido } = require('./validacionCliente');
const { normalizarSalud } = require('./saludCliente');
const { normalizarCodigoCliente } = require('./codigoCliente');
const { normalizarMenor } = require('./menoresCliente');

// Copias de documentos del menor (acta, INE del tutor, CURP, credencial escolar). La columna se
// agrega con db/documentos-menor.sql; mientras no exista, se ignoran sin romper el registro.
const DOCUMENTOS_MENOR = ['actaNacimiento', 'ineTutor', 'curpMenor', 'credencialEscolar'];
let columnaDocumentos = null;
const hayColumnaDocumentos = async () => {
  if (columnaDocumentos === null) {
    columnaDocumentos = (await pool.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'webcobro' AND table_name = 'clientes' AND column_name = 'documentos_menor'`)).rowCount > 0;
  }
  return columnaDocumentos;
};
const normalizarDocumentos = (valor) => {
  if (valor === undefined) return undefined;
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) throw new Error('Los documentos del menor no son válidos.');
  return Object.fromEntries(DOCUMENTOS_MENOR.map((k) => [k, valor[k] === true]));
};
const { accesoClientes, accesoReservasCobros } = require('./permisosPersonal');
const membresiasService = require('./membresiasService');
const cortesias = require('./cortesiasService');

const app = express();

app.use(cors()); //permite que react hable con este backend
app.use(express.json());
app.use('/api/clientes', accesoClientes);
// El vendedor consulta y registra clientes, pero no los modifica ni da de baja (administrador y recepción sí).
app.use('/api/clientes', (req, res, next) => (req.personal?.rol === 'vendedor' && ['PATCH', 'PUT', 'DELETE'].includes(req.method)
  ? res.status(403).json({ error: 'El punto de venta solo puede consultar y registrar clientes. Pide a recepción o a un administrador que haga el cambio.' }) : next()));
app.use(['/api/reservas', '/api/cobros', '/api/kpis'], accesoReservasCobros);

// El panel administrativo se sirve por este mismo gateway (monto /admin/api) en
// el mismo puerto 3000 que este backend de cobro, por lo que la llamada es
// interna y no atraviesa el navegador. Cada POST /api/reservas consulta estos
// horarios para garantizar que la clase + hora elegida existe de verdad.
const ADMIN_API = process.env.ADMIN_API_URL ?? 'http://127.0.0.1:3000/admin/api';

// Conexion con PostgreSQL /////////////////////////////////////
const pool = new Pool({
  options: `-c timezone=${process.env.REPORTES_TZ.replace(/'/g, '')}`,
  host: process.env.POSTGRES_HOST,
  port: Number(process.env.POSTGRES_PORT),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});

// Si una conexion inactiva del pool falla, se avisa en consola.
pool.on('error', (error) => {
  console.error('Error inesperado en el pool de PostgreSQL:', error.message);
});

membresiasService.registrarRutas(app, pool, ADMIN_API);
cortesias.registrarRutas(app, pool);

// Bitacora de consultas: imprime cada SQL con la hora que llega a PostgreSQL,
// para que la terminal del backend muestre los SELECT, INSERT, UPDATE y
// DELETE que se ejecutan al usar la aplicacion.
const consultaOriginal = pool.query.bind(pool);
pool.query = (texto, parametros) => {
  if (typeof texto === 'string') {
    const sql = texto.replace(/\s+/g, ' ').trim();
    const hora = new Date().toLocaleTimeString('es-MX');
    const datos = parametros && parametros.length && !/webcobro\.clientes/i.test(texto)
      ? ` -- datos: ${JSON.stringify(parametros)}`
      : '';
    console.log(`[SQL ${hora}] ${sql}${datos}`);
  }
  return consultaOriginal(texto, parametros);
};

// ===================================================================
// Reglas de reservaciones (Release 1.2.0)
// ===================================================================

// Anticipación mínima para cancelar: hasta 24 horas antes de que inicie la
// clase. Cancelar no genera reembolso.
const VENTANA_CANCELACION_HORAS = 24;
// Estados que ya no apartan lugar ni cuentan como reservación activa.
const ESTADOS_INACTIVOS = ['cancelado', 'no_asistio'];

// Columnas de una reservación con los nombres que usan las pantallas.
const COLUMNAS_RESERVA = `id, cliente AS client, tipo AS type, clase AS class,
  membresia_compra_id AS "membresiaCompraId", clase_id AS "claseId",
  cliente_id AS "clienteId", estado_pago AS "paymentStatus", hora_fin AS "horaFin",
  CASE WHEN estado IN ('asistido', 'no_asistio') THEN estado ELSE 'pendiente' END AS "attendanceStatus",
  hora AS time, estado AS status, precio::float8 AS price, fecha,
  horario_id AS "horarioId", estado_cupo AS "capacityStatus", codigo, origen,
  reagendada, fecha_original AS "fechaOriginal", hora_original AS "horaOriginal",
  creado_en AS "creadoEn", confirmada_cliente_en AS "confirmadaClienteEn",
  invitado_por AS "invitadoPor", invitacion_compra_id AS "invitacionCompraId",
  (SELECT a.nombre FROM webcobro.clientes a WHERE a.id = invitado_por) AS "invitadoPorNombre",
  cortesia_id AS "cortesiaId", (SELECT ct.codigo FROM webcobro.cortesias ct WHERE ct.id = cortesia_id) AS "cortesiaCodigo"`;

// Confirmación del cliente desde la app: se abre 24 h antes y se cierra 10 min antes de la clase.
const CONFIRMAR_DESDE_HORAS = 24;
const CONFIRMAR_HASTA_MIN = 10;

const dosDigitos = (n) => String(n).padStart(2, '0');

// 'YYYY-MM-DD HH:MM' en hora local, comparable como texto con fecha || ' ' || hora.
const marcaLocal = (d) =>
  `${d.getFullYear()}-${dosDigitos(d.getMonth() + 1)}-${dosDigitos(d.getDate())} ${dosDigitos(d.getHours())}:${dosDigitos(d.getMinutes())}`;

// Fecha/hora de inicio de la clase (hora local) o null si la reserva no tiene fecha.
const inicioDeClase = (fecha, hora) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '') || !/^\d{2}:\d{2}$/.test(hora || '')) return null;
  const [anio, mes, dia] = fecha.split('-').map(Number);
  const [h, m] = hora.split(':').map(Number);
  const inicio = new Date(anio, mes - 1, dia, h, m);
  return inicio.getFullYear() === anio && inicio.getMonth() === mes - 1 && inicio.getDate() === dia
    && h <= 23 && m <= 59 ? inicio : null;
};

const MOTIVO_POR_ESTADO = {
  asistido: 'El cliente ya asistió a esta clase.',
  no_asistio: 'El cliente no asistió a su clase: no tiene reembolso y no se puede reagendar.',
  cancelado: 'La reservación ya está cancelada.',
};

/*
 * Decide si una reservación (con los nombres de COLUMNAS_RESERVA) se puede
 * cancelar o reagendar en este momento. Devuelve el motivo cuando no se puede,
 * o null cuando sí. Es la misma regla para recepción y para la app móvil.
 */
const reglasDeReserva = (r, ahora = new Date()) => {
  const inicio = inicioDeClase(r.fecha, r.time);
  const yaInicio = inicio ? inicio.getTime() <= ahora.getTime() : false;
  // Se puede cancelar hasta 24 horas ANTES de que inicie la clase.
  const cancelableHasta = inicio
    ? new Date(inicio.getTime() - VENTANA_CANCELACION_HORAS * 3600 * 1000)
    : null;
  const motivoEstado = MOTIVO_POR_ESTADO[r.status] ?? null;

  let motivoNoCancelar = motivoEstado;
  if (!motivoNoCancelar && yaInicio) {
    motivoNoCancelar = 'La clase ya comenzó, ya no se puede cancelar.';
  }
  // La lista de espera no aparta lugar: se puede abandonar en cualquier momento.
  if (!motivoNoCancelar && r.capacityStatus !== 'espera' && cancelableHasta
      && ahora.getTime() > cancelableHasta.getTime()) {
    motivoNoCancelar = `Ya no se puede cancelar: faltan menos de ${VENTANA_CANCELACION_HORAS} horas para la clase (se podía hasta el ${cancelableHasta.toLocaleString('es-MX')}).`;
  }

  let motivoNoReagendar = motivoEstado;
  if (!motivoNoReagendar && r.reagendada) {
    motivoNoReagendar = 'Esta reservación ya se reagendó una vez; solo se permite reagendar una vez.';
  }
  if (!motivoNoReagendar && yaInicio) {
    motivoNoReagendar = 'La clase ya comenzó, ya no se puede reagendar.';
  }

  // El cliente confirma desde la app que sí va a asistir.
  let motivoNoConfirmar = motivoEstado;
  const confirmableDesde = inicio ? new Date(inicio.getTime() - CONFIRMAR_DESDE_HORAS * 3600 * 1000) : null;
  const confirmableHasta = inicio ? new Date(inicio.getTime() - CONFIRMAR_HASTA_MIN * 60 * 1000) : null;
  if (!motivoNoConfirmar && r.confirmadaClienteEn) motivoNoConfirmar = 'Ya confirmaste tu asistencia a esta clase.';
  if (!motivoNoConfirmar && r.capacityStatus === 'espera') motivoNoConfirmar = 'Sigues en lista de espera: podrás confirmar cuando se libere un lugar.';
  if (!motivoNoConfirmar && !inicio) motivoNoConfirmar = 'La reservación no tiene fecha de clase.';
  if (!motivoNoConfirmar && ahora.getTime() < confirmableDesde.getTime()) {
    motivoNoConfirmar = `Podrás confirmar tu asistencia ${CONFIRMAR_DESDE_HORAS} horas antes de la clase.`;
  }
  if (!motivoNoConfirmar && ahora.getTime() > confirmableHasta.getTime()) {
    motivoNoConfirmar = `La confirmación cierra ${CONFIRMAR_HASTA_MIN} minutos antes de la clase.`;
  }

  return {
    motivoNoCancelar,
    motivoNoReagendar,
    motivoNoConfirmar,
    cancelableHasta: cancelableHasta ? cancelableHasta.toISOString() : null,
    confirmableDesde: confirmableDesde ? confirmableDesde.toISOString() : null,
    confirmableHasta: confirmableHasta ? confirmableHasta.toISOString() : null,
  };
};

// Agrega a la reservación las banderas que usan recepción y la app móvil.
const decorarReserva = (r) => {
  if (!r) return r;
  const reglas = reglasDeReserva(r);
  return {
    ...r,
    puedeCancelar: !reglas.motivoNoCancelar,
    puedeReagendar: !reglas.motivoNoReagendar,
    motivoNoCancelar: reglas.motivoNoCancelar,
    motivoNoReagendar: reglas.motivoNoReagendar,
    cancelableHasta: reglas.cancelableHasta,
    asistenciaConfirmadaCliente: Boolean(r.confirmadaClienteEn),
    puedeConfirmar: !reglas.motivoNoConfirmar,
    motivoNoConfirmar: reglas.motivoNoConfirmar,
    confirmableDesde: reglas.confirmableDesde,
    confirmableHasta: reglas.confirmableHasta,
  };
};

/*
 * Inasistencia: toda reservación confirmada que sigue 'pendiente' cuando ya
 * pasó el inicio de su clase (más la tolerancia) se marca 'no_asistio'. El
 * cliente nunca llegó a recepción, así que no hay reembolso ni reagenda.
 * Las reservas pagadas no se tocan: pagar en recepción implica que llegó.
 */
// El castigo de la app necesita la columna bloqueo_app (db/recepcion-app.sql). Se activa al
// aplicar el esquema al arrancar; si la migración no se pudo aplicar, solo se marcan inasistencias.
let columnaBloqueo = false;
const marcarInasistencias = async (db = pool) => {
  return flujoReservas.marcarInasistencias(db, new Date(), columnaBloqueo);
};

// PQ: reserva cubierta por paquete; NU: reserva sin cobertura. CLI no cambia.
const { normalizarCodigoReserva, generarCodigoReserva } = require('./codigosReserva');
const expediente = require('./expedienteCliente');

/*
 * Busca en administrativa el horario activo de una fecha (por id o por
 * clase + hora) y la clase a la que pertenece (precio y capacidad).
 */
const buscarHorarioActivo = async (fecha, { horarioId, clase, time }) => {
  const [resHorarios, resClases] = await Promise.all([
    fetch(`${ADMIN_API}/horarios?fecha=${encodeURIComponent(fecha)}&estatus=activo`, { signal: AbortSignal.timeout(10000) }),
    fetch(`${ADMIN_API}/clases`, { signal: AbortSignal.timeout(10000) }),
  ]);
  if (!resHorarios.ok) throw new Error(`horarios HTTP ${resHorarios.status}`);
  if (!resClases.ok) throw new Error(`clases HTTP ${resClases.status}`);

  const horarios = await resHorarios.json();
  const clases = await resClases.json();

  const horario = Array.isArray(horarios)
    ? horarios.find((h) =>
        typeof horarioId === 'string' && horarioId
          ? h.idHorario === horarioId
          : h.nombreClase === clase && h.horaInicio === time
      ) ?? null
    : null;
  const claseReal = horario && Array.isArray(clases)
    ? clases.find((c) => c.idClase === horario.idClase) ?? null
    : null;
  if (!horario || !claseReal || claseReal.estatus !== 'activo'
      || horario.estatus !== 'activo' || horario.visibleReservas === false || horario.fecha !== fecha
      || !Number.isInteger(horario.capacidadTotal) || horario.capacidadTotal <= 0
      || !inicioDeClase(fecha, horario.horaInicio) || !inicioDeClase(fecha, horario.horaFin)
      || horario.horaFin <= horario.horaInicio) return { horario: null, clase: null };
  // Consulta directa, sin autenticar como usuario ni exponer el listado de empleados.
  const referencia = await fetch(`${ADMIN_API}/horarios/${encodeURIComponent(horario.idHorario)}/validacion`, { signal: AbortSignal.timeout(10000) });
  if (referencia.status === 404 || referencia.status === 409 || referencia.status === 400) return { horario: null, clase: null };
  if (!referencia.ok) throw new Error('No se pudo validar el entrenador de la sesión.');
  return { horario, clase: claseReal };
};

// Al liberarse un lugar confirmado, sube a la primera persona en lista de espera.
const promoverListaEspera = async (conexion, horarioId) => (
  await conexion.query(
    `UPDATE webcobro.reservas
        SET estado_cupo = 'confirmada'
      WHERE id = (
        SELECT id FROM webcobro.reservas
         WHERE horario_id = $1 AND estado_cupo = 'espera'
           AND estado NOT IN ('cancelado', 'no_asistio')
         ORDER BY id
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING ${COLUMNAS_RESERVA}`,
    [horarioId],
  )
).rows[0] ?? null;

//Modulo para recepcion y cobro

//GET para las reservas
app.get('/api/reservas', async (req, res) => {
  // Antes de listar se marcan las inasistencias de las clases que ya pasaron.
  await marcarInasistencias();
  const resultado = await pool.query(
    `SELECT ${COLUMNAS_RESERVA}
       FROM webcobro.reservas
      ORDER BY id`,
  );
  res.json(resultado.rows.map(decorarReserva));
});

/*
 * GET por código de reserva. Lo usa recepción para cobrar las reservaciones
 * hechas desde la app móvil cuando el cliente da su código (RSV-XXXXXX o solo
 * los 6 caracteres).
 */
app.get('/api/reservas/codigo/:codigo', async (req, res) => {
  const codigo = normalizarCodigoReserva(req.params.codigo);
  if (!codigo) {
    return res.status(400).json({ error: 'Código inválido. Usa NU-XXXXX, PQ-XXXXX, CO-XXXXX, IN-XXXXX o un código histórico RSV-XXXXXX.' });
  }
  await marcarInasistencias();
  const reserva = (
    await pool.query(`SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE codigo = $1 OR codigo_anterior = $1`, [codigo])
  ).rows[0];
  if (!reserva) {
    return res.status(404).json({ error: `No existe una reservación con el código ${codigo}.` });
  }
  res.json(decorarReserva(reserva));
});

//POST para registrar una reservacion nueva (socio registrado o visitante)
const crearReserva = async (req, res) => {
  // 'price' NO se usa: el precio lo calcula el servidor con la tarifa de la
  // clase (ver validacion 7). Solo se aceptan 'client', 'type', 'class',
  // 'time', 'fecha', 'horarioId' y 'origen' ('recepcion' o 'app').
  const { client, type, class: clase, time, fecha, horarioId, clienteId } = req.body ?? {};
  const origen = req.body?.origen === undefined ? 'recepcion' : req.body.origen;
  if (origen !== 'recepcion' && origen !== 'app') {
    return res.status(400).json({ error: "El origen debe ser 'recepcion' o 'app'." });
  }
  // Opcionales: invitadoPor (id del socio que invita con su membresía) o cortesia (CT-XXXXXX).
  // En ambos casos la reservación es de un cliente registrado y no tiene costo.
  const invitadoPor = req.body?.invitadoPor === undefined || req.body?.invitadoPor === null ? null : Number(req.body.invitadoPor);
  const codigoCortesia = req.body?.cortesia === undefined || req.body?.cortesia === null || req.body?.cortesia === ''
    ? null : cortesias.normalizarCodigo(req.body.cortesia);
  if (invitadoPor !== null && (!Number.isSafeInteger(invitadoPor) || invitadoPor <= 0)) {
    return res.status(400).json({ error: 'El socio que invita no es válido.' });
  }
  if (req.body?.cortesia && !codigoCortesia) {
    return res.status(400).json({ error: 'El código de cortesía debe tener el formato CT-XXXXXX.' });
  }
  if ((invitadoPor !== null || codigoCortesia) && type !== 'cliente') {
    return res.status(400).json({ error: 'Los invitados y las cortesías se registran como clientes: primero da de alta a la persona.' });
  }
  if (invitadoPor !== null && codigoCortesia) {
    return res.status(400).json({ error: 'Usa una invitación o una cortesía, no las dos.' });
  }
  if (invitadoPor !== null && invitadoPor === Number(clienteId)) {
    return res.status(400).json({ error: 'El socio no puede invitarse a sí mismo.' });
  }

  //validacion 1 el nombre del cliente es obligatorio
  if (typeof client !== 'string' || client.trim().length < 3) {
    return res.status(400).json({ error: 'El nombre del cliente es obligatorio.' });
  }

  //validacion 2 solo los clientes registrados pueden reservar. Las reservas de
  //visitante anteriores se conservan en el historial, pero ya no se crean nuevas.
  if (type !== 'cliente') {
    return res.status(400).json({ error: 'Solo los clientes registrados pueden reservar. Registra primero a la persona en Clientes.' });
  }

  //validacion 3 el nombre de la clase es obligatorio. Ya NO se valida contra
  //webcobro.clases: las clases se registran en el modulo administrativo
  //(MongoDB) y el frontend envia el nombre de la clase elegida alli.
  if (typeof clase !== 'string' || clase.trim().length === 0) {
    return res.status(400).json({ error: 'La clase es obligatoria.' });
  }

  //validacion 4 la hora (HH:MM) y la fecha (YYYY-MM-DD) son obligatorias y
  //no pueden estar en el pasado. La fecha coincide con un horario real de
  //administrativa; no se puede inventar una fecha.
  if (typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'El horario no es valido.' });
  }
  const [horas, minutos] = time.split(':').map(Number);
  if (horas > 23 || minutos > 59) return res.status(400).json({ error: 'El horario debe estar entre 00:00 y 23:59.' });

  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    return res.status(400).json({ error: 'La fecha es obligatoria (YYYY-MM-DD).' });
  }
  const [anio, mes, dia] = fecha.split('-').map(Number);
  const fechaObj = new Date(anio, mes - 1, dia);
  if (fechaObj.getFullYear() !== anio || fechaObj.getMonth() !== mes - 1 || fechaObj.getDate() !== dia) {
    return res.status(400).json({ error: 'La fecha no es valida.' });
  }
  const ahora = new Date();
  const fechaHoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
  if (fechaObj.getTime() < fechaHoy.getTime()) {
    return res.status(400).json({ error: 'La fecha no puede ser anterior a hoy.' });
  }
  if (fechaObj.getTime() === fechaHoy.getTime()) {
    const claseHoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), horas, minutos);
    if (claseHoy.getTime() < ahora.getTime()) {
      return res.status(409).json({ error: `La clase de las ${time} ya paso, elige otro horario.` });
    }
  }

  //validacion 6 el horario real: la clase + hora deben coincidir exactamente
  //con un horario activo de administracion para esa fecha. Si no existe
  //ningun horario para esa fila, la reservacion no se acepta.
  let horarioActivo = null;
  let claseReal = null;
  try {
    // Los horarios dicen en que clase y salon se da la sesion y cuantas
    // plazas tiene; la clase del horario es la que manda: el precio y la
    // capacidad salen de ella, no de lo que mande el navegador.
    const encontrado = await buscarHorarioActivo(fecha, { horarioId, clase: clase.trim(), time });
    horarioActivo = encontrado.horario;
    claseReal = encontrado.clase;
  } catch (err) {
    console.error('No se pudieron validar los horarios de administrativa:', err);
    return res.status(500).json({ error: 'No se pudieron validar los horarios disponibles.' });
  }
  if (!horarioActivo) {
    return res.status(409).json({
      error: `No hay un horario activo de "${clase.trim()}" a las ${time} el ${fecha}. Elige un horario disponible en el modulo Horarios.`,
    });
  }
  if (horarioActivo.nombreClase !== clase.trim() || horarioActivo.horaInicio !== time) {
    return res.status(409).json({ error: 'La sesión seleccionada ya no coincide con la clase y hora enviadas.' });
  }
  if (!claseReal) {
    return res.status(409).json({
      error: `La clase "${clase.trim()}" del horario del ${fecha} ya no existe en el modulo Clases.`,
    });
  }

  //validacion 7 membresia del socio. Si es "cliente" se busca en
  //webcobro.clientes para validar que este activo y vigente y definir si es
  //Premium (no paga). El precio se define AQUI en el servidor, con la tarifa
  //de la clase del catalogo de administrativa; NO se confia en el que manda
  //el navegador. El visitante siempre paga la tarifa.
  const monto = Number(claseReal.precio ?? 0);
  if (!Number.isFinite(monto) || monto < 0) {
    return res.status(409).json({
      error: `La clase "${clase.trim()}" no tiene un precio valido. Corrigela en el modulo Clases.`,
    });
  }

  let precioFinal = monto;
  let clienteNombre = client.trim();
  if (type === 'cliente') {
    if (!Number.isSafeInteger(clienteId) || clienteId <= 0) {
      return res.status(400).json({ error: 'Selecciona un socio por su ID.' });
    }
    const socio = (
      await pool.query(
        `SELECT nombre, membresia, activo, to_char(vigencia_hasta, 'YYYY-MM-DD') AS vigencia
           FROM webcobro.clientes WHERE id = $1`,
        [clienteId],
      )
    ).rows[0];

    if (!socio) return res.status(404).json({ error: 'El socio seleccionado no existe.' });
    clienteNombre = socio.nombre;
    const inactivo = socio ? socio.activo === false : false;
    const vencida = socio?.vigencia ? socio.vigencia < fecha : false;

    if (inactivo) {
      return res.status(409).json({ error: `El socio "${client.trim()}" esta inactivo. Registralo como visitante para continuar.` });
    }
    if (vencida && !(await pool.query('SELECT 1 FROM webcobro.membresias_compras WHERE cliente_id = $1 LIMIT 1', [clienteId])).rowCount) {
      return res.status(409).json({ error: `La membresia de "${client.trim()}" esta vencida. Registralo como visitante para continuar.` });
    }

    // Premium vigente y activo: no paga. El resto paga la tarifa de la clase.
    // La reserva se crea "pendiente" y se cobra después en el punto de venta con su código;
    // la cobertura por membresía se revisa más abajo, ya dentro de la transacción.
    precioFinal = socio && socio.membresia === 'Premium' ? 0 : monto;
  } else {
    // Visitante: paga la tarifa en el punto de venta.
    precioFinal = monto;
  }

  const capacidadTotal = Number(horarioActivo.capacidadTotal || 0);
  const idHorario = horarioActivo.idHorario;
  const listaEsperaHabilitada = horarioActivo.listaEsperaHabilitada === true;
  const LIMITE_RESERVAS = 3;
  const conexion = await pool.connect();
  try {
    await conexion.query('BEGIN');
    await conexion.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      type === 'cliente' ? `webcobro-cliente-${clienteId}` : `webcobro-visitante-${clienteNombre}`,
    ]);
    if (type === 'cliente') {
      const socioActual = (await conexion.query(
        `SELECT nombre, activo, membresia, to_char(vigencia_hasta, 'YYYY-MM-DD') AS vigencia,
                COALESCE((to_jsonb(clientes)->'bloqueo_app'->>'activo')::boolean, FALSE) AS bloqueado
           FROM webcobro.clientes WHERE id = $1 FOR SHARE`, [clienteId],
      )).rows[0];
      if (!socioActual || !socioActual.activo) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: 'El socio ya no esta disponible o vigente para la fecha de la sesion.' });
      }
      clienteNombre = socioActual.nombre;
      // Castigo por inasistencia: quien no asistió ni canceló no puede reservar desde la app
      // hasta que recepción lo valide. En recepción sí se le puede reservar.
      if (origen === 'app' && socioActual.bloqueado) {
        await conexion.query('ROLLBACK');
        return res.status(403).json({ error: 'No asististe a una clase reservada y no la cancelaste. Acude a recepción para que validen tu cuenta y puedas volver a reservar desde la app.' });
      }
      const tieneCompras = (await conexion.query('SELECT 1 FROM webcobro.membresias_compras WHERE cliente_id = $1 LIMIT 1', [clienteId])).rowCount > 0;
      if (!tieneCompras && socioActual.vigencia && socioActual.vigencia < fecha) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: 'La membresía histórica no está vigente para esta sesión.' });
      }
      // Premium solo conserva compatibilidad para socios aún no migrados.
      precioFinal = !tieneCompras && socioActual.membresia === 'Premium' ? 0 : monto;
      const sinConciliar = await conexion.query(
        `SELECT 1 FROM webcobro.reservas WHERE tipo = 'cliente' AND cliente_id IS NULL
          AND cliente = $1 AND estado IN ('pendiente', 'pagado')
          AND fecha <> '' AND (fecha || ' ' || hora) > $2 LIMIT 1`,
        [clienteNombre, marcaLocal(new Date())],
      );
      if (sinConciliar.rowCount) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: 'Hay reservas antiguas con este nombre sin ID. Concilialas antes de crear otras para evitar limites incorrectos.' });
      }
    }
    // Un bloqueo por sesión serializa la revisión del último lugar y el INSERT.
    await conexion.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`webcobro-horario-${idHorario}`]);

    const duplicada = Number((await conexion.query(
      `SELECT COUNT(*) AS n FROM webcobro.reservas
        WHERE ((cliente_id = $6) OR ($6::integer IS NULL AND tipo = 'visitante' AND cliente = $1)) AND estado NOT IN ('cancelado', 'no_asistio')
          AND (horario_id = $2 OR (horario_id = '' AND clase = $3 AND fecha = $4 AND hora = $5))`,
      [clienteNombre, idHorario, clase.trim(), fecha, time, type === 'cliente' ? clienteId : null],
    )).rows[0].n);
    if (duplicada > 0) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: `"${client.trim()}" ya reservo esta sesión de "${clase.trim()}".` });
    }

    const activas = Number((await conexion.query(
      `SELECT COUNT(*) AS n FROM webcobro.reservas
        WHERE ((cliente_id = $2) OR ($2::integer IS NULL AND tipo = 'visitante' AND cliente = $1))
          AND estado IN ('pendiente', 'pagado') AND fecha <> '' AND (fecha || ' ' || hora) > $3`,
      [clienteNombre, type === 'cliente' ? clienteId : null, marcaLocal(new Date())],
    )).rows[0].n);
    if (activas >= LIMITE_RESERVAS) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: `"${client.trim()}" ya tiene ${LIMITE_RESERVAS} reservaciones activas. Cancela una para crear otra.` });
    }

    const confirmadas = Number((await conexion.query(
      `SELECT COUNT(*) AS n FROM webcobro.reservas
        WHERE estado_cupo = 'confirmada' AND estado NOT IN ('cancelado', 'no_asistio')
          AND (horario_id = $1 OR (horario_id = '' AND clase = $2 AND fecha = $3 AND hora = $4))`,
      [idHorario, clase.trim(), fecha, time],
    )).rows[0].n);
    const cupoLleno = capacidadTotal > 0 && confirmadas >= capacidadTotal;
    if (cupoLleno && !listaEsperaHabilitada) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: `La clase "${clase.trim()}" a las ${time} no tiene cupo disponible y no admite lista de espera.` });
    }

    const estadoCupo = cupoLleno ? 'espera' : 'confirmada';

    // Invitado: gasta una invitación del mes de la membresía del anfitrión (no sus entradas).
    let invitacion = null;
    if (invitadoPor !== null) {
      const anfitrion = (await conexion.query(
        `SELECT nombre, activo, COALESCE((to_jsonb(clientes)->'bloqueo_app'->>'activo')::boolean, FALSE) AS bloqueado
           FROM webcobro.clientes WHERE id = $1 FOR SHARE`, [invitadoPor])).rows[0];
      if (!anfitrion || !anfitrion.activo) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: 'El socio que invita no existe o está inactivo.' });
      }
      if (origen === 'app' && anfitrion.bloqueado) {
        await conexion.query('ROLLBACK');
        return res.status(403).json({ error: 'No asististe a una clase reservada y no la cancelaste. Acude a recepción para que validen tu cuenta y puedas volver a reservar desde la app.' });
      }
      invitacion = await membresiasService.buscarInvitacion(conexion, invitadoPor, claseReal.idClase, fecha);
      if (!invitacion) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: `${anfitrion.nombre} no tiene invitaciones disponibles para esta clase en ese mes. Su membresía debe permitir invitados, estar vigente ese día e incluir la clase.` });
      }
    }

    // Cortesía: una clase gratis, un solo uso y con vigencia.
    let cortesia = null;
    if (codigoCortesia) {
      cortesia = (await conexion.query(`SELECT id, codigo, estado, to_char(vigente_desde, 'YYYY-MM-DD') AS desde,
          to_char(vigente_hasta, 'YYYY-MM-DD') AS hasta FROM webcobro.cortesias WHERE codigo = $1 FOR UPDATE`, [codigoCortesia])).rows[0] ?? null;
      const motivo = cortesias.motivoNoUsable(cortesia, marcaLocal(new Date()).slice(0, 10), fecha);
      if (motivo) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: motivo });
      }
    }

    const cobertura = type === 'cliente' && !invitacion && !cortesia
      ? await membresiasService.buscarCobertura(conexion, clienteId, claseReal.idClase, fecha) : null;
    if (cobertura || invitacion || cortesia) precioFinal = 0;
    // Código de reserva que el cliente presenta en recepción para pagar.
    const codigo = await generarCodigoReserva(conexion, cortesia ? 'CO' : invitacion ? 'IN' : cobertura ? 'PQ' : 'NU');
    let nueva = (await conexion.query(
      `INSERT INTO webcobro.reservas
         (cliente, tipo, clase, hora, estado, precio, fecha, horario_id, estado_cupo, codigo, origen, cliente_id, hora_fin)
       VALUES ($1, $2, $3, $4, 'pendiente', $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING ${COLUMNAS_RESERVA}`,
      [clienteNombre, type, clase.trim(), time, precioFinal, fecha, idHorario, estadoCupo, codigo, origen, type === 'cliente' ? clienteId : null, horarioActivo.horaFin],
    )).rows[0];

    if (cobertura) {
      nueva = (await conexion.query(`UPDATE webcobro.reservas
        SET membresia_compra_id = $2, clase_id = $3, estado_pago = 'pagado', estado = 'pagado'
        WHERE id = $1 RETURNING ${COLUMNAS_RESERVA}`, [nueva.id, cobertura.id, claseReal.idClase])).rows[0];
    }
    if (invitacion) {
      nueva = (await conexion.query(`UPDATE webcobro.reservas
        SET invitado_por = $2, invitacion_compra_id = $3, clase_id = $4, estado_pago = 'pagado', estado = 'pagado'
        WHERE id = $1 RETURNING ${COLUMNAS_RESERVA}`, [nueva.id, invitadoPor, invitacion.compra.id, claseReal.idClase])).rows[0];
    }
    if (cortesia) {
      await conexion.query(`UPDATE webcobro.cortesias SET estado = 'usada', reserva_id = $2, cliente_id = $3, usada_en = NOW()
        WHERE id = $1`, [cortesia.id, nueva.id, clienteId]);
      nueva = (await conexion.query(`UPDATE webcobro.reservas
        SET cortesia_id = $2, clase_id = $3, estado_pago = 'pagado', estado = 'pagado'
        WHERE id = $1 RETURNING ${COLUMNAS_RESERVA}`, [nueva.id, cortesia.id, claseReal.idClase])).rows[0];
    }

    await expediente.registrarEvento(conexion, {
      clienteId: nueva.clienteId, tipo: 'reserva_creada', referencia: nueva.codigo, origen, usuario: req.personal?.id ?? null,
      descripcion: `Reservó ${expediente.describirReserva(nueva)}${invitacion ? ` como invitado de ${nueva.invitadoPorNombre}` : cortesia ? ` con la cortesía ${cortesia.codigo}` : cobertura ? ' con su membresía' : ''}${estadoCupo === 'espera' ? ' (lista de espera)' : ''}`,
      monto: nueva.price, datos: { reservaId: nueva.id, horarioId: nueva.horarioId, cupo: estadoCupo, invitadoPor: invitadoPor ?? null, cortesia: cortesia?.codigo ?? null },
    });
    await conexion.query('COMMIT');
    const detalle = invitacion
      ? ` Invitación de ${nueva.invitadoPorNombre}: le quedan ${invitacion.disponibles - 1} este mes.`
      : cortesia ? ` Cortesía ${cortesia.codigo} aplicada: la clase no tiene costo.` : '';
    res.status(201).json({
      mensaje: (estadoCupo === 'espera'
        ? `Sesión llena: cliente agregado a la lista de espera. Código: ${codigo}.`
        : `Reservación confirmada. Código: ${codigo}.`) + detalle,
      reservacion: decorarReserva(nueva),
    });
  } catch (error) {
    await conexion.query('ROLLBACK');
    console.error('No se pudo registrar la reservación:', error);
    res.status(500).json({ error: 'No se pudo registrar la reservación.' });
  } finally {
    conexion.release();
  }
};
app.post('/api/reservas', crearReserva);
//GET para clientes para llenar tabla del dashboard
app.get('/api/clientes', async (req, res) => {
  const resultado = await pool.query(
    `SELECT id, nombre, membresia, telefono, correo, activo, enfermedades, lesiones,
             to_char(fecha_nacimiento, 'YYYY-MM-DD') AS "fechaNacimiento",
             nombre_tutor AS "nombreTutor", clave_elector_tutor AS "claveElectorTutor", estado_documentacion AS "estadoDocumentacion", to_jsonb(clientes)->'documentos_menor' AS "documentosMenor",
             COALESCE(to_jsonb(clientes)->>'origen_registro', 'web') AS "origenRegistro",
             to_jsonb(clientes)->'bloqueo_app' AS "bloqueoApp",
            EXISTS (SELECT 1 FROM webcobro.membresias_compras mc WHERE mc.cliente_id = webcobro.clientes.id) AS "tieneCompras",
             COALESCE((SELECT jsonb_agg(jsonb_build_object(
               'id', mc.id, 'nombre', mc.condiciones->>'nombre',
               'fechaInicio', to_char(mc.fecha_inicio, 'YYYY-MM-DD'),
               'fechaFin', to_char(mc.fecha_fin, 'YYYY-MM-DD')
             ) ORDER BY mc.fecha_fin DESC, mc.id DESC)
               FROM webcobro.membresias_compras mc WHERE mc.cliente_id = webcobro.clientes.id), '[]'::jsonb) AS "membresiasCompradas",
             COALESCE(to_jsonb(clientes)->>'codigo_usuario', 'CLI-' || id::text) AS codigo,
             to_char(vigencia_hasta, 'YYYY-MM-DD') AS vigencia_hasta
       FROM webcobro.clientes ORDER BY id`,
  );
  // appActiva: el cliente ya tiene contraseña en la app (se registró ahí o activó su cuenta).
  // La tabla de acceso móvil se crea aparte (scripts/clientes-movil.sql); sin ella se omite el dato.
  const acceso = (await pool.query(`SELECT to_regclass('webcobro.clientes_acceso_movil') AS t`)).rows[0].t
    ? new Set((await pool.query('SELECT cliente_id FROM webcobro.clientes_acceso_movil WHERE password_hash IS NOT NULL')).rows.map((r) => r.cliente_id))
    : null;
  res.json(acceso ? resultado.rows.map((c) => ({ ...c, appActiva: acceso.has(c.id) })) : resultado.rows);
});

/*
 * POST para registrar un cliente nuevo (socio). Lo usa el módulo
 * administrativo: queda en webcobro.clientes y aparece al instante en cobro.
 */
app.get('/api/clientes/codigo-disponible', async (req, res) => {
  const id = typeof req.query.excluirId === 'string' && /^[1-9]\d*$/.test(req.query.excluirId) ? Number(req.query.excluirId) : null;
  let codigo;
  try { codigo = normalizarCodigoCliente(req.query.codigo, id); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  res.set('Cache-Control', 'no-store');
  if (!codigo) return res.json({ disponible: true });
  const resultado = await pool.query(`SELECT id FROM webcobro.clientes
    WHERE UPPER(to_jsonb(clientes)->>'codigo_usuario') = $1 AND ($2::integer IS NULL OR id <> $2)`, [codigo, id]);
  res.json({ disponible: resultado.rows.length === 0 });
});

app.post('/api/clientes', async (req, res) => {
  if (!req.body?.fechaNacimiento) return res.status(400).json({ error: 'La fecha de nacimiento es obligatoria para determinar si requiere tutor.' });
  let menor;
  try { menor = normalizarMenor(req.body ?? {}); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  let codigoUsuario;
  try { codigoUsuario = normalizarCodigoCliente(req.body?.codigo); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  if (codigoUsuario) {
    const usado = await pool.query(`SELECT id FROM webcobro.clientes WHERE UPPER(to_jsonb(clientes)->>'codigo_usuario') = $1`, [codigoUsuario]);
    if (usado.rows.length) return res.status(409).json({ error: 'Ese código de usuario ya está en uso por otro cliente.' });
  }
  let salud;
  try { salud = normalizarSalud(req.body ?? {}); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  let documentos;
  try { documentos = normalizarDocumentos(req.body?.documentosMenor); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const { nombre, membresia, telefono, correo, activo, vigencia_hasta } = req.body ?? {};
  if (!esCorreoValido(correo)) return res.status(400).json({ error: 'Introduce un correo electrónico válido.' });

  if (!esNombreValido(nombre)) {
    return res.status(400).json({ error: 'El nombre debe contener al menos 3 letras y solo admite letras y espacios.' });
  }
  if (!esTelefonoValido(telefono)) return res.status(400).json({ error: 'El teléfono solo admite números y un máximo de 10 dígitos.' });

  const plan = typeof membresia === 'string' && membresia.trim() ? membresia.trim() : 'Sin membresía';
  if (!['Sin membresía', 'Básica', 'Premium'].includes(plan)) {
    return res.status(400).json({ error: 'Las membresías del catálogo se asignan mediante una compra en Recepción.' });
  }

  const correoLimpio = typeof correo === 'string' ? correo.trim().toLowerCase() : '';
  if (correoLimpio) {
    const duplicado = (
      await pool.query(`SELECT id FROM webcobro.clientes WHERE LOWER(correo) = $1`, [correoLimpio])
    ).rows[0];
    if (duplicado) {
      return res.status(409).json({ error: 'Ya existe un cliente registrado con ese correo.' });
    }
  }

  const tel = typeof telefono === 'string' ? telefono.trim() : '';
  const vig = typeof vigencia_hasta === 'string' ? vigencia_hasta : '';
  const nuevo = (
    await pool.query(
      `INSERT INTO webcobro.clientes (nombre, membresia, telefono, correo, activo, vigencia_hasta, enfermedades, lesiones, fecha_nacimiento, nombre_tutor, clave_elector_tutor, estado_documentacion${codigoUsuario ? ', codigo_usuario' : ''})
       VALUES ($1, $2, $3, $4, $5, NULLIF($6, '')::date, $7::text[], $8::text[], NULLIF($9, '')::date, $10, $11, $12${codigoUsuario ? ', $13' : ''})
       RETURNING id, nombre, membresia, telefono, correo, activo, enfermedades, lesiones,
                 to_char(fecha_nacimiento, 'YYYY-MM-DD') AS "fechaNacimiento",
                 nombre_tutor AS "nombreTutor", clave_elector_tutor AS "claveElectorTutor", estado_documentacion AS "estadoDocumentacion", to_jsonb(clientes)->'documentos_menor' AS "documentosMenor",
             COALESCE(to_jsonb(clientes)->>'origen_registro', 'web') AS "origenRegistro",
             to_jsonb(clientes)->'bloqueo_app' AS "bloqueoApp",
                 COALESCE(to_jsonb(clientes)->>'codigo_usuario', 'CLI-' || id::text) AS codigo,
                 to_char(vigencia_hasta, 'YYYY-MM-DD') AS vigencia_hasta`,
      [nombre.trim(), plan, tel, correoLimpio || null, activo === false ? false : true, vig, salud.enfermedades ?? [], salud.lesiones ?? [], menor.fechaNacimiento, menor.nombreTutor, menor.claveElectorTutor, menor.estadoDocumentacion, ...(codigoUsuario ? [codigoUsuario] : [])],
    )
  ).rows[0];

  if (documentos && await hayColumnaDocumentos()) {
    await pool.query('UPDATE webcobro.clientes SET documentos_menor = $2::jsonb WHERE id = $1', [nuevo.id, JSON.stringify(documentos)]);
    nuevo.documentosMenor = documentos;
  }

  res.status(201).json({ mensaje: 'Cliente registrado', cliente: nuevo });
});

/*
 * PATCH para cambiar el estatus de una reservación (soft delete). NO se borra
 * el registro: se marca 'cancelado' o 'asistido' para conservar el historial.
 * El tablero de cobro oculta las canceladas y el módulo administrativo las
 * lista en sus filtros ("Canceladas" / "Asistidas").
 */
const actualizarReserva = async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'El id de la reservación no es válido.' });
  }

  // Estatus que se permite cambiar desde fuera: cancelar o confirmar asistencia.
  const { status } = req.body ?? {};
  if (status !== 'cancelado' && status !== 'asistido') {
    return res.status(400).json({ error: "El estatus debe ser 'cancelado' o 'asistido'." });
  }

  // Las clases que ya pasaron sin que el cliente llegara quedan como inasistencia.
  await marcarInasistencias();

  const conexion = await pool.connect();
  try {
    await conexion.query('BEGIN');
    const existente = (await conexion.query(
      `SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE id = $1 FOR UPDATE`,
      [id],
    )).rows[0];

    if (!existente) {
      await conexion.query('ROLLBACK');
      return res.status(404).json({ error: 'La reservación no existe.' });
    }
    if (status === 'asistido' && !flujoReservas.puedeConfirmarAsistencia(existente)) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'Primero registra el pago o la cobertura de esta reserva; debe estar vigente y con cupo confirmado.' });
    }
    if (status === 'asistido' && existente.fecha !== marcaLocal(new Date()).slice(0, 10)) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'La asistencia solo se confirma el dia de la sesion.' });
    }
    if (existente.status === status) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: status === 'asistido'
        ? 'Este cliente ya tiene asistencia confirmada.'
        : 'La reservación ya estaba cancelada.' });
    }
    if (status === 'asistido' && existente.status === 'cancelado') {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'No se puede confirmar asistencia de una reservación cancelada.' });
    }
    if (status === 'asistido' && existente.status === 'no_asistio') {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'La clase ya pasó y quedó registrada como inasistencia.' });
    }
    if (status === 'asistido' && existente.capacityStatus === 'espera') {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'No se puede confirmar asistencia mientras el cliente siga en lista de espera.' });
    }

    // Cancelación: solo hasta 24 horas antes de que inicie la clase, y sin reembolso (el pago, si lo hubo, se
    // conserva en webcobro.pagos).
    if (status === 'cancelado') {
      const { motivoNoCancelar } = reglasDeReserva(existente);
      if (motivoNoCancelar) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: motivoNoCancelar });
      }
    }

    if (existente.horarioId) {
      await conexion.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`webcobro-horario-${existente.horarioId}`]);
    }
    const actualizada = (await conexion.query(
      `UPDATE webcobro.reservas
          SET estado = $2::text,
              cancelada_en = CASE WHEN $2::text = 'cancelado' THEN NOW() ELSE cancelada_en END
        WHERE id = $1
        RETURNING ${COLUMNAS_RESERVA}`,
      [id, status],
    )).rows[0];

    let promovida = null;
    if (status === 'cancelado' && existente.capacityStatus === 'confirmada' && existente.horarioId) {
      promovida = await promoverListaEspera(conexion, existente.horarioId);
    }

    if (status === 'cancelado' || status === 'asistido') {
      await expediente.registrarEvento(conexion, {
        clienteId: actualizada.clienteId, tipo: status === 'cancelado' ? 'reserva_cancelada' : 'asistencia_clase',
        referencia: actualizada.codigo, origen: req.personal ? 'recepcion' : 'app', usuario: req.personal?.id ?? null,
        descripcion: `${status === 'cancelado' ? 'Canceló' : 'Asistió a'} ${expediente.describirReserva(actualizada)}`,
        datos: { reservaId: actualizada.id, estadoAnterior: existente.status },
      });
    }
    await conexion.query('COMMIT');
    const sinReembolso = existente.status === 'pagado' ? ' El pago no se reembolsa.' : '';
    res.json({
      mensaje: status === 'asistido'
        ? 'Asistencia confirmada'
        : promovida
          ? `Reservación cancelada.${sinReembolso} ${promovida.client} fue promovido desde la lista de espera.`
          : `Reservación cancelada.${sinReembolso}`,
      reservacion: decorarReserva(actualizada),
      promovida: decorarReserva(promovida),
    });
  } catch (error) {
    await conexion.query('ROLLBACK');
    console.error('No se pudo actualizar la reservación:', error);
    res.status(500).json({ error: 'No se pudo actualizar la reservación.' });
  } finally {
    conexion.release();
  }
};
app.patch('/api/reservas/:id', actualizarReserva);

/*
 * POST para reagendar una reservación: solo UNA vez y sin costo.
 * Body: { horarioId, fecha } del nuevo horario (de administrativa).
 *
 * Reglas:
 *  - Solo reservaciones pendientes o pagadas; las inasistencias, canceladas y
 *    asistidas no se reagendan.
 *  - La clase original no debe haber comenzado.
 *  - El nuevo horario debe ser de la MISMA clase (por eso no cambia el precio),
 *    estar activo, no haber pasado y tener cupo (no se reagenda a lista de espera).
 *  - El precio y el pago, si ya lo hubo, se conservan: reagendar no cuesta.
 *  - El lugar que se libera se ofrece a la primera persona en lista de espera.
 */
const reagendarReserva = async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'El id de la reservación no es válido.' });
  }
  const { horarioId, fecha } = req.body ?? {};
  if (typeof horarioId !== 'string' || !horarioId.trim()) {
    return res.status(400).json({ error: 'Elige el nuevo horario.' });
  }
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    return res.status(400).json({ error: 'La fecha del nuevo horario es obligatoria (YYYY-MM-DD).' });
  }

  await marcarInasistencias();

  const actual = (
    await pool.query(`SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE id = $1`, [id])
  ).rows[0];
  if (!actual) {
    return res.status(404).json({ error: 'La reservación no existe.' });
  }
  const reglasPrevias = reglasDeReserva(actual);
  if (reglasPrevias.motivoNoReagendar) {
    return res.status(409).json({ error: reglasPrevias.motivoNoReagendar });
  }
  if (actual.horarioId === horarioId.trim()) {
    return res.status(409).json({ error: 'Elige un horario distinto al que ya tiene reservado.' });
  }

  let destino;
  try {
    destino = await buscarHorarioActivo(fecha, { horarioId: horarioId.trim() });
  } catch (err) {
    console.error('No se pudieron validar los horarios de administrativa:', err);
    return res.status(500).json({ error: 'No se pudieron validar los horarios disponibles.' });
  }
  const nuevoHorario = destino.horario;
  if (!nuevoHorario) {
    return res.status(409).json({ error: `El horario elegido no existe o no está activo el ${fecha}.` });
  }
  if (nuevoHorario.nombreClase !== actual.class) {
    return res.status(409).json({
      error: `Solo se puede reagendar a otro horario de la misma clase ("${actual.class}").`,
    });
  }
  const inicioNuevo = inicioDeClase(nuevoHorario.fecha || fecha, nuevoHorario.horaInicio);
  if (!inicioNuevo || inicioNuevo.getTime() <= Date.now()) {
    return res.status(409).json({ error: `La clase de las ${nuevoHorario.horaInicio} del ${fecha} ya pasó, elige otro horario.` });
  }

  const capacidadTotal = Number(nuevoHorario.capacidadTotal || 0);
  const conexion = await pool.connect();
  try {
    await conexion.query('BEGIN');
    // Se bloquean ambos horarios en orden fijo para evitar interbloqueos.
    const candados = [actual.horarioId, nuevoHorario.idHorario].filter(Boolean).sort();
    for (const candado of candados) {
      await conexion.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`webcobro-horario-${candado}`]);
    }

    // Se vuelve a leer bloqueada por si cambió mientras se consultaba administrativa.
    const bloqueada = (await conexion.query(
      `SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE id = $1 FOR UPDATE`,
      [id],
    )).rows[0];
    if (!bloqueada) {
      await conexion.query('ROLLBACK');
      return res.status(404).json({ error: 'La reservación ya no existe.' });
    }
    const reglas = reglasDeReserva(bloqueada);
    if (reglas.motivoNoReagendar) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: reglas.motivoNoReagendar });
    }

    await membresiasService.validarReagenda(conexion, bloqueada, nuevoHorario.fecha || fecha, nuevoHorario.idClase);

    const duplicada = Number((await conexion.query(
      `SELECT COUNT(*) AS n FROM webcobro.reservas
        WHERE ((cliente_id = $4) OR ($4::integer IS NULL AND tipo = 'visitante' AND cliente = $1)) AND id <> $2 AND horario_id = $3
          AND estado NOT IN ('cancelado', 'no_asistio')`,
      [bloqueada.client, id, nuevoHorario.idHorario, bloqueada.clienteId],
    )).rows[0].n);
    if (duplicada > 0) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: `"${bloqueada.client}" ya tiene una reservación en ese horario.` });
    }

    const confirmadas = Number((await conexion.query(
      `SELECT COUNT(*) AS n FROM webcobro.reservas
        WHERE horario_id = $1 AND estado_cupo = 'confirmada'
          AND estado NOT IN ('cancelado', 'no_asistio')`,
      [nuevoHorario.idHorario],
    )).rows[0].n);
    if (capacidadTotal > 0 && confirmadas >= capacidadTotal) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: `El horario de las ${nuevoHorario.horaInicio} del ${fecha} ya no tiene cupo.` });
    }

    // En un UPDATE los valores de la derecha son los anteriores, así que
    // fecha_original/hora_original guardan el horario que se deja.
    const reagendada = (await conexion.query(
      `UPDATE webcobro.reservas
          SET fecha_original = fecha,
              hora_original  = hora,
              fecha          = $2,
              hora           = $3,
              horario_id     = $4,
              hora_fin       = $5,
              estado_cupo    = 'confirmada',
              reagendada     = TRUE,
              reagendada_en  = NOW()
        WHERE id = $1
        RETURNING ${COLUMNAS_RESERVA}`,
      [id, nuevoHorario.fecha || fecha, nuevoHorario.horaInicio, nuevoHorario.idHorario, nuevoHorario.horaFin],
    )).rows[0];

    let promovida = null;
    if (bloqueada.capacityStatus === 'confirmada' && bloqueada.horarioId) {
      promovida = await promoverListaEspera(conexion, bloqueada.horarioId);
    }

    await expediente.registrarEvento(conexion, {
      clienteId: reagendada.clienteId, tipo: 'reserva_reagendada', referencia: reagendada.codigo,
      origen: req.personal ? 'recepcion' : 'app', usuario: req.personal?.id ?? null,
      descripcion: `Reagendó ${reagendada.class} del ${bloqueada.fecha} a las ${bloqueada.time} al ${reagendada.fecha} a las ${reagendada.time}`,
      datos: { reservaId: reagendada.id, de: { fecha: bloqueada.fecha, hora: bloqueada.time, horarioId: bloqueada.horarioId }, a: { fecha: reagendada.fecha, hora: reagendada.time, horarioId: reagendada.horarioId } },
    });
    await conexion.query('COMMIT');
    res.json({
      mensaje: `Reservación reagendada sin costo al ${reagendada.fecha} a las ${reagendada.time}. Ya no se podrá volver a reagendar.`,
      reservacion: decorarReserva(reagendada),
      promovida: decorarReserva(promovida),
    });
  } catch (error) {
    await conexion.query('ROLLBACK');
    console.error('No se pudo reagendar la reservación:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'No se pudo reagendar la reservación.' });
  } finally {
    conexion.release();
  }
};
app.post('/api/reservas/:id/reagendar', reagendarReserva);

/*
 * PATCH para editar un cliente (nombre, membresía, teléfono, correo, activo,
 * vigencia). Lo usa el módulo administrativo; cobro lo refleja al recargar.
 */
app.patch('/api/clientes/:id', async (req, res) => {
  let salud;
  try { salud = normalizarSalud(req.body ?? {}); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'El id del cliente no es válido.' });
  }

  const existe = (
    await pool.query(`SELECT id, to_char(fecha_nacimiento, 'YYYY-MM-DD') AS "fechaNacimiento",
      nombre_tutor AS "nombreTutor", clave_elector_tutor AS "claveElectorTutor", estado_documentacion AS "estadoDocumentacion"
      FROM webcobro.clientes WHERE id = $1`, [id])
  ).rows[0];
  if (!existe) {
    return res.status(404).json({ error: 'El cliente no existe.' });
  }

  const { nombre, membresia, telefono, correo, activo, vigencia_hasta } = req.body ?? {};
  const campos = [];
  const valores = [];
  if (['fechaNacimiento', 'nombreTutor', 'claveElectorTutor', 'estadoDocumentacion'].some(c => req.body?.[c] !== undefined)) {
    let menor;
    try { menor = normalizarMenor(req.body, existe); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    for (const [campo, valor] of [['fecha_nacimiento', menor.fechaNacimiento || null], ['nombre_tutor', menor.nombreTutor], ['clave_elector_tutor', menor.claveElectorTutor], ['estado_documentacion', menor.estadoDocumentacion]]) {
      valores.push(valor); campos.push(`${campo} = $${valores.length}`);
    }
  }
  if (req.body?.codigo !== undefined) {
    let codigo;
    try { codigo = normalizarCodigoCliente(req.body.codigo, id); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    if (codigo) {
      const usado = await pool.query(`SELECT id FROM webcobro.clientes WHERE UPPER(to_jsonb(clientes)->>'codigo_usuario') = $1 AND id <> $2`, [codigo, id]);
      if (usado.rows.length) return res.status(409).json({ error: 'Ese código de usuario ya está en uso por otro cliente.' });
    }
    valores.push(codigo); campos.push(`codigo_usuario = $${valores.length}`);
  }
  for (const campo of ['enfermedades', 'lesiones']) {
    if (salud[campo] !== undefined) {
      valores.push(salud[campo]);
      campos.push(`${campo} = $${valores.length}::text[]`);
    }
  }

  if (nombre !== undefined) {
    if (!esNombreValido(nombre)) {
      return res.status(400).json({ error: 'El nombre debe contener al menos 3 letras y solo admite letras y espacios.' });
    }
    valores.push(nombre.trim());
    campos.push(`nombre = $${valores.length}`);
  }
  if (membresia !== undefined) {
    if (!['Sin membresía', 'Básica', 'Premium'].includes(membresia)) {
      return res.status(400).json({ error: 'Las membresías del catálogo se asignan mediante una compra en Recepción.' });
    }
    valores.push(membresia);
    campos.push(`membresia = $${valores.length}`);
  }
  if (telefono !== undefined) {
    if (!esTelefonoValido(telefono)) return res.status(400).json({ error: 'El teléfono solo admite números y un máximo de 10 dígitos.' });
    valores.push((telefono ?? '').trim());
    campos.push(`telefono = $${valores.length}`);
  }
  if (correo !== undefined) {
    if (!esCorreoValido(correo)) return res.status(400).json({ error: 'Introduce un correo electrónico válido.' });
    const limpio = (correo ?? '').trim().toLowerCase();
    if (limpio) {
      const enUso = (
        await pool.query(`SELECT id FROM webcobro.clientes WHERE LOWER(correo) = $1 AND id <> $2`, [limpio, id])
      ).rows[0];
      if (enUso) {
        return res.status(409).json({ error: 'Ese correo ya está en uso por otro cliente.' });
      }
    }
    valores.push(limpio || null);
    campos.push(`correo = $${valores.length}`);
  }
  if (activo !== undefined) {
    valores.push(activo === false ? false : true);
    campos.push(`activo = $${valores.length}`);
  }
  if (vigencia_hasta !== undefined) {
    // '' o null = sin vencimiento (no expira).
    valores.push(typeof vigencia_hasta === 'string' && vigencia_hasta ? vigencia_hasta : null);
    campos.push(`vigencia_hasta = $${valores.length}::date`);
  }

  if (req.body?.documentosMenor !== undefined && await hayColumnaDocumentos()) {
    let documentos;
    try { documentos = normalizarDocumentos(req.body.documentosMenor); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    valores.push(JSON.stringify(documentos));
    campos.push(`documentos_menor = $${valores.length}::jsonb`);
  }

  if (campos.length === 0) {
    return res.status(400).json({ error: 'No hay cambios para guardar.' });
  }

  valores.push(id);
  const actualizado = (
    await pool.query(
      `UPDATE webcobro.clientes SET ${campos.join(', ')} WHERE id = $${valores.length}
       RETURNING id, nombre, membresia, telefono, correo, activo, enfermedades, lesiones,
                 to_char(fecha_nacimiento, 'YYYY-MM-DD') AS "fechaNacimiento",
                 nombre_tutor AS "nombreTutor", clave_elector_tutor AS "claveElectorTutor", estado_documentacion AS "estadoDocumentacion", to_jsonb(clientes)->'documentos_menor' AS "documentosMenor",
             COALESCE(to_jsonb(clientes)->>'origen_registro', 'web') AS "origenRegistro",
             to_jsonb(clientes)->'bloqueo_app' AS "bloqueoApp",
                 COALESCE(to_jsonb(clientes)->>'codigo_usuario', 'CLI-' || id::text) AS codigo,
                 to_char(vigencia_hasta, 'YYYY-MM-DD') AS vigencia_hasta`,
      valores,
    )
  ).rows[0];

  res.json({ mensaje: 'Cliente actualizado', cliente: actualizado });
});

/*
 * Castigo por inasistencia: recepción o el administrador validan al cliente y vuelve a poder
 * reservar desde la app. Se conserva quién lo levantó y cuándo.
 */
// Invitaciones del mes que le quedan a un socio (para reservar a un invitado desde recepción).
app.get('/api/clientes/:id/invitaciones', async (req, res) => {
  const id = Number(req.params.id);
  const fecha = req.query.fecha === undefined ? marcaLocal(new Date()).slice(0, 10) : String(req.query.fecha);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Cliente inválido.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: 'Fecha inválida: usa AAAA-MM-DD.' });
  try {
    const membresias = await membresiasService.resumenInvitaciones(pool, id, fecha);
    res.json({ mes: fecha.slice(0, 7), disponibles: membresias.reduce((a, m) => a + m.disponibles, 0), membresias });
  } catch (error) {
    console.error('No se pudieron consultar las invitaciones:', error);
    res.status(500).json({ error: 'No se pudieron consultar las invitaciones.' });
  }
});

app.patch('/api/clientes/:id/desbloquear-app', async (req, res) => {
  if (!['administrador', 'recepcion'].includes(req.personal.rol)) {
    return res.status(403).json({ error: 'Solo recepción o el administrador pueden levantar el bloqueo.' });
  }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El id del cliente no es válido.' });
  let quien = '';
  try {
    const r = await fetch(`${ADMIN_API}/auth/me`, { headers: { Authorization: req.headers.authorization }, signal: AbortSignal.timeout(8000) });
    if (r.ok) { const { user } = await r.json(); quien = `${user?.nombre ?? ''} ${user?.apellidos ?? ''}`.trim(); }
  } catch { /* el nombre es informativo: si administración no responde, se guarda vacío */ }
  const r = await pool.query(
    `UPDATE webcobro.clientes
        SET bloqueo_app = bloqueo_app || jsonb_build_object('activo', FALSE, 'levantadoPor', $2::text, 'fechaLevantado', NOW())
      WHERE id = $1 AND COALESCE((bloqueo_app->>'activo')::boolean, FALSE)
      RETURNING id`, [id, quien],
  );
  if (!r.rowCount) {
    const existe = await pool.query('SELECT 1 FROM webcobro.clientes WHERE id = $1', [id]);
    return existe.rowCount
      ? res.status(409).json({ error: 'Este cliente no tiene bloqueo para reservar.' })
      : res.status(404).json({ error: 'El cliente no existe.' });
  }
  const cliente = (await pool.query(`SELECT id, nombre, membresia, telefono, correo, activo, enfermedades, lesiones,
      to_char(fecha_nacimiento, 'YYYY-MM-DD') AS "fechaNacimiento",
      nombre_tutor AS "nombreTutor", clave_elector_tutor AS "claveElectorTutor", estado_documentacion AS "estadoDocumentacion",
      to_jsonb(clientes)->'documentos_menor' AS "documentosMenor",
      COALESCE(to_jsonb(clientes)->>'origen_registro', 'web') AS "origenRegistro",
      to_jsonb(clientes)->'bloqueo_app' AS "bloqueoApp",
      COALESCE(to_jsonb(clientes)->>'codigo_usuario', 'CLI-' || id::text) AS codigo,
      to_char(vigencia_hasta, 'YYYY-MM-DD') AS vigencia_hasta
    FROM webcobro.clientes WHERE id = $1`, [id])).rows[0];
  res.json({ mensaje: 'Bloqueo levantado', cliente });
});

// Compatibilidad con clientes antiguos: DELETE ahora aplica una baja lógica.
app.delete('/api/clientes/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: 'El id del cliente no es válido.' });
  }

  try {
    const borrado = (
      await pool.query(`UPDATE webcobro.clientes SET activo = FALSE WHERE id = $1 RETURNING id, nombre, activo`, [id])
    ).rows[0];
    if (!borrado) {
      return res.status(404).json({ error: 'El cliente no existe.' });
    }
    res.json({ mensaje: 'Cliente desactivado. Su información e historial se conservaron.', cliente: borrado });
  } catch (err) {
    if (err && err.code === '23503') {
      return res.status(409).json({ error: 'No se puede eliminar: el cliente tiene reservaciones o pagos registrados.' });
    }
    throw err;
  }
});

//GET para el dropdown del modal de reservas
app.get('/api/clases', async (req, res) => {
  const resultado = await pool.query(
    'SELECT id, nombre, precio::float8 AS precio FROM webcobro.clases ORDER BY id',
  );
  res.json(resultado.rows);
});

//POST para cobrar una reservación desde el modal de cobro del dashboard.
//
// Recibe el id de la RESERVA (no el del cliente) y la forma de pago, con las
// mismas tres opciones que el Punto de Venta: efectivo, tarjeta o transferencia.
// En una sola transacción:
//   1) bloquea la reservación (FOR UPDATE) para que nadie la cobre dos veces,
//   2) registra el pago en webcobro.pagos junto con su forma de pago,
//   3) marca la reservación como 'pagado'.
// El monto se toma del precio real guardado en la reservación, no del navegador.
app.post('/api/cobros', async (req, res) => {
  const reservaId = Number(req.body?.reservaId);
  const metodoPago = String(req.body?.metodoPago ?? 'efectivo');
  const usuario = req.personal.id;

  // Las mismas formas de pago que acepta el Punto de Venta.
  const METODOS_PAGO = ['efectivo', 'tarjeta', 'transferencia', 'mixto'];

  //validacion 1 el id de la reservación es obligatorio
  if (!Number.isInteger(reservaId) || reservaId <= 0) {
    return res.status(400).json({ error: 'El id de la reservación es obligatorio.' });
  }

  //validacion 2 la forma de pago debe ser una de las tres que maneja el sistema
  if (!METODOS_PAGO.includes(metodoPago)) {
    return res.status(400).json({ error: 'La forma de pago no es válida.' });
  }

  //validacion 3 el efectivo recibido solo aplica cuando se paga en efectivo
  const efectivoRecibido =
    req.body?.efectivoRecibido === undefined || req.body?.efectivoRecibido === null
      ? undefined
      : Number(req.body.efectivoRecibido);
  if (metodoPago === 'efectivo') {
    if (efectivoRecibido === undefined || !Number.isFinite(efectivoRecibido) || efectivoRecibido < 0) {
      return res.status(400).json({ error: 'El efectivo recibido no es válido.' });
    }
  }

  // Número de transacción (voucher de la terminal o referencia de la transferencia): sirve para
  // cotejar el corte de caja. Aplica a tarjeta y transferencia.
  let referencia =
    ['tarjeta', 'transferencia'].includes(metodoPago) && req.body?.referencia !== undefined && req.body?.referencia !== null
      ? String(req.body.referencia).trim().slice(0, 200) || null
      : null;

  // Si la clase ya pasó sin que el cliente llegara, queda como inasistencia.
  await marcarInasistencias();

  const conexion = await pool.connect();
  try {
    await conexion.query('BEGIN');

    //validacion 4 la reservación debe existir (bloqueada para el cobro)
    const reserva = (
      await conexion.query(
        `SELECT id, cliente, cliente_id, tipo, clase, hora, fecha, estado, estado_pago, estado_cupo, precio
           FROM webcobro.reservas
          WHERE id = $1
          FOR UPDATE`,
        [reservaId],
      )
    ).rows[0];
    if (!reserva) {
      await conexion.query('ROLLBACK');
      return res.status(404).json({ error: 'Reservación no encontrada.' });
    }

    //validacion 5 solo se puede cobrar una reservación pendiente
    if (reserva.estado_pago === 'pagado') {
      await conexion.query('ROLLBACK');
      return res.status(400).json({ error: 'Esta reservación ya fue cobrada.' });
    }
    if (reserva.estado === 'cancelado') {
      await conexion.query('ROLLBACK');
      return res.status(400).json({ error: 'No se puede cobrar una reservación cancelada.' });
    }
    if (reserva.estado === 'no_asistio') {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'El cliente no asistió a esta clase: la reservación ya no se puede cobrar.' });
    }
    if (reserva.estado_cupo === 'espera') {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'No se puede cobrar una reservación que sigue en lista de espera.' });
    }

    const monto = Number(reserva.precio);
    let mixto = null;
    if (metodoPago === 'mixto') {
      try { mixto = require('./pagoMixto').validarMixto(req.body, monto); }
      catch (error) {
        await conexion.query('ROLLBACK');
        return res.status(400).json({ error: error.message });
      }
      const esquema = await conexion.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'webcobro' AND table_name = 'pagos' AND column_name = 'pagos') AS disponible`);
      if (!esquema.rows[0]?.disponible) {
        await conexion.query('ROLLBACK');
        return res.status(409).json({ error: 'Falta habilitar pagos mixtos de Recepción en la base de datos (backend-cobro/db/pagos-mixtos.sql).' });
      }
      referencia = mixto.referencia;
    }

    //validacion 6 en efectivo, el cliente debe alcanzar el monto a cobrar
    if (metodoPago === 'efectivo' && efectivoRecibido < monto) {
      await conexion.query('ROLLBACK');
      return res.status(400).json({ error: 'El efectivo recibido no alcanza para cubrir el monto.' });
    }

    // El cambio solo existe cuando se paga en efectivo de más (igual que el POS).
    const cambio = mixto ? mixto.cambio : metodoPago === 'efectivo' ? Math.max(efectivoRecibido - monto, 0) : null;

    /*
     * Folio diario basado en la fecha de PostgreSQL, no en el reloj del navegador.
     * El bloqueo transaccional serializa únicamente la generación de folios del
     * mismo día, de modo que dos cobros simultáneos no puedan recibir el mismo.
     * Formato conservado de la implementación de Carlos: NCC-AAAAMMDD-0001.
     */
    const fechaFolio = (
      await conexion.query(
        `SELECT to_char(CURRENT_DATE, 'YYYYMMDD') AS fecha,
                hashtext('webcobro-folio-' || CURRENT_DATE::text) AS lock_id`,
      )
    ).rows[0];
    await conexion.query('SELECT pg_advisory_xact_lock($1)', [fechaFolio.lock_id]);

    const consecutivo = (
      await conexion.query(
        `SELECT COALESCE(MAX((regexp_match(folio, '-([0-9]+)$'))[1]::int), 0) + 1 AS numero
           FROM webcobro.pagos
          WHERE folio LIKE $1`,
        [`NCC-${fechaFolio.fecha}-%`],
      )
    ).rows[0].numero;
    const folio = `NCC-${fechaFolio.fecha}-${String(consecutivo).padStart(4, '0')}`;

    // El socio puede tener ficha en webcobro.clientes; el visitante no.
    if (reserva.tipo === 'cliente' && !reserva.cliente_id) {
      await conexion.query('ROLLBACK');
      return res.status(409).json({ error: 'Reserva antigua sin socio identificado: requiere conciliacion por ID antes de cobrar.' });
    }

    const nuevoPago = (
      await conexion.query(
        `INSERT INTO webcobro.pagos
           (reserva_id, cliente_id, cliente_nombre, monto, metodo_pago,
            efectivo_recibido, cambio, referencia, folio, usuario${mixto ? ', pagos' : ''})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${mixto ? ', $11::jsonb' : ''})
         RETURNING id, folio, monto::float8 AS monto, metodo_pago,
                   efectivo_recibido::float8 AS efectivo_recibido,
                   cambio::float8 AS cambio, referencia, usuario, creado_en`,
        [
          reserva.id,
          reserva.cliente_id,
          reserva.cliente,
          monto,
          metodoPago,
          mixto ? mixto.efectivoRecibido : metodoPago === 'efectivo' ? efectivoRecibido : null,
          cambio,
          referencia,
          folio,
          usuario,
          ...(mixto ? [JSON.stringify(mixto.pagos)] : []),
        ],
      )
    ).rows[0];

    // Se marca la reservación como pagada y se devuelve con los mismos nombres
    // de campo que GET /api/reservas para que el dashboard la reemplace tal cual.
    const reservaPagada = (
      await conexion.query(
        `UPDATE webcobro.reservas
            SET estado_pago = 'pagado', estado = CASE WHEN estado = 'pendiente' THEN 'pagado' ELSE estado END
          WHERE id = $1
          RETURNING ${COLUMNAS_RESERVA}`,
        [reserva.id],
      )
    ).rows[0];

    await expediente.registrarEvento(conexion, {
      clienteId: reserva.cliente_id, tipo: 'pago_clase', referencia: nuevoPago.folio, monto: nuevoPago.monto, origen: 'recepcion', usuario,
      descripcion: `Pagó ${reservaPagada.class} del ${reservaPagada.fecha} a las ${reservaPagada.time} (${nuevoPago.metodo_pago})`,
      datos: { pagoId: nuevoPago.id, reservaId: reserva.id, codigoReserva: reservaPagada.codigo, metodo: nuevoPago.metodo_pago, partes: mixto?.pagos ?? null },
    });
    await conexion.query('COMMIT');

    const fechaPago = new Date(nuevoPago.creado_en);
    const ticket = {
      folio: nuevoPago.folio,
      fecha: fechaPago.toISOString(),
      cliente: reserva.cliente,
      reservaId: reserva.id,
      clase: reserva.clase,
      fechaClase: reserva.fecha,
      horaClase: reserva.hora,
      usuario: nuevoPago.usuario,
      metodoPago: nuevoPago.metodo_pago,
      pagos: mixto?.pagos,
      total: nuevoPago.monto,
      efectivoRecibido: nuevoPago.efectivo_recibido,
      cambio: nuevoPago.cambio,
      referencia: nuevoPago.referencia,
      items: [
        {
          descripcion: reserva.clase || 'Clase de gimnasio',
          cantidad: 1,
          precioUnitario: nuevoPago.monto,
          importe: nuevoPago.monto,
        },
      ],
    };

    // El pago ya está confirmado. La impresora es opcional y se atiende aparte.
    void imprimirTicket(ticket).then((enviado) => {
      if (process.env.TICKET_IMPRESION_HABILITADA === 'true' && !enviado) {
        console.warn('Cobro registrado; no se pudo enviar el comprobante a la impresora.');
      }
    }).catch((error) => console.error('Fallo de impresión:', error.message));

    res.status(201).json({
      mensaje: 'Cobro registrado',
      reserva: decorarReserva(reservaPagada),
      ticket,
      pago: {
        id: Number(nuevoPago.id),
        folio: nuevoPago.folio,
        reservaId: reserva.id,
        monto: nuevoPago.monto,
        metodoPago: nuevoPago.metodo_pago,
        pagos: mixto?.pagos,
        efectivoRecibido: nuevoPago.efectivo_recibido,
        cambio: nuevoPago.cambio,
        referencia: nuevoPago.referencia,
        usuario: nuevoPago.usuario,
        fecha: fechaPago.toISOString(),
      },
    });
  } catch (error) {
    await conexion.query('ROLLBACK');
    console.error('Error al registrar el cobro:', error);
    res.status(500).json({ error: 'No se pudo registrar el cobro.' });
  } finally {
    conexion.release();
  }
});

//GET para tarjetas superiores del dashboard
app.get('/api/kpis', async (req, res) => {
  await marcarInasistencias();
  const resumen = (
    await pool.query(
      `SELECT COUNT(*) FILTER (
                WHERE estado = 'pendiente' AND estado_cupo = 'confirmada' AND fecha = CURRENT_DATE::text
              )::int AS pendientes,
              COUNT(*) FILTER (
                WHERE estado NOT IN ('cancelado', 'no_asistio') AND estado_cupo = 'confirmada' AND fecha = CURRENT_DATE::text
              )::int AS total
         FROM webcobro.reservas`,
    )
  ).rows[0];

  const ingresosHoy = (
    await pool.query(
      `SELECT COALESCE(SUM(monto), 0)::float8 AS total
         FROM webcobro.pagos
        WHERE creado_en::date = CURRENT_DATE`,
    )
  ).rows[0].total;

  res.json({
    clientesEsperados: resumen.pendientes,
    ingresosHoy,
    totalReservas: resumen.total,
  });
});

// Asistencia adaptada del commit 948c1a5, aislada del cobro y las reservas.
const { montarAsistencia } = require('./asistenciaService');
const { accesoChecador } = require('./accesoChecador');
/*
 * Reservaciones de la app móvil de clientes. Son las MISMAS funciones que usa recepción
 * (crearReserva, actualizarReserva, reagendarReserva): cupo, lista de espera, límite de 3,
 * cobertura por membresía, bloqueo por inasistencia y reglas de cancelar/reagendar.
 * No son rutas HTTP: el gateway las entrega a las rutas /movil/api, que ya autenticaron
 * al cliente; aquí solo se valida que la reservación sea suya.
 */
const ejecutar = async (handler, { params = {}, body = {} }) => {
  const salida = { status: 200, body: null };
  const res = {
    status(codigo) { salida.status = codigo; return res; },
    json(datos) { salida.body = datos; return res; },
  };
  await handler({ params, body, headers: {} }, res);
  return salida;
};
const reservaDelCliente = async (clienteId, id) => (Number.isSafeInteger(id) && id > 0
  ? (await pool.query(`SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE id = $1 AND cliente_id = $2`, [id, clienteId])).rows[0] ?? null
  : null);
const NO_ENCONTRADA = { status: 404, body: { error: 'Reservación no encontrada.' } };

app.locals.reservasMovil = {
  async listar(clienteId) {
    await marcarInasistencias();
    const filas = await pool.query(`SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE cliente_id = $1
      ORDER BY fecha DESC, hora DESC, id DESC LIMIT 300`, [clienteId]);
    return filas.rows.map(decorarReserva);
  },
  async obtener(clienteId, id) {
    await marcarInasistencias();
    return decorarReserva(await reservaDelCliente(clienteId, id));
  },
  // cliente = { id, nombre }; horario = { idHorario, nombreClase, horaInicio, fecha } (de administrativa)
  // extra = { cortesia: 'CT-XXXXXX' } para reservar con un código de cortesía.
  crear: (cliente, horario, extra = {}) => ejecutar(crearReserva, { body: {
    client: cliente.nombre, type: 'cliente', clienteId: cliente.id, origen: 'app',
    ...(extra?.cortesia ? { cortesia: extra.cortesia } : {}),
    class: horario.nombreClase, time: horario.horaInicio, fecha: horario.fecha, horarioId: horario.idHorario,
  } }),
  async cancelar(clienteId, id) {
    if (!await reservaDelCliente(clienteId, id)) return NO_ENCONTRADA;
    return ejecutar(actualizarReserva, { params: { id: String(id) }, body: { status: 'cancelado' } });
  },
  async reagendar(clienteId, id, horario) {
    if (!await reservaDelCliente(clienteId, id)) return NO_ENCONTRADA;
    return ejecutar(reagendarReserva, { params: { id: String(id) }, body: { horarioId: horario.idHorario, fecha: horario.fecha } });
  },
  // Reserva para un invitado (cliente ya registrado) con una invitación de la membresía del anfitrión.
  invitar: (anfitrionId, invitado, horario) => ejecutar(crearReserva, { body: {
    client: invitado.nombre, type: 'cliente', clienteId: invitado.id, origen: 'app', invitadoPor: anfitrionId,
    class: horario.nombreClase, time: horario.horaInicio, fecha: horario.fecha, horarioId: horario.idHorario,
  } }),
  invitaciones: (clienteId, fecha) => membresiasService.resumenInvitaciones(pool, clienteId, fecha),
  // El cliente confirma que sí va a asistir (24 h antes y hasta 10 min antes de la clase).
  async confirmar(clienteId, id) {
    const conexion = await pool.connect();
    try {
      await conexion.query('BEGIN');
      const r = Number.isSafeInteger(id) && id > 0 ? (await conexion.query(
        `SELECT ${COLUMNAS_RESERVA} FROM webcobro.reservas WHERE id = $1 AND cliente_id = $2 FOR UPDATE`, [id, clienteId])).rows[0] : null;
      if (!r) { await conexion.query('ROLLBACK'); return NO_ENCONTRADA; }
      const { motivoNoConfirmar } = reglasDeReserva(r);
      if (motivoNoConfirmar) { await conexion.query('ROLLBACK'); return { status: 409, body: { error: motivoNoConfirmar } }; }
      const actualizada = (await conexion.query(`UPDATE webcobro.reservas SET confirmada_cliente_en = NOW()
        WHERE id = $1 RETURNING ${COLUMNAS_RESERVA}`, [id])).rows[0];
      await expediente.registrarEvento(conexion, {
        clienteId, tipo: 'asistencia_confirmada', referencia: actualizada.codigo, origen: 'app',
        descripcion: `Confirmó desde la app que asistirá a ${expediente.describirReserva(actualizada)}`, datos: { reservaId: actualizada.id },
      });
      await conexion.query('COMMIT');
      return { status: 200, body: { mensaje: 'Asistencia confirmada. ¡Te esperamos!', reservacion: decorarReserva(actualizada) } };
    } catch (error) { await conexion.query('ROLLBACK'); throw error; }
    finally { conexion.release(); }
  },
};

app.get('/api/checador/acceso', accesoChecador, (_req, res) => res.json({ autorizado: true }));
app.use('/api/asistencia', accesoChecador);
const asistencia = montarAsistencia(app, pool, {
  turnosHabilitados: process.env.ASISTENCIA_TURNOS_HABILITADOS === 'true',
  faltasAutomaticas: process.env.ASISTENCIA_FALTAS_AUTOMATICAS === 'true',
});
// Cada minuto: faltas automáticas del personal que no checó (entrenadores, recepción y punto de venta).
if (asistencia.registrarInasistencias) {
  let revisando = false;
  const timer = setInterval(async () => {
    if (revisando) return;
    revisando = true;
    try {
      const n = await asistencia.registrarInasistencias();
      if (n > 0) console.log(`Faltas del personal registradas: ${n}`);
    }
    catch (error) { console.error('Revisión de faltas del personal:', error.message); }
    finally { revisando = false; }
  }, 60000);
  timer.unref();
}

//Iniciar Servidor
app.use((error, _req, res, _next) => {
  if (error.code === '23505') return res.status(409).json({ error: 'El código de usuario o correo ya está en uso por otro cliente.' });
  if (error.code === '42703') return res.status(503).json({ error: 'Falta aplicar la migración de códigos de cliente. Contacta al administrador.' });
  if (error.code === '23514') return res.status(400).json({ error: 'El código de usuario no es válido o está reservado.' });
  console.error('Error en Cobro:', error.message);
  res.status(error.status || 500).json({ error: error.status === 400 ? 'Solicitud inválida.' : 'No se pudo completar la operación.' });
});
const PORT = Number(process.env.PORT) || 3002;

// Exporta la app para que el gateway unificado pueda montarla bajo su prefijo
// (/cobro) en un solo puerto. Con GATEWAY_MODE no abre su propio puerto y un
// fallo de PostgreSQL solo afecta a esta seccion: no apaga el proceso completo.
module.exports = app;

/*
 * Al arrancar se aplica db/schema.sql (es idempotente: solo agrega lo que
 * falte) para que las columnas nuevas de la Release 1.2.0 existan sin tener
 * que correr `npm run db:setup` a mano. Se usa la consulta sin bitácora para
 * no imprimir todo el esquema en la terminal.
 */
const aplicarEsquema = async () => {
  await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8'));
  await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'codigo-cliente.sql'), 'utf8'));
  await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'menores-clientes.sql'), 'utf8'));
  await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'codigos-reservas.sql'), 'utf8'));
  await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'recepcion-app.sql'), 'utf8'));
  columnaDocumentos = null; // La columna documentos_menor ya existe: se vuelve a consultar.
  columnaBloqueo = true;
  // Corte a ciegas, gastos, cortesías, invitados y confirmación del cliente. Va aparte: si fallara,
  // el resto de Cobro sigue funcionando y se avisa en consola.
  try {
    await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'caja-invitaciones.sql'), 'utf8'));
  } catch (error) {
    console.error('No se pudo aplicar db/caja-invitaciones.sql:', error.message);
  }
  // Retardos y faltas del personal en el checador, horario del local y quién registra movimientos de inventario.
  try {
    await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'checador-personal.sql'), 'utf8'));
  } catch (error) {
    console.error('No se pudo aplicar db/checador-personal.sql:', error.message);
  }
  // Expediente del cliente (bitácora de reservaciones, accesos, pagos y membresías).
  try {
    await consultaOriginal(fs.readFileSync(path.join(__dirname, 'db', 'cliente-eventos.sql'), 'utf8'));
  } catch (error) {
    console.error('No se pudo aplicar db/cliente-eventos.sql:', error.message);
  }
  // Pago con varios métodos en recepción (webcobro.pagos.pagos) y en el punto de venta
  // (webpontoventa.sales.payments). Solo se aplican si todavía falta la columna.
  for (const [esquema, tabla, columna, archivo] of [
    ['webcobro', 'pagos', 'pagos', path.join(__dirname, 'db', 'pagos-mixtos.sql')],
    ['webpontoventa', 'sales', 'payments', path.join(__dirname, '..', 'backend', 'db', 'pagos-mixtos.sql')],
  ]) {
    try {
      const falta = (await consultaOriginal(`SELECT to_regclass('${esquema}.${tabla}') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns WHERE table_schema = '${esquema}' AND table_name = '${tabla}' AND column_name = '${columna}') AS falta`)).rows[0]?.falta;
      if (falta) {
        await consultaOriginal(fs.readFileSync(archivo, 'utf8'));
        console.log(`Pagos con varios métodos habilitados en ${esquema}.${tabla}.`);
      }
    } catch (error) {
      console.error(`No se pudo habilitar el pago con varios métodos en ${esquema}.${tabla}:`, error.message);
    }
  }
};

// Revisa cada minuto las clases que ya pasaron para marcar inasistencias,
// aunque nadie tenga abierta la pantalla de recepción.
const iniciarRevisionInasistencias = () => {
  setInterval(() => {
    marcarInasistencias({ query: consultaOriginal })
      .then((n) => { if (n > 0) console.log(`Inasistencias marcadas: ${n}`); })
      .catch((error) => console.error('No se pudieron marcar inasistencias:', error.message));
  }, 60 * 1000).unref();
};

// Comprueba la conexion antes de escuchar peticiones.
pool.query('SELECT 1')
  .then(aplicarEsquema)
  .then(() => {
    iniciarRevisionInasistencias();
    if (process.env.GATEWAY_MODE) {
      console.log('API cobro conectada a PostgreSQL (gateway unificado)');
      return;
    }
    app.listen(PORT, () => {
      console.log(`Backend corriendo en http://localhost:${PORT}`);
    });
  })
  .catch((error) => {
    if (process.env.GATEWAY_MODE) {
      console.error('PostgreSQL no disponible; la seccion de cobro fallara:', error.message);
      return;
    }
    console.error('No se pudo conectar a PostgreSQL:', error.message);
    process.exit(1);
  });
