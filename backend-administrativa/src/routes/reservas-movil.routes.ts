import { Router } from 'express';
import type { Pool } from 'pg';
import { Clase } from '../models/Clases/clases';
import { Horario } from '../models/Horarios/horarios';
import { Usuario } from '../models/Usuarios/usuarios';
import { BASE, Enfermedad, Lesion, prepararCatalogo } from '../models/Salud/catalogo';
import { asyncHandler } from '../lib/asynchandler';
import { apartados, buscarCobertura, saldo } from '../lib/membresias-compartidas';
import { normalizarCliente } from '../lib/cliente-compartido';

/*
 * Rutas de la app de clientes que antes vivían en movilClientes/backendMovil (MongoDB).
 * Mismas URL y formas de respuesta, pero sobre los datos compartidos con la web:
 * clientes y reservaciones en PostgreSQL (webcobro), horarios y clases en administrativa.
 *
 * Crear, cancelar y reagendar NO se reimplementan aquí: se usan las funciones de Cobro
 * (las mismas de recepción) que el gateway deja en app.locals.reservasCobro.
 */

type Resultado = { status: number; body: any };
interface ReservasCobro {
    listar(clienteId: number): Promise<any[]>;
    obtener(clienteId: number, id: number): Promise<any | null>;
    crear(cliente: { id: number; nombre: string }, horario: { idHorario: string; nombreClase: string; horaInicio: string; fecha: string }, extra?: { cortesia?: string }): Promise<Resultado>;
    cancelar(clienteId: number, id: number): Promise<Resultado>;
    reagendar(clienteId: number, id: number, horario: { idHorario: string; fecha: string }): Promise<Resultado>;
    confirmar(clienteId: number, id: number): Promise<Resultado>;
    invitar(anfitrionId: number, invitado: { id: number; nombre: string }, horario: { idHorario: string; nombreClase: string; horaInicio: string; fecha: string }): Promise<Resultado>;
    invitaciones(clienteId: number, fecha: string): Promise<{ idCompra: string; nombre: string; mes: string; clasesIds: string[]; total: number; usadas: number; disponibles: number }[]>;
}

const fallo = (status: number, message: string) => Object.assign(new Error(message), { status });
const objectId = /^[a-f\d]{24}$/i;
const DIAS_MAXIMOS = 60;
const MAX_HISTORIAL = 100;

// Textos que la app muestra antes de reservar. Son las reglas que aplica Cobro (reservasFlujo / serverWebCobro).
export const POLITICAS = [
    'Puedes reagendar una sola vez, sin costo, a otro horario de la misma clase.',
    'Puedes cancelar hasta 24 horas antes de la clase; no hay reembolso.',
    'Si tu membresía no cubre la clase, la pagas en recepción con el código de tu reservación.',
    'Si no asistes ni cancelas, la reservación se pierde y no podrás reservar desde la app hasta que recepción valide tu cuenta.',
    'Puedes tener hasta 3 reservaciones activas.',
];

