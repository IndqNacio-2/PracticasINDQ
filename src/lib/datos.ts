// Adaptadores entre las pantallas y los contratos de la API.
// Clientes, reservaciones y compras de membresía viven en Cobro (PostgreSQL, esquema webcobro);
// los horarios, clases y catálogos siguen en Administrativa (MongoDB). Aquí se traducen los
// nombres de Cobro (client, class, time, status…) a los que usan las pantallas.
import { admin, cobro } from './api';
import type { Opcion } from '../ui/VentaMembresia';

/* ============================ Clientes ============================ */

export const DOCS_MENOR: [string, string][] = [
  ['actaNacimiento', 'Acta de nacimiento del menor'],
  ['ineTutor', 'INE del padre, madre o tutor'],
  ['curpMenor', 'CURP del menor'],
  ['credencialEscolar', 'Credencial escolar del menor'],
];

export interface MembresiaComprada { id: string; nombre: string; fechaInicio: string; fechaFin: string }

export interface Cliente {
  idUsuario: string;
  nombre: string;
  apellidos: string;
  correo: string;
  telefono?: string;
  codigoAcceso: string;
  estatus: 'activo' | 'inactivo';
  fechaNacimiento?: string;
  tutor?: { nombreCompleto: string; claveElector: string } | null;
  documentosMenor?: Record<string, boolean> | null;
  menorValidado?: boolean;
  enfermedades: string[];
  lesiones: string[];
  membresias: MembresiaComprada[];
  // Mismo cliente en la web y en la app: origen indica dónde se dio de alta (web = recepción,
  // movil = autorregistro). appActiva = ya tiene contraseña en la app (undefined si no se sabe).
  origenRegistro?: 'web' | 'movil';
  appActiva?: boolean;
  bloqueoApp?: { activo?: boolean; desde?: string; motivo?: string; codigoReservacion?: string } | null;
}

interface ClienteCobro {
  id: number; nombre: string; membresia?: string; telefono?: string | null; correo?: string | null; activo: boolean;
  enfermedades?: string[] | null; lesiones?: string[] | null; fechaNacimiento?: string | null;
  nombreTutor?: string | null; claveElectorTutor?: string | null; estadoDocumentacion?: 'pendiente' | 'validada' | null;
  documentosMenor?: Record<string, boolean> | null;
  membresiasCompradas?: { id: number | string; nombre: string; fechaInicio: string; fechaFin: string }[];
  codigo?: string | null;
  origenRegistro?: 'web' | 'app'; appActiva?: boolean;
  bloqueoApp?: { activo?: boolean; desde?: string; motivo?: string; codigoReservacion?: string } | null;
}

/** Cobro guarda el nombre completo en una sola columna: se separa en nombre(s) y apellidos para el formulario. */
export function partirNombre(completo: string): [string, string] {
  const p = completo.trim().split(/\s+/).filter(Boolean);
  if (p.length <= 1) return [p[0] ?? '', ''];
  if (p.length === 2) return [p[0], p[1]];
  return [p.slice(0, p.length - 2).join(' '), p.slice(-2).join(' ')];
}

export function aCliente(c: ClienteCobro): Cliente {
  const [nombre, apellidos] = partirNombre(c.nombre ?? '');
  const tutor = c.nombreTutor ? { nombreCompleto: c.nombreTutor, claveElector: c.claveElectorTutor ?? '' } : null;
  return {
    idUsuario: String(c.id),
    nombre, apellidos,
    correo: c.correo ?? '',
    telefono: c.telefono ?? '',
    codigoAcceso: c.codigo ?? `CLI-${c.id}`,
    estatus: c.activo === false ? 'inactivo' : 'activo',
    fechaNacimiento: c.fechaNacimiento ?? '',
    tutor,
    documentosMenor: c.documentosMenor ?? null,
    menorValidado: c.estadoDocumentacion === 'validada',
    enfermedades: c.enfermedades ?? [],
    lesiones: c.lesiones ?? [],
    membresias: (c.membresiasCompradas ?? []).map((m) => ({ ...m, id: String(m.id) })),
    origenRegistro: c.origenRegistro === 'app' ? 'movil' : 'web',
    appActiva: c.appActiva,
    bloqueoApp: c.bloqueoApp?.activo ? c.bloqueoApp : null,
  };
}

