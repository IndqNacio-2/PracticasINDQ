import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { admin, cobro, mensajeError } from '../lib/api';
import { claveDia, fechaCorta, hora12, hoyClave, iniciales, money } from '../lib/format';
import { useSesion } from '../shell/AppShell';
import { Icon, type IconName } from '../ui/Icon';
import { CobroDrawer, TicketDialog, type DatosPago, type Ticket } from '../ui/Cobro';
import { Avatar, Cargando, Drawer, ErrorBox, IB, Kpis, useCarga, useFeedback } from '../ui/kit';
import { colorClase, estadoDe, horas, type Horario, type Reservacion } from './Reservaciones';
import { apartados as apiApartados, clientes as apiClientes, compras as apiCompras, cortesias as apiCortesias, reservaciones as apiRes, type Apartado, type Compra, type Cortesia } from '../lib/datos';
import { optEntradas, optVigencia, VentaMembresia, type Membresia } from '../ui/VentaMembresia';

const RST: Record<string, string> = { pend: 'Pendiente', conf: 'Programada', asis: 'Asistió', noas: 'No asistió', canc: 'Cancelada' };
type CortesiaHallada = Cortesia & { usable: boolean; motivo: string | null };
type Hallazgo = { r: Reservacion } | { a: Apartado } | { ct: CortesiaHallada } | null;