const dos = (n: number) => String(n).padStart(2, '0');
const fechaLocal = (d = new Date()) => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`;
const sumarDias = (fecha: string, n: number) => {
    const [a, m, d] = fecha.split('-').map(Number);
    return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
};
const diaSemana = (fecha: string) => new Date(`${fecha}T00:00:00Z`).getUTCDay();
// Hora local del servidor, igual que Cobro (inicioDeClase).
const instante = (fecha: string, hora: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '') || !/^\d{2}:\d{2}$/.test(hora || '')) return null;
    const [a, m, d] = fecha.split('-').map(Number);
    const [h, mi] = hora.split(':').map(Number);
    return new Date(a, m - 1, d, h, mi);
};
const minutos = (inicio: string, fin: string) => {
    const [h1, m1] = inicio.split(':').map(Number); const [h2, m2] = fin.split(':').map(Number);
    return (h2 * 60 + m2) - (h1 * 60 + m1);
};
const iniciales = (nombre: string) => nombre.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('');
const nivelCupo = (disponibles: number) => disponibles <= 0 ? 'agotado' : disponibles <= 2 ? 'critico' : disponibles <= 5 ? 'bajo' : 'normal';

/** Reservación de Cobro (decorarReserva) → forma que usaba la app. */
export function itemReserva(r: any, entrenador = '', ahora = new Date()) {
    const horaFin = r.horaFin || r.time;
    const fin = instante(r.fecha, horaFin);
    const terminada = !fin || fin.getTime() <= ahora.getTime();
    const estado = r.status === 'cancelado' ? 'cancelada'
        : r.status === 'asistido' ? 'asistio'
        : r.status === 'no_asistio' ? 'no_asistio'
        // Pagada en recepción y ya pasó: llegó (misma regla que Cobro al marcar inasistencias).
        : terminada ? (r.paymentStatus === 'pagado' ? 'asistio' : 'no_asistio')
        : 'proxima';
    return {
        idReservacion: String(r.id),
        idHorario: r.horarioId ?? '',
        codigo: r.codigo ?? null, // el QR contiene este texto; recepción lo busca para cobrar
        clase: r.class,
        entrenador,
        entrenadorIniciales: iniciales(entrenador),
        fechaClase: r.fecha,
        horaInicio: r.time,
        horaFin,
        fechaReservacion: r.creadoEn ? fechaLocal(new Date(r.creadoEn)) : '',
        estado, // proxima | asistio | no_asistio | cancelada
        confirmacion: r.status === 'asistido' ? 'confirmada' : r.status === 'cancelado' ? 'cancelada' : 'pendiente',
        estadoCupo: r.capacityStatus, // confirmada | espera (lista de espera)
        reagendada: !!r.reagendada,
        // El cliente confirmó desde la app que sí va a asistir (24 h antes y hasta 10 min antes).
        asistenciaConfirmadaCliente: !!r.asistenciaConfirmadaCliente,
        puedeConfirmar: !!r.puedeConfirmar,
        motivoNoConfirmar: r.motivoNoConfirmar ?? null,
        confirmableDesde: r.confirmableDesde ?? null,
        confirmableHasta: r.confirmableHasta ?? null,
        invitadoPor: r.invitadoPor ? { idCliente: String(r.invitadoPor), nombre: r.invitadoPorNombre ?? '' } : null,
        cortesia: r.cortesiaCodigo ?? null,
        pago: {
            tipo: r.invitacionCompraId ? 'invitacion' : r.cortesiaId ? 'cortesia' : r.membresiaCompraId ? 'paquete' : 'recepcion',
            monto: Number(r.price ?? 0),
            estado: r.paymentStatus === 'pagado' ? 'pagado' : 'pendiente',
        },
        puedeCancelar: !!r.puedeCancelar,
        puedeReagendar: !!r.puedeReagendar,
        motivoNoCancelar: r.motivoNoCancelar ?? null,
        motivoNoReagendar: r.motivoNoReagendar ?? null,
        cancelableHasta: r.cancelableHasta ?? null,
        penalizacion: estado === 'no_asistio',
    };
}

/** Catálogos de salud para el registro. Públicos: se consultan antes de tener cuenta. */
export function crearSaludMovil() {
    const router = Router();
    const lista = (Modelo: typeof Enfermedad, nombres: string[]) => asyncHandler(async (_req, res) => {
        await prepararCatalogo(Modelo, nombres);
        const filas = await Modelo.find({ estatus: { $ne: 'inactivo' } }).select('nombre').sort({ nombre: 1 })
            .collation({ locale: 'es', strength: 2 }).lean();
        res.json(filas.map((f: any) => ({ id: String(f._id), nombre: String(f.nombre) })));
    });
    router.get('/salud/enfermedades', lista(Enfermedad, BASE.enfermedades));
    router.get('/salud/lesiones', lista(Lesion as unknown as typeof Enfermedad, BASE.lesiones));
    return router;
}

// Se monta DESPUÉS de autenticar al cliente (res.locals.cliente).
export function crearReservasMovil(pool: Pool) {
    const router = Router();
    const cobro = (req: any): ReservasCobro => {
        const r = req.app?.locals?.reservasCobro as ReservasCobro | undefined;
        if (!r) throw fallo(503, 'Las reservaciones de la app requieren el backend unificado (gateway).');
        return r;
    };
    const clienteId = (res: any) => Number(res.locals.cliente.id);
    const idReserva = (v: unknown) => {
        if (typeof v !== 'string' || !/^\d{1,12}$/.test(v)) throw fallo(404, 'Reservación no encontrada.');
        return Number(v);
    };
    // Cobro responde { error } con su código; se devuelve tal cual.
    const responderError = (res: any, r: Resultado) => res.status(r.status).json(r.body ?? { error: 'No se pudo completar la operación.' });

    // Horarios que la app puede ver: activos, visibles, de clase activa y con entrenador activo (igual que GET /horarios).
    const horariosVisibles = async (filtro: Record<string, unknown>) => {
        const [clases, entrenadores] = await Promise.all([
            Clase.find({ estatus: 'activo' }).select('_id precio').lean(),
            Usuario.find({ estatus: 'activo', rol: 'entrenador' }).select('_id').lean(),
        ]);
        const horarios = await Horario.find({ ...filtro, estatus: 'activo', visibleReservas: true,
            idClase: { $in: clases.map((c) => String(c._id)) }, entrenadorId: { $in: entrenadores.map((e) => String(e._id)) } })
            .sort({ fecha: 1, horaInicio: 1, _id: 1 }).lean();
        return { horarios, precios: new Map(clases.map((c: any) => [String(c._id), Number(c.precio ?? 0)])) };
    };
    const ocupacion = async (ids: string[]) => {
        const r = await pool.query(`SELECT horario_id, COUNT(*)::integer AS n FROM webcobro.reservas
            WHERE horario_id = ANY($1::text[]) AND estado_cupo = 'confirmada' AND estado NOT IN ('cancelado', 'no_asistio')
            GROUP BY horario_id`, [ids]);
        return new Map<string, number>(r.rows.map((f) => [f.horario_id, Number(f.n)]));
    };
    const reservadasPor = async (id: number, ids: string[]) => {
        const r = await pool.query(`SELECT id, horario_id FROM webcobro.reservas WHERE cliente_id = $1
            AND horario_id = ANY($2::text[]) AND estado NOT IN ('cancelado', 'no_asistio')`, [id, ids]);
        return new Map<string, string>(r.rows.map((f) => [f.horario_id, String(f.id)]));
    };
    const entrenadores = async (reservas: any[]) => {
        const ids = [...new Set(reservas.map((r) => r.horarioId).filter((h) => objectId.test(h ?? '')))];
        const hs = ids.length ? await Horario.find({ _id: { $in: ids } }).select('_id nombreEntrenador').lean() : [];
        return new Map(hs.map((h: any) => [String(h._id), String(h.nombreEntrenador ?? '')]));
    };
    const item = async (r: any) => itemReserva(r, (await entrenadores([r])).get(r.horarioId) ?? '');
    const accesosRestantes = async (r: any) => {
        if (!r?.membresiaCompraId || !r.claseId) return null;
        const compra = (await pool.query('SELECT id, condiciones FROM webcobro.membresias_compras WHERE id = $1', [r.membresiaCompraId])).rows[0];
        return compra ? (await saldo(pool, compra, r.claseId)).disponibles : null;
    };
    const horarioReservable = async (id: unknown) => {
        if (typeof id !== 'string' || !objectId.test(id)) throw fallo(400, 'Elige una clase válida.');
        const h = await Horario.findById(id).select('_id nombreClase horaInicio fecha estatus').lean();
        if (!h || h.estatus !== 'activo') throw fallo(404, 'Clase no encontrada.');
        return { idHorario: String(h._id), nombreClase: h.nombreClase, horaInicio: h.horaInicio, fecha: h.fecha };
    };

    // GET /horarios/dias?cantidad=14 — tira de fechas (hoy incluido) con cuántas clases hay cada día.
    router.get('/horarios/dias', asyncHandler(async (req, res) => {
        const cantidad = Math.min(DIAS_MAXIMOS, Math.max(1, Number(req.query.cantidad) || 14));
        const hoy = fechaLocal();
        const { horarios } = await horariosVisibles({ fecha: { $gte: hoy, $lte: sumarDias(hoy, cantidad - 1) } });
        const porFecha = new Map<string, number>();
        for (const h of horarios) porFecha.set(h.fecha, (porFecha.get(h.fecha) ?? 0) + 1);
        res.json({ hoy, dias: Array.from({ length: cantidad }, (_, i) => {
            const fecha = sumarDias(hoy, i);
            return { fecha, diaSemana: diaSemana(fecha), esHoy: i === 0, clases: porFecha.get(fecha) ?? 0 };
        }) });
    }));

    // GET /horarios/:id — hoja de confirmación: cupo, si ya la reservó, cómo se pagaría y políticas.
    router.get('/horarios/:id', asyncHandler(async (req, res, next) => {
        if (!objectId.test(String(req.params.id))) return next(); // no es un id: otra ruta (p. ej. /horarios)
        const { horarios, precios } = await horariosVisibles({ _id: req.params.id });
        const h: any = horarios[0];
        if (!h) throw fallo(404, 'Clase no encontrada.');
        const id = String(h._id);
        const [ocupados, reservadas] = await Promise.all([ocupacion([id]), reservadasPor(clienteId(res), [id])]);
        const disponibles = Math.max(0, h.capacidadTotal - (ocupados.get(id) ?? 0));
        const inicio = instante(h.fecha, h.horaInicio);
        const estado = !inicio || inicio.getTime() <= Date.now() ? 'finalizada' : disponibles <= 0 ? 'llena' : 'disponible';
        const compra = await buscarCobertura(pool, clienteId(res), h.idClase, h.fecha);
        const balance = compra ? await saldo(pool, compra, h.idClase) : null;
        const precio = precios.get(h.idClase) ?? 0;
        const idReservacion = reservadas.get(id) ?? null;
        res.json({
            idHorario: id, idClase: h.idClase, clase: h.nombreClase, fecha: h.fecha, horaInicio: h.horaInicio, horaFin: h.horaFin,
            duracionMin: minutos(h.horaInicio, h.horaFin), entrenador: h.nombreEntrenador, entrenadorIniciales: iniciales(h.nombreEntrenador ?? ''),
            salon: h.salon, capacidad: h.capacidadTotal, ocupados: h.capacidadTotal - disponibles, disponibles, nivelCupo: nivelCupo(disponibles),
            estado, listaEsperaHabilitada: !!h.listaEsperaHabilitada,
            incluidaEnPaquete: !!compra, precio, pagoTipo: compra ? 'paquete' : 'recepcion',
            yaReservada: idReservacion !== null, idReservacion,
            reservable: idReservacion === null && (estado === 'disponible' || (estado === 'llena' && !!h.listaEsperaHabilitada)),
            pago: compra
                ? { tipo: 'paquete', monto: 0, accesosRestantesDespues: balance?.disponibles == null ? null : balance.disponibles - 1, accesosTotal: balance?.total ?? null }
                : { tipo: 'recepcion', monto: precio, accesosRestantesDespues: null, accesosTotal: null },
            politicas: POLITICAS,
        });
    }));

    // GET /reservaciones?tipo=proximas|historial — pantalla "Mis reservas" (dos pestañas con contadores).
    // Sin ?tipo se usa el listado paginado de consulta-movil.routes.ts.
    router.get('/reservaciones', asyncHandler(async (req, res, next) => {
        if (req.query.tipo === undefined) return next();
        if (!['proximas', 'historial', 'todas'].includes(String(req.query.tipo))) throw fallo(400, 'tipo debe ser proximas, historial o todas.');
        const todas = await cobro(req).listar(clienteId(res));
        const nombres = await entrenadores(todas);
        const ahora = new Date();
        const items = todas.map((r) => itemReserva(r, nombres.get(r.horarioId) ?? '', ahora));
        const clave = (i: ReturnType<typeof itemReserva>) => instante(i.fechaClase, i.horaInicio)?.getTime() ?? 0;
        const proximas = items.filter((i) => i.estado === 'proxima').sort((a, b) => clave(a) - clave(b));
        const historial = items.filter((i) => i.estado !== 'proxima').sort((a, b) => clave(b) - clave(a)).slice(0, MAX_HISTORIAL);
        res.json({
            conteo: { proximas: proximas.length, historial: historial.length },
            proximas: req.query.tipo === 'historial' ? [] : proximas,
            historial: req.query.tipo === 'proximas' ? [] : historial,
        });
    }));

    // GET /reservaciones/:id — detalle para "Ver QR".
    router.get('/reservaciones/:id', asyncHandler(async (req, res) => {
        const r = await cobro(req).obtener(clienteId(res), idReserva(req.params.id));
        if (!r) throw fallo(404, 'Reservación no encontrada.');
        res.json(await item(r));
    }));

    // POST /reservaciones { idHorario, cortesia? } — si la membresía la cubre queda pagada; si no, se paga en recepción
    // con el código. Con cortesia (CT-XXXXXX) la clase no tiene costo y el código queda usado.
    router.post('/reservaciones', asyncHandler(async (req, res) => {
        const cortesia = req.body?.cortesia === undefined || req.body?.cortesia === null || req.body?.cortesia === ''
            ? undefined : String(req.body.cortesia).trim().toUpperCase().replace(/^CT-?/, 'CT-');
        if (cortesia !== undefined && !/^CT-[A-Z0-9]{6}$/.test(cortesia)) throw fallo(400, 'El código de cortesía debe tener el formato CT-XXXXXX.');
        const horario = await horarioReservable(req.body?.idHorario);
        const r = await cobro(req).crear({ id: clienteId(res), nombre: String(res.locals.cliente.nombre) }, horario, cortesia ? { cortesia } : undefined);
        if (r.status >= 400) return responderError(res, r);
        const reservacion = r.body.reservacion;
        res.status(201).json({ ...await item(reservacion), mensaje: r.body.mensaje, accesosRestantes: await accesosRestantes(reservacion) });
    }));

    router.post('/reservaciones/:id/cancelar', asyncHandler(async (req, res) => {
        const r = await cobro(req).cancelar(clienteId(res), idReserva(req.params.id));
        if (r.status >= 400) return responderError(res, r);
        res.json({ ...await item(r.body.reservacion), mensaje: r.body.mensaje });
    }));

    // GET /reservaciones/:id/opciones-reagendar — hasta 6 horarios próximos de la misma clase con lugar.
    router.get('/reservaciones/:id/opciones-reagendar', asyncHandler(async (req, res) => {
        const id = clienteId(res);
        const r = await cobro(req).obtener(id, idReserva(req.params.id));
        if (!r) throw fallo(404, 'Reservación no encontrada.');
        if (!r.puedeReagendar) throw fallo(409, r.motivoNoReagendar ?? 'Esa reservación ya no se puede reagendar.');
        const hoy = fechaLocal();
        const { horarios } = await horariosVisibles({ nombreClase: r.class, fecha: { $gte: hoy, $lte: sumarDias(hoy, 30) } });
        const candidatos = horarios.filter((h: any) => String(h._id) !== r.horarioId);
        const ids = candidatos.map((h: any) => String(h._id));
        const [ocupados, reservadas] = await Promise.all([ocupacion(ids), reservadasPor(id, ids)]);
        const ahora = Date.now();
        const opciones = candidatos
            .map((h: any) => ({ h, disponibles: h.capacidadTotal - (ocupados.get(String(h._id)) ?? 0) }))
            .filter(({ h, disponibles }) => disponibles > 0 && !reservadas.has(String(h._id)) && (instante(h.fecha, h.horaInicio)?.getTime() ?? 0) > ahora)
            .slice(0, 6)
            .map(({ h, disponibles }) => ({ idHorario: String(h._id), clase: h.nombreClase, fecha: h.fecha, horaInicio: h.horaInicio, horaFin: h.horaFin,
                entrenador: h.nombreEntrenador, entrenadorIniciales: iniciales(h.nombreEntrenador ?? ''), disponibles }));
        res.json({ reservacion: await item(r), opciones });
    }));

    // POST /reservaciones/:id/reagendar { idHorario } — una sola vez, sin costo, misma clase.
    router.post('/reservaciones/:id/reagendar', asyncHandler(async (req, res) => {
        const id = idReserva(req.params.id);
        const horario = await horarioReservable(req.body?.idHorario);
        const r = await cobro(req).reagendar(clienteId(res), id, horario);
        if (r.status >= 400) return responderError(res, r);
        res.json({ ...await item(r.body.reservacion), mensaje: r.body.mensaje });
    }));

    // POST /reservaciones/:id/confirmar-asistencia — el cliente confirma que sí va a asistir.
    // Se puede desde 24 h antes y hasta 10 min antes de la clase, con lugar confirmado (no en lista de espera).
    router.post('/reservaciones/:id/confirmar-asistencia', asyncHandler(async (req, res) => {
        const r = await cobro(req).confirmar(clienteId(res), idReserva(req.params.id));
        if (r.status >= 400) return responderError(res, r);
        res.json({ ...await item(r.body.reservacion), mensaje: r.body.mensaje });
    }));

    // GET /invitaciones?fecha=AAAA-MM-DD — invitaciones del mes por cada membresía vigente que las incluye.
    router.get('/invitaciones', asyncHandler(async (req, res) => {
        const fecha = req.query.fecha === undefined ? fechaLocal() : String(req.query.fecha);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw fallo(400, 'Fecha inválida: usa AAAA-MM-DD.');
        const membresias = await cobro(req).invitaciones(clienteId(res), fecha);
        res.json({ mes: fecha.slice(0, 7), disponibles: membresias.reduce((a, m) => a + m.disponibles, 0), membresias });
    }));

    /*
     * POST /reservaciones/invitado { idHorario, invitado: { nombre, apellidos, correo, telefono, enfermedades, lesiones } }
     * El socio reserva un lugar para un invitado con una invitación de su membresía. El invitado se registra
     * como cliente con los mismos datos que el registro de la app (incluye salud); si su correo ya existe,
     * se usa ese cliente. La reservación queda a nombre del invitado, sin costo, con su propio código.
     */
    router.post('/reservaciones/invitado', asyncHandler(async (req, res) => {
        const anfitrion = clienteId(res);
        const horario = await horarioReservable(req.body?.idHorario);
        let datos: Record<string, any>;
        try { datos = normalizarCliente(req.body?.invitado ?? null); }
        catch (e) { throw fallo(400, `Datos del invitado: ${(e as Error).message}`); }
        if (datos.correo === String(res.locals.cliente.correo ?? '').trim().toLowerCase()) throw fallo(400, 'El invitado debe ser otra persona: usa su propio correo.');
        // Antes de registrar a nadie: ¿al socio le queda alguna invitación ese mes?
        const disponibles = (await cobro(req).invitaciones(anfitrion, horario.fecha)).filter((m) => m.disponibles > 0);
        if (!disponibles.length) throw fallo(409, 'No tienes invitaciones disponibles en ese mes. Tu membresía debe permitir invitados y estar vigente ese día.');
        const existente = (await pool.query(`SELECT id, nombre, activo FROM webcobro.clientes WHERE LOWER(BTRIM(correo)) = $1`, [datos.correo])).rows[0];
        if (existente && !existente.activo) throw fallo(409, 'Ese correo pertenece a un cliente inactivo. Pide al invitado que acuda a recepción.');
        if (existente && Number(existente.id) === anfitrion) throw fallo(400, 'El invitado debe ser otra persona.');
        const invitado = existente ?? (await pool.query(`INSERT INTO webcobro.clientes (nombre, correo, telefono, membresia, enfermedades, lesiones, fecha_nacimiento, origen_registro)
            VALUES ($1, $2, $3, 'Sin membresía', $4::text[], $5::text[], $6::date, 'app') RETURNING id, nombre`,
        [datos.nombre, datos.correo, datos.telefono ?? '', datos.enfermedades ?? [], datos.lesiones ?? [], datos.fecha_nacimiento ?? null])).rows[0];
        const r = await cobro(req).invitar(anfitrion, { id: Number(invitado.id), nombre: String(invitado.nombre) }, horario);
        if (r.status >= 400) return responderError(res, r);
        res.status(201).json({ ...await item(r.body.reservacion), mensaje: r.body.mensaje, invitadoRegistrado: !existente });
    }));

    // POST /membresias/:id/cancelar — cancela una membresía apartada (AP-XXXXX) que aún no se paga.
    router.post('/membresias/:id/cancelar', asyncHandler(async (req, res) => {
        if (!/^\d{1,12}$/.test(String(req.params.id))) throw fallo(404, 'Apartado no encontrado.');
        const db = await pool.connect();
        try {
            await db.query('BEGIN');
            const apartado = await apartados.cancelarApartado(db, String(req.params.id), clienteId(res));
            await db.query('COMMIT');
            res.json(apartado);
        } catch (e) { await db.query('ROLLBACK'); throw e; }
        finally { db.release(); }
    }));

    return router;
}