export interface DatosCliente {
  nombre: string; apellidos: string; correo: string; telefono: string; fechaNacimiento: string; activo: boolean;
  enfermedades: string[]; lesiones: string[];
  menor: { nombreTutor: string; claveElectorTutor: string; validado: boolean; documentos: Record<string, boolean> } | null;
}

function cuerpoCliente(d: DatosCliente) {
  return {
    nombre: `${d.nombre.trim()} ${d.apellidos.trim()}`.trim().replace(/\s+/g, ' '),
    correo: d.correo.trim().toLowerCase(),
    telefono: d.telefono,
    fechaNacimiento: d.fechaNacimiento,
    activo: d.activo,
    enfermedades: d.enfermedades,
    lesiones: d.lesiones,
    nombreTutor: d.menor?.nombreTutor ?? '',
    claveElectorTutor: d.menor?.claveElectorTutor ?? '',
    estadoDocumentacion: d.menor?.validado ? 'validada' : 'pendiente',
    ...(d.menor ? { documentosMenor: d.menor.documentos } : {}),
  };
}

export const clientes = {
  listar: async () => (await cobro.get<ClienteCobro[]>('/clientes')).map(aCliente),
  crear: async (d: DatosCliente) => aCliente((await cobro.post<{ cliente: ClienteCobro }>('/clientes', cuerpoCliente(d))).cliente),
  actualizar: async (id: string, d: DatosCliente) => aCliente((await cobro.patch<{ cliente: ClienteCobro }>(`/clientes/${id}`, cuerpoCliente(d))).cliente),
  activo: async (id: string, activo: boolean) => aCliente((await cobro.patch<{ cliente: ClienteCobro }>(`/clientes/${id}`, { activo })).cliente),
  /** Levanta el bloqueo de la app por inasistencia (recepción o administrador). */
  desbloquear: async (id: string) => aCliente((await cobro.patch<{ cliente: ClienteCobro }>(`/clientes/${id}/desbloquear-app`)).cliente),
};

/** Catálogos de enfermedades y lesiones (solo lectura): lo que no esté aquí se guarda como adicional del cliente. */
export interface ItemCatalogo { id: string; nombre: string }
export const catalogoSalud = (tipo: 'enfermedades' | 'lesiones') => admin.get<ItemCatalogo[]>(`/salud/${tipo}`).catch(() => [] as ItemCatalogo[]);

/** Membresía con la vigencia más lejana del cliente (o null). */
export function membresiaDe(c: Cliente) {
  if (!c.membresias.length) return null;
  return [...c.membresias].sort((a, b) => b.fechaFin.localeCompare(a.fechaFin))[0];
}

/* ========================= Reservaciones ========================= */

export interface Reservacion {
  idReservacion: string; codigo?: string; tipo: 'cliente' | 'visitante'; idCliente: string; nombreCliente: string; idHorario: string;
  clase: string; claseId?: string; entrenador: string; horaClase: string; fechaClase: string;
  estatus: 'pendiente' | 'confirmada' | 'cancelada' | 'no_asistio';
  asistenciaConfirmada: boolean; estadoCupo: 'confirmada' | 'espera'; origen: 'recepcion' | 'app'; precio: number; estadoPago: 'pendiente' | 'pagado';
  reagendada: boolean; membresiaCompraId?: string; fechaCreacion?: string;
  puedeCancelar?: boolean; puedeReagendar?: boolean; motivoNoCancelar?: string | null; motivoNoReagendar?: string | null;
  /** El cliente confirmó desde la app que sí va a asistir. */
  confirmoCliente?: boolean;
  /** Invitado de un socio (usa una invitación de su membresía). */
  invitadoPor?: { idCliente: string; nombre: string } | null;
  /** Código de cortesía con el que se reservó (clase sin costo). */
  cortesia?: string | null;
}

interface ReservaCobro {
  id: number; client: string; type: 'cliente' | 'visitante'; class: string; membresiaCompraId?: number | null; claseId?: string | null;
  clienteId?: number | null; paymentStatus?: string | null; horaFin?: string | null; attendanceStatus?: string; time: string; status: string;
  price: number; fecha: string; horarioId?: string | null; capacityStatus?: 'confirmada' | 'espera' | null; codigo?: string | null; origen?: string | null;
  reagendada?: boolean | null; creadoEn?: string | null;
  puedeCancelar?: boolean; puedeReagendar?: boolean; motivoNoCancelar?: string | null; motivoNoReagendar?: string | null;
  confirmadaClienteEn?: string | null; invitadoPor?: number | null; invitadoPorNombre?: string | null; cortesiaCodigo?: string | null;
}