export default function Recepcion() {
  const yo = useSesion();
  const nav = useNavigate();
  const { toast, confirmar } = useFeedback();
  const { data, error, loading, recargar } = useCarga(async () => {
    const [kpis, horarios, compras, clases, apartadas, membresias] = await Promise.all([
      cobro.get<{ ingresosHoy: number; clientesEsperados: number; totalReservas: number }>('/kpis').catch(() => ({ ingresosHoy: 0, clientesEsperados: 0, totalReservas: 0 })),
      admin.get<Horario[]>(`/horarios?fecha=${hoyClave()}&estatus=activo`).catch(() => [] as Horario[]),
      apiCompras.listar().catch(() => [] as Compra[]),
      admin.get<{ idClase: string; nombre: string; color?: string; estatus: string }[]>('/clases'),
      apiApartados.listar('apartada').catch(() => [] as Apartado[]),
      admin.get<Membresia[]>('/membresias').catch(() => [] as Membresia[]),
    ]);
    const bloqueados = (await apiClientes.listar().catch(() => [])).filter((c) => c.bloqueoApp?.activo).length;
    const res = (await apiRes.listar(horarios)).filter((r) => r.fechaClase === hoyClave());
    return { kpis, res, horarios, compras: compras.filter((c) => claveDia(new Date(c.fechaCreacion)) === hoyClave() || c.fechaInicio === hoyClave()), clases, apartadas, bloqueados,
      // Solo las que se pueden vender: activas y con clases (las mismas que ve la app).
      membresias: membresias.filter((m) => m.estatus === 'activo' && m.clasesIds?.length) };
  });
  const [codigo, setCodigo] = useState('');
  const [buscando, setBuscando] = useState(false);
  const [hallazgo, setHallazgo] = useState<Hallazgo>(null);
  const [codErr, setCodErr] = useState('');
  const [cobrarR, setCobrarR] = useState<Reservacion | null>(null);
  const [cobrarA, setCobrarA] = useState<Apartado | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  // Venta de membresías en recepción: elegir membresía → cobrar o apartar (misma mecánica que las clases).
  const [elegirMem, setElegirMem] = useState(false);
  const [vender, setVender] = useState<Membresia | null>(null);

  const buscar = async (valor = codigo) => {
    const c = valor.trim().toUpperCase().replace(/\s+/g, '');
    const m = /^(NU|PQ|CO|IN|AP)-?(\d{5})$/.exec(c) ?? /^(RSV|CT)-?([A-Z0-9]{6})$/.exec(c);
    if (!m) { setCodErr('Escribe un código con el formato NU-12345 (clase por pagar), PQ-12345 (clase con membresía), CO-12345 (reservación con cortesía), IN-12345 (invitado), AP-12345 (membresía apartada) o CT-XXXXXX (código de cortesía).'); return; }
    const cod = `${m[1]}-${m[2]}`;
    setCodigo(cod); setCodErr(''); setBuscando(true); setHallazgo(null);
    try {
      if (m[1] === 'CT') {
        try { setHallazgo({ ct: await apiCortesias.validar(cod) }); }
        catch (e) { setCodErr((e as { status?: number }).status === 404 ? `No existe una cortesía con el código ${cod}.` : mensajeError(e)); }
      } else if (m[1] === 'AP') {
        const a = await apiApartados.porCodigo(cod);
        if (a) setHallazgo({ a }); else setCodErr(`No existe una membresía apartada con el código ${cod}.`);
      } else setHallazgo({ r: await apiRes.porCodigo(cod, data?.horarios ?? []) });
    }
    catch (e) { setCodErr((e as { status?: number }).status === 404 ? `No existe una reservación con el código ${cod}.` : mensajeError(e)); }
    finally { setBuscando(false); }
  };

  const asistencia = async (r: Reservacion) => {
    if (!(await confirmar({ t: `¿Registrar asistencia de ${r.nombreCliente}?`, p: `${r.clase} de las ${hora12(horas(r.horaClase).ini)}`, y: 'Sí, registrar asistencia', tono: 'ok' }))) return;
    try {
      const { reservacion: x } = await apiRes.asistencia(r.idReservacion, data?.horarios ?? []);
      toast('Asistencia registrada', `${x.nombreCliente} · ${x.clase}`);
      if (hallazgo && 'r' in hallazgo && hallazgo.r.idReservacion === x.idReservacion) setHallazgo({ r: x });
      void recargar(true);
    } catch (e) { toast('No se pudo registrar', mensajeError(e), 'error'); }
  };

  const cobrarReserva = async (p: object) => {
    if (!cobrarR) return;
    try {
      const r = await cobro.post<{ ticket: Ticket }>('/cobros', { reservaId: Number(cobrarR.idReservacion), ...p });
      r.ticket.usuario = `${yo.nombre} ${yo.apellidos}`.trim();
      toast('Cobro registrado', `${cobrarR.nombreCliente} · ${cobrarR.clase}`);
      if (hallazgo && 'r' in hallazgo) setHallazgo({ r: { ...hallazgo.r, estadoPago: 'pagado' } });
      setCobrarR(null); setTicket(r.ticket); void recargar(true);
    } catch (e) { toast('No se pudo cobrar', mensajeError(e), 'error'); }
  };
  const cobrarApartada = async (p: DatosPago) => {
    if (!cobrarA) return;
    try {
      const r = await apiApartados.cobrar(cobrarA.idApartado, p);
      toast('Membresía cobrada', `${cobrarA.nombreCliente}: ${cobrarA.nombre} ya está activa.`);
      if (hallazgo && 'a' in hallazgo) setHallazgo({ a: { ...hallazgo.a, estado: 'cobrada' } });
      setCobrarA(null); setTicket(r.ticket); void recargar(true);
    } catch (e) { toast('No se pudo cobrar', mensajeError(e), 'error'); }
  };
  const apartadas = data?.apartadas ?? [];
  const res = data?.res ?? [];
  const vivas = res.filter((r) => r.estatus !== 'cancelada');
  const porCobrar = vivas.filter((r) => r.estadoPago !== 'pagado' && r.precio > 0 && ['pend', 'conf'].includes(estadoDe(r)) && r.estadoCupo !== 'espera');
  const vendidas = data?.compras ?? [];
  const ahora = new Date();
  const ses = (data?.horarios ?? []).slice().sort((a, b) => a.horaInicio.localeCompare(b.horaInicio));
  const minutos = (h: string) => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
  const nowMin = ahora.getHours() * 60 + ahora.getMinutes();
  const siguiente = ses.find((s) => minutos(s.horaInicio) > nowMin);

  const tarjetaReserva = (r: Reservacion) => {
    const e = estadoDe(r), porPagar = r.estadoPago !== 'pagado' && r.precio > 0 && (e === 'pend' || e === 'conf');
    const esHoy = r.fechaClase === hoyClave();
    return (
      <div className="nu-hit">
        <div className="rsum" style={{ paddingTop: 0 }}>
          <Avatar texto={iniciales(r.nombreCliente)} size={42} />
          <div><b>{r.nombreCliente}</b><small>Reservación <span className="rcode">{r.codigo}</span> · {r.origen === 'app' ? 'hecha en la app' : 'hecha en recepción'}</small></div>
          <div className="rline"><span><span className="cdot" style={{ background: colorClase(data?.clases ?? [], r.claseId || r.clase) }} /><b>{r.clase}</b></span>
            <span>{fechaCorta(r.fechaClase)} · <b>{hora12(horas(r.horaClase).ini)}</b></span><span>con {r.entrenador || 'Sin asignar'}</span>
            <span className={`pill st-${e}`}>{RST[e]}</span>
            <span>{r.estadoPago === 'pagado' ? (r.membresiaCompraId ? 'Cubierta con membresía' : 'Pagada') : r.precio > 0 ? <b style={{ color: 'var(--warn)' }}>Por pagar {money(r.precio)}</b> : 'Sin costo'}</span></div>
        </div>
        <div className="nu-hit-acts">
          {porPagar && r.estadoCupo !== 'espera' && <button className="btn acc" onClick={() => setCobrarR(r)}><Icon n="dinero" />Cobrar {money(r.precio)}</button>}
          {(e === 'pend' || e === 'conf') && esHoy && !porPagar && <button className="btn glass" onClick={() => asistencia(r)}><Icon n="on" />Registrar asistencia</button>}
          {!esHoy && (e === 'pend' || e === 'conf') && <span className="shint" style={{ margin: 0 }}>La asistencia se registra el día de la clase.</span>}
        </div>
      </div>
    );
  };

  const tarjetaApartado = (a: Apartado) => (
    <div className="nu-hit">
      <div className="rsum" style={{ paddingTop: 0 }}>
        <Avatar texto={iniciales(a.nombreCliente)} size={42} />
        <div><b>{a.nombreCliente}</b><small>Membresía <span className="rcode">{a.codigo}</span> · {a.origen === 'app' ? 'apartada en la app' : 'apartada en recepción'}</small></div>
        <div className="rline"><span><b>{a.nombre}</b></span><span>{optEntradas(a.opcion)} · {optVigencia(a.opcion)}</span>
          <span>{a.estado === 'apartada' ? <b style={{ color: 'var(--warn)' }}>Por pagar {money(a.precio)}</b> : a.estado === 'cobrada' ? 'Pagada' : 'Cancelada'}</span></div>
      </div>
      <div className="nu-hit-acts">{a.estado === 'apartada' && <button className="btn acc" onClick={() => setCobrarA(a)}><Icon n="dinero" />Cobrar {money(a.precio)}</button>}</div>
    </div>
  );

  const ECT: Record<string, string> = { disponible: 'Disponible', usada: 'Usada', cancelada: 'Cancelada', vencida: 'Vencida' };
  const tarjetaCortesia = (ct: CortesiaHallada) => (
    <div className="nu-hit">
      <div className="rsum" style={{ paddingTop: 0 }}>
        <Avatar texto="CT" size={42} />
        <div><b>{ct.descripcion}</b><small>Cortesía <span className="rcode">{ct.codigo}</span>{ct.destinatario ? ` · para ${ct.destinatario}` : ''}</small></div>
        <div className="rline"><span>Válida del {fechaCorta(ct.vigenteDesde)} al {fechaCorta(ct.vigenteHasta)}</span>
          <span><b style={{ color: ct.usable ? 'var(--ok)' : 'var(--warn)' }}>{ECT[ct.estado] ?? ct.estado}</b></span>
          {ct.uso && <span>Usada por <b>{ct.uso.cliente}</b> · {ct.uso.clase} {fechaCorta(ct.uso.fechaClase)} · <span className="rcode">{ct.uso.codigoReserva}</span></span>}</div>
      </div>
      <div className="nu-hit-acts">
        {ct.usable ? <button className="btn acc" onClick={() => nav(`/reservaciones?tipo=cortesia&codigo=${encodeURIComponent(ct.codigo)}`)}><Icon n="reservaciones" />Reservar con esta cortesía</button>
          : ct.uso?.codigoReserva ? <button className="btn glass" onClick={() => void buscar(ct.uso!.codigoReserva)}><Icon n="buscar" />Ver la reservación</button>
            : <span className="shint" style={{ margin: 0 }}>{ct.motivo}</span>}
      </div>
    </div>
  );

  const quick: [IconName, string, string, string][] = [
    ['reservaciones', 'Nueva reservación', 'Cliente, invitado de socio o cortesía.', '/reservaciones'],
    ['personaMas', 'Registrar cliente', 'Alta con salud, tutor y documentos si es menor.', '/clientes'],
    ['membresias', 'Vender membresía', 'Cobra o aparta una membresía para un cliente.', '#vender'],
    ['clases', 'Ver horarios', 'Agenda de clases y lugares disponibles.', '/clases'],
  ];

  return (
    <>
      <Kpis items={[
        // Sin importes cobrados: el corte de caja de recepción es a ciegas.
        { label: 'Confirmaron en la app', value: (data?.res ?? []).filter((r) => r.confirmoCliente && r.estatus !== 'cancelada').length, tono: 'accent', icon: 'app' },
        { label: 'Reservaciones de hoy', value: vivas.length, tono: 'blue', icon: 'reservaciones' },
        { label: 'Clases por cobrar hoy', value: porCobrar.length, tono: 'warn', icon: 'alerta' },
        { label: 'Membresías apartadas', value: apartadas.length, tono: 'purple', icon: 'membresias' },
        { label: 'Bloqueados en la app', value: data?.bloqueados ?? 0, tono: 'bad', icon: 'candado' },
      ]} />
      {error && <ErrorBox mensaje={error} onRetry={recargar} />}

      <div className="nu-desk">
        <section className="dc">
          <div className="dsech"><h3 className="dih"><span className="si"><Icon n="codigo" /></span>Buscar por código</h3><span className="dcount">NU · por pagar  ·  PQ · con membresía  ·  AP · membresía apartada  ·  CT · cortesía</span></div>
          <p className="shint" style={{ margin: '0 0 12px' }}>Pide al cliente el código de su reservación, de su membresía apartada o de su cortesía (en la app o en su comprobante).</p>
          <form className="nu-codebar" onSubmit={(e) => { e.preventDefault(); void buscar(); }}>
            <input className="mono" value={codigo} onChange={(e) => { setCodigo(e.target.value.toUpperCase()); setCodErr(''); }} placeholder="NU-12345, AP-12345 o CT-XXXXXX" aria-label="Código de reservación, membresía apartada o cortesía" autoComplete="off" maxLength={12} />
            <button className="btn acc" disabled={buscando}>{buscando ? <span className="nu-spin" /> : <Icon n="buscar" />}Buscar</button>
          </form>
          {codErr && <div className="nu-error" style={{ marginTop: 12 }}><Icon n="alerta" /><span>{codErr}</span></div>}
          {hallazgo && ('r' in hallazgo ? tarjetaReserva(hallazgo.r) : 'a' in hallazgo ? tarjetaApartado(hallazgo.a) : tarjetaCortesia(hallazgo.ct))}
        </section>
        <section className="dc">
          <div className="dsech"><h3 className="dih"><span className="si"><Icon n="flechaDer" /></span>Accesos rápidos</h3></div>
          <div className="dquick" style={{ gridTemplateColumns: 'repeat(2,1fr)' }}>
            {quick.map(([ic, t, d, to]) => (
              <button className="dq" key={t} onClick={() => (to === '#vender' ? setElegirMem(true) : nav(to))}><span className="qi"><Icon n={ic} /></span><span style={{ flex: 1 }}><b>{t}</b><small>{d}</small></span><span className="qa"><Icon n="flechaDer" /></span></button>
            ))}
          </div>
        </section>
      </div>

      <div className="sechrow" style={{ marginTop: 30 }}><h2 className="sech">Clases de hoy</h2><span className="clsub">{ses.length ? `${ses.length} sesiones` : ''}</span></div>
      {loading ? <Cargando /> : ses.length ? (
        <div className="dslots">
          {ses.map((s) => {
            const enCurso = minutos(s.horaInicio) <= nowMin && minutos(s.horaFin) > nowMin, pasada = minutos(s.horaFin) <= nowMin;
            const ocup = s.capacidadTotal - s.capacidadDisponible;
            return (
              <div key={s.idHorario} className={`dslot ${pasada ? 'past' : ''}`} style={{ ['--cc' as string]: colorClase(data?.clases ?? [], s.idClase) }}>
                <div className="top"><span className={`tag ${enCurso ? 'now' : s === siguiente ? 'next' : ''}`}>{enCurso ? 'En curso' : s === siguiente ? 'Siguiente' : pasada ? 'Terminó' : 'Programada'}</span><span className="hr">{hora12(s.horaInicio)}</span></div>
                <div className="bot"><b><span className="cdot" style={{ background: colorClase(data?.clases ?? [], s.idClase) }} />{s.nombreClase}</b><small>con {s.nombreEntrenador}</small>
                  <div className="barl"><span>{ocup} / {s.capacidadTotal} lugares</span></div>
                  <div className="bar"><i style={{ width: `${Math.min(100, (ocup / Math.max(1, s.capacidadTotal)) * 100)}%`, background: colorClase(data?.clases ?? [], s.idClase) }} /></div></div>
              </div>
            );
          })}
        </div>
      ) : <div className="dempty">Hoy no hay clases programadas.</div>}

      <div className="mvcols" style={{ marginTop: 30 }}>
        <div className="mvcol">
          <div className="mvch"><span className="mti sale">$</span><h3>Clases por cobrar hoy</h3><em>{porCobrar.length}</em></div>
          {porCobrar.length ? porCobrar.map((r) => (
            <div className="mvrow" key={r.idReservacion} style={{ gridTemplateColumns: '34px minmax(0,1fr) auto auto' }}>
              <Avatar texto={iniciales(r.nombreCliente)} size={34} />
              <div className="mvt"><b>{r.nombreCliente}</b><small><span className="rcode">{r.codigo}</span> · {r.clase} {hora12(horas(r.horaClase).ini)} · {r.origen === 'app' ? 'App' : 'Recepción'}</small></div>
              <div className="mvq">{money(r.precio)}</div>
              <IB icon="dinero" kind="mv" tip="Cobrar" onClick={() => setCobrarR(r)} />
            </div>
          )) : <div className="mvempty"><b>Todo cobrado</b><span>No hay clases pendientes de pago hoy.</span></div>}
        </div>
        <div className="mvcol">
          <div className="mvch"><span className="mti in" style={{ background: 'var(--purple-bg)', color: 'var(--purple)' }}>PQ</span><h3>Membresías vendidas hoy</h3><em>{vendidas.length}</em></div>
          {vendidas.length ? vendidas.slice(0, 10).map((c) => (
            <div className="mvrow" key={c.idCompra} style={{ gridTemplateColumns: '34px minmax(0,1fr) auto' }}>
              <Avatar texto={iniciales(c.nombreCliente)} size={34} />
              <div className="mvt"><b>{c.nombreCliente}</b><small><span className="rcode">{c.folio}</span> · {c.condiciones.nombre} · {optEntradas(c.condiciones.opcion)}</small></div>
              <div className="mvq">{money(c.precio)}</div>
            </div>
          )) : <div className="mvempty"><b>Sin ventas hoy</b><span>Aquí verás las membresías que se vendan en recepción.</span></div>}
        </div>
      </div>

      <div className="mvcols" style={{ marginTop: 30, gridTemplateColumns: '1fr' }}>
        <div className="mvcol">
          <div className="mvch"><span className="mti in" style={{ background: 'var(--blue-bg, var(--purple-bg))', color: 'var(--blue, var(--purple))' }}>AP</span><h3>Membresías apartadas por cobrar</h3><em>{apartadas.length}</em></div>
          {apartadas.length ? apartadas.slice(0, 10).map((a) => (
            <div className="mvrow" key={a.idApartado} style={{ gridTemplateColumns: '34px minmax(0,1fr) auto auto' }}>
              <Avatar texto={iniciales(a.nombreCliente)} size={34} />
              <div className="mvt"><b>{a.nombreCliente}</b><small><span className="rcode">{a.codigo}</span> · {a.nombre} · {optEntradas(a.opcion)} · {a.origen === 'app' ? 'App' : 'Recepción'}</small></div>
              <div className="mvq">{money(a.precio)}</div>
              <IB icon="dinero" kind="mv" tip="Cobrar" onClick={() => setCobrarA(a)} />
            </div>
          )) : <div className="mvempty"><b>Sin apartados</b><span>Aquí verás las membresías apartadas desde la app o en recepción.</span></div>}
        </div>
      </div>

      <div className="sechrow" style={{ marginTop: 30 }}><h2 className="sech">Llegadas de hoy</h2></div>
      <table className="rtab">
        <thead><tr><th>Horario</th><th>Cliente</th><th>Clase</th><th>Estatus</th><th className="r">Acciones</th></tr></thead>
        <tbody>{vivas.length ? vivas.sort((a, b) => a.horaClase.localeCompare(b.horaClase)).map((r) => {
          const e = estadoDe(r), porPagar = r.estadoPago !== 'pagado' && r.precio > 0 && (e === 'pend' || e === 'conf');
          return (
            <tr key={r.idReservacion} className="r">
              <td><div className="rtime"><b>{hora12(horas(r.horaClase).ini)}</b><small>a {hora12(horas(r.horaClase).fin)}</small></div></td>
              <td><div className="rcli"><Avatar texto={iniciales(r.nombreCliente)} /><div><b>{r.nombreCliente}</b><span className="rcode">{r.codigo}</span></div></div></td>
              <td><div className="rcls"><b><span className="cdot" style={{ background: colorClase(data?.clases ?? [], r.claseId || r.clase) }} />{r.clase}</b><small>con {r.entrenador}</small></div></td>
              <td><span className={`pill st-${e}`}>{RST[e]}</span>{porPagar && <span className="rgtag" style={{ color: 'var(--warn)' }}><Icon n="dinero" />Por pagar</span>}</td>
              <td><div className="acts">
                {porPagar && r.estadoCupo !== 'espera' && <IB icon="dinero" kind="mv" tip={`Cobrar ${money(r.precio)}`} onClick={() => setCobrarR(r)} />}
                <IB icon="on" kind="on" tip="Registrar asistencia" na={!(e === 'pend' || e === 'conf') ? 'Ya no está pendiente' : porPagar ? 'Primero cobra la clase' : r.estadoCupo === 'espera' ? 'Está en lista de espera' : ''} onClick={() => asistencia(r)} />
              </div></td>
            </tr>
          );
        }) : <tr className="emptyrow"><td colSpan={5}><b>Sin llegadas</b>No hay reservaciones para hoy.</td></tr>}</tbody>
      </table>

      <CobroDrawer mixto open={!!cobrarR} onClose={() => setCobrarR(null)} titulo="Cobrar clase" sub={cobrarR?.codigo} total={cobrarR?.precio ?? 0} onCobrar={cobrarReserva}
        resumen={cobrarR && <div className="rsum" style={{ paddingTop: 0 }}><Avatar texto={iniciales(cobrarR.nombreCliente)} size={42} /><div><b>{cobrarR.nombreCliente}</b><small>Reservación <span className="rcode">{cobrarR.codigo}</span></small></div>
          <div className="rline"><span><b>{cobrarR.clase}</b></span><span>{fechaCorta(cobrarR.fechaClase)} · {hora12(horas(cobrarR.horaClase).ini)}</span></div></div>} />
      <CobroDrawer mixto open={!!cobrarA} onClose={() => setCobrarA(null)} titulo="Cobrar membresía apartada" sub={cobrarA?.codigo} total={cobrarA?.precio ?? 0} onCobrar={cobrarApartada}
        resumen={cobrarA && <div className="rsum" style={{ paddingTop: 0 }}><Avatar texto={iniciales(cobrarA.nombreCliente)} size={42} /><div><b>{cobrarA.nombreCliente}</b><small>Membresía <span className="rcode">{cobrarA.codigo}</span></small></div>
          <div className="rline"><span><b>{cobrarA.nombre}</b></span><span>{optEntradas(cobrarA.opcion)} · {optVigencia(cobrarA.opcion)}</span></div></div>} />
      <Drawer open={elegirMem} onClose={() => setElegirMem(false)} title="Vender membresía" sub="Elige la membresía; después eliges al cliente y la presentación.">
        <div className="lbl">Membresías a la venta</div>
        {(data?.membresias ?? []).length ? (data?.membresias ?? []).map((m) => {
          const costos = m.opciones.map((o) => o.costo).filter((x): x is number => x !== null);
          return (
            <button type="button" key={m.idMembresia} className="dq" style={{ width: '100%', marginBottom: 10 }} onClick={() => { setElegirMem(false); setVender(m); }}>
              <span className="qi"><Icon n="membresias" /></span>
              <span style={{ flex: 1, textAlign: 'left' }}><b>{m.nombre}</b><small>{m.opciones.length} {m.opciones.length === 1 ? 'presentación' : 'presentaciones'}{costos.length ? ` · desde ${money(Math.min(...costos))}` : ''}{m.complementos?.invitaciones ? ` · ${m.complementos.invitaciones} invitados al mes` : ''}</small></span>
              <span className="qa"><Icon n="flechaDer" /></span>
            </button>
          );
        }) : <div className="dempty">No hay membresías activas a la venta.</div>}
      </Drawer>
      <VentaMembresia open={!!vender} membresia={vender} onClose={() => setVender(null)}
        onVendida={(t) => { setVender(null); setTicket(t); void recargar(true); }}
        onApartada={(a) => { setVender(null); toast('Membresía apartada', `${a.nombreCliente}: ${a.nombre} · código ${a.codigo}. Se cobra al pagar en recepción.`); void recargar(true); }} />
      <TicketDialog ticket={ticket} onClose={() => setTicket(null)} />
    </>
  );
}