/** Horario mínimo para completar coach y clase de cada reservación. */
interface HorarioRef { idHorario: string; idClase: string; nombreEntrenador: string }

export function aReservacion(r: ReservaCobro, horarios: HorarioRef[] = []): Reservacion {
  const h = horarios.find((x) => x.idHorario === r.horarioId);
  const cupo = r.capacityStatus === 'espera' ? 'espera' : 'confirmada';
  return {
    idReservacion: String(r.id),
    codigo: r.codigo ?? undefined,
    tipo: r.type,
    idCliente: r.clienteId ? String(r.clienteId) : '',
    nombreCliente: r.client,
    idHorario: r.horarioId ?? '',
    clase: r.class,
    claseId: r.claseId ?? h?.idClase,
    entrenador: h?.nombreEntrenador ?? '',
    horaClase: r.horaFin ? `${r.time} - ${r.horaFin}` : r.time,
    fechaClase: r.fecha,
    estatus: r.status === 'cancelado' ? 'cancelada' : r.status === 'no_asistio' ? 'no_asistio' : cupo === 'confirmada' ? 'confirmada' : 'pendiente',
    asistenciaConfirmada: r.status === 'asistido',
    estadoCupo: cupo,
    origen: r.origen === 'app' ? 'app' : 'recepcion',
    precio: Number(r.price ?? 0),
    estadoPago: r.paymentStatus === 'pagado' || r.status === 'pagado' ? 'pagado' : 'pendiente',
    reagendada: !!r.reagendada,
    membresiaCompraId: r.membresiaCompraId ? String(r.membresiaCompraId) : undefined,
    fechaCreacion: r.creadoEn ?? undefined,
    puedeCancelar: r.puedeCancelar, puedeReagendar: r.puedeReagendar,
    motivoNoCancelar: r.motivoNoCancelar, motivoNoReagendar: r.motivoNoReagendar,
    confirmoCliente: !!r.confirmadaClienteEn,
    invitadoPor: r.invitadoPor ? { idCliente: String(r.invitadoPor), nombre: r.invitadoPorNombre ?? '' } : null,
    cortesia: r.cortesiaCodigo ?? null,
  };
}

interface RespuestaReserva { mensaje?: string; reservacion: ReservaCobro; promovida?: ReservaCobro | null }
const conPromovida = (r: RespuestaReserva, horarios: HorarioRef[]) => ({
  reservacion: aReservacion(r.reservacion, horarios),
  promovida: r.promovida ? aReservacion(r.promovida, horarios) : null,
  mensaje: r.mensaje ?? '',
});

export const reservaciones = {
  listar: async (horarios: HorarioRef[] = []) => (await cobro.get<ReservaCobro[]>('/reservas')).map((r) => aReservacion(r, horarios)),
  porCodigo: async (codigo: string, horarios: HorarioRef[] = []) => aReservacion(await cobro.get<ReservaCobro>(`/reservas/codigo/${encodeURIComponent(codigo)}`), horarios),
  /** invitadoPor: id del socio que invita (usa una invitación de su membresía). cortesia: código CT-XXXXXX. */
  crear: async (d: { horario: { idHorario: string; nombreClase: string; horaInicio: string; fecha: string }; cliente: { id: string; nombre: string }; invitadoPor?: string; cortesia?: string }, horarios: HorarioRef[] = []) => {
    const r = await cobro.post<RespuestaReserva>('/reservas', {
      // Solo clientes registrados pueden reservar.
      client: d.cliente.nombre, type: 'cliente', clienteId: Number(d.cliente.id),
      ...(d.invitadoPor ? { invitadoPor: Number(d.invitadoPor) } : {}),
      ...(d.cortesia ? { cortesia: d.cortesia } : {}),
      class: d.horario.nombreClase, time: d.horario.horaInicio, fecha: d.horario.fecha, horarioId: d.horario.idHorario, origen: 'recepcion',
    });
    return { ...conPromovida({ reservacion: r.reservacion }, horarios), mensaje: r.mensaje ?? '' };
  },
  asistencia: async (id: string, horarios: HorarioRef[] = []) => conPromovida(await cobro.patch<RespuestaReserva>(`/reservas/${id}`, { status: 'asistido' }), horarios),
  cancelar: async (id: string, horarios: HorarioRef[] = []) => conPromovida(await cobro.patch<RespuestaReserva>(`/reservas/${id}`, { status: 'cancelado' }), horarios),
  reagendar: async (id: string, horario: { idHorario: string; fecha: string }, horarios: HorarioRef[] = []) =>
    conPromovida(await cobro.post<RespuestaReserva>(`/reservas/${id}/reagendar`, { horarioId: horario.idHorario, fecha: horario.fecha }), horarios),
};

/* ===================== Compras de membresía ===================== */

export interface Compra {
  idCompra: string; folio: string; idCliente: string; nombreCliente: string; idMembresia: string;
  vigencia: 'por_iniciar' | 'vigente' | 'vencida'; fechaInicio: string; fechaFin: string; precio: number; metodoPago: string;
  condiciones: { nombre: string; opcion: Opcion }; fechaCreacion: string;
}

export const compras = {
  listar: () => cobro.get<Compra[]>('/membresias/compras'),
  ticket: (id: string) => cobro.get<import('../ui/Cobro').Ticket>(`/membresias/compras/${id}/ticket`),
};

/* =================== Membresías apartadas (AP) =================== */

export interface Apartado {
  idApartado: string; codigo: string; idCliente: string; nombreCliente: string; idMembresia: string; idOpcion: string;
  nombre: string; opcion: Opcion; precio: number; origen: 'recepcion' | 'app'; estado: 'apartada' | 'cobrada' | 'cancelada';
  idCompra: string | null; fechaCreacion: string;
}

/** Código de apartado de membresía: AP-12345. */
export const esCodigoApartado = (c: string) => /^AP-?\d{5}$/i.test(c.trim());

export const apartados = {
  listar: (estado?: Apartado['estado']) => cobro.get<Apartado[]>(`/membresias/apartadas${estado ? `?estado=${estado}` : ''}`),
  porCodigo: async (codigo: string) => {
    const limpio = codigo.trim().toUpperCase().replace(/^AP-?/, 'AP-');
    return (await cobro.get<Apartado[]>(`/membresias/apartadas?codigo=${encodeURIComponent(limpio)}`))[0] ?? null;
  },
  crear: (d: { clienteId: number; membresiaId: string; opcionId: string; solicitudId: string }) => cobro.post<Apartado>('/membresias/apartadas', d),
  cobrar: (id: string, pago: import('../ui/Cobro').DatosPago & { fechaInicio?: string }) =>
    cobro.post<{ compraId: string; ticket: import('../ui/Cobro').Ticket }>(`/membresias/apartadas/${id}/cobrar`, pago),
  cancelar: (id: string) => cobro.patch<Apartado>(`/membresias/apartadas/${id}/cancelar`),
};

/* ======================= Invitados de socios ======================= */

export interface InvitacionesMes {
  mes: string; disponibles: number;
  membresias: { idCompra: string; nombre: string; mes: string; clasesIds: string[]; total: number; usadas: number; disponibles: number }[];
}
/** Invitaciones que le quedan a un socio en el mes de `fecha` (AAAA-MM-DD). */
export const invitaciones = (idCliente: string, fecha: string) => cobro.get<InvitacionesMes>(`/clientes/${idCliente}/invitaciones?fecha=${fecha}`);

/* ============================ Cortesías ============================ */

export interface Cortesia {
  idCortesia: string; codigo: string; descripcion: string; destinatario: string; vigenteDesde: string; vigenteHasta: string;
  estado: 'disponible' | 'usada' | 'cancelada' | 'vencida'; lote: string; fechaCreacion: string; fechaUso: string | null;
  uso: { idReservacion: string; cliente: string; clase: string; fechaClase: string; horaClase: string; codigoReserva: string } | null;
}
export const esCodigoCortesia = (c: string) => /^CT-?[0-9A-Z]{6}$/i.test(c.trim());
export const cortesias = {
  listar: () => cobro.get<Cortesia[]>('/cortesias'),
  validar: (codigo: string, fecha?: string) =>
    cobro.get<Cortesia & { usable: boolean; motivo: string | null }>(`/cortesias/codigo/${encodeURIComponent(codigo.trim().toUpperCase())}${fecha ? `?fecha=${fecha}` : ''}`),
  emitir: (d: { cantidad: number; descripcion: string; destinatario: string; vigenteDesde: string; vigenteHasta: string }) => cobro.post<Cortesia[]>('/cortesias', d),
  cancelar: (id: string) => cobro.patch<Cortesia>(`/cortesias/${id}/cancelar`),
};

/* ===================== Caja: gastos, ingresos y corte ===================== */

export type AreaCaja = 'recepcion' | 'punto_venta';
export const AREA_CAJA: Record<AreaCaja, string> = { recepcion: 'Recepción', punto_venta: 'Punto de venta' };
export interface MovimientoCaja {
  idMovimiento: string; area: AreaCaja; tipo: 'gasto' | 'ingreso'; concepto: string; categoria: string; monto: number;
  metodoPago: 'efectivo' | 'tarjeta' | 'transferencia'; comprobante: string; nota: string; registradoPor: string; registradoNombre: string;
  estado: 'activo' | 'cancelado'; enCorte: boolean; fecha: string;
}
export interface Denominacion { clave: string; valor: number }
export interface VentasUsuario { nombre: string; cantidad: number; total: number }
export interface ResumenMetodos { cantidad: number; total: number; efectivo: number; tarjeta: number; transferencia: number }
/** Lo que ve quien hace el corte: solo lo que declaró. */
export interface ReciboCorte {
  idCorte: string; folio: string; area: AreaCaja; areaNombre: string; fecha: string;
  declarado: { efectivo: number; vouchers: number; cantidadVouchers: number; transferencias?: number; cantidadTransferencias?: number }; mensaje?: string;
}
/** Reporte completo del corte (solo administradores). */
export interface ReporteCorte {
  idCorte: string; folio: string; area: AreaCaja; areaNombre: string; fecha: string; desde: string | null;
  registradoPor: string; registradoNombre: string; nota: string;
  declarado: { efectivo: number; vouchers: number; transferencias?: number; denominaciones: Record<string, number>; listaVouchers: { monto: number; operacion: string }[]; listaTransferencias?: { monto: number; operacion: string }[] };
  sistema: { ventas: ResumenMetodos; gastos: ResumenMetodos; ingresos: ResumenMetodos; porUsuario?: VentasUsuario[] };
  esperado: { efectivo: number; vouchers: number; transferencias?: number };
  diferencia: { efectivo: number; vouchers: number; transferencias?: number; total: number };
  correoEnviado: boolean;
  movimientos?: MovimientoCaja[];
  /** Cobros del corte con el importe por método (un pago con varios métodos se reparte). */
  cobros?: CobroCorte[];
}
export interface CobroCorte {
  folio: string; fecha: string; concepto: string; metodo: string; referencia: string;
  total: number; efectivo: number; tarjeta: number; transferencia: number;
}
const query = (q: Record<string, string | undefined>) => new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]).toString();
export const caja = {
  configuracion: () => admin.get<{ categorias: { gasto: string[]; ingreso: string[] }; areaPropia: AreaCaja | null }>('/caja/configuracion'),
  movimientos: (q: { area?: AreaCaja | ''; tipo?: string } = {}) => admin.get<MovimientoCaja[]>(`/caja/movimientos?${query(q)}`),
  registrar: (d: { area?: AreaCaja; tipo: 'gasto' | 'ingreso'; concepto: string; categoria: string; monto: string; metodoPago: string; comprobante: string; nota: string }) =>
    admin.post<MovimientoCaja>('/caja/movimientos', d),
  cancelar: (id: string) => admin.patch<MovimientoCaja>(`/caja/movimientos/${id}/cancelar`),
};
export const cortes = {
  configuracion: () => admin.get<{ denominaciones: Denominacion[]; areaPropia: AreaCaja | null }>('/cortes/configuracion'),
  enviar: (d: { area?: AreaCaja; denominaciones: Record<string, number>; vouchers: { monto: string; operacion: string }[]; transferencias: { monto: string; operacion: string }[]; nota: string }) => admin.post<ReciboCorte>('/cortes', d),
  mios: () => admin.get<ReciboCorte[]>('/cortes/mios'),
  reportes: (q: { area?: AreaCaja | ''; desde?: string; hasta?: string } = {}) => admin.get<ReporteCorte[]>(`/cortes?${query(q)}`),
  detalle: (id: string) => admin.get<ReporteCorte>(`/cortes/${id}`),
  enCurso: () => admin.get<{ area: AreaCaja; areaNombre: string; desde: string; ventas: ResumenMetodos; gastos: ResumenMetodos; ingresos: ResumenMetodos; porUsuario: VentasUsuario[] }[]>('/cortes/en-curso'),
};
