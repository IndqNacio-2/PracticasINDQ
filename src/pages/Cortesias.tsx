import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { mensajeError } from '../lib/api';
import { cortesias as api, type Cortesia } from '../lib/datos';
import { claveDia, deClave, fechaCorta, hora12, hoyClave, money, norm, sumarDias, hoy } from '../lib/format';
import { useSesion } from '../shell/AppShell';
import { Icon } from '../ui/Icon';
import { Cargando, Drawer, DrawerFooter, EmptyRow, ErrorBox, Field, IB, Kpis, Search, SecHead, Tabs, useCarga, useFeedback } from '../ui/kit';

/*
 * Cortesías: códigos CT-XXXXXX para tomar UNA clase sin costo. Tienen vigencia y se usan una sola vez.
 * Quien llega con una cortesía se registra como cliente y recepción le reserva la clase con el código
 * (Reservaciones > Nueva reservación > Cortesía). Ocupa un lugar en la clase como cualquier reservación.
 */

const ESTADO: Record<Cortesia['estado'], [string, string]> = {
  disponible: ['Disponible', 'st-conf'], usada: ['Usada', 'st-asis'], vencida: ['Vencida', 'st-noas'], cancelada: ['Cancelada', 'st-canc'],
};
type Est = 'all' | Cortesia['estado'];
const VIGENCIAS: [number, string][] = [[7, '1 semana'], [15, '15 días'], [30, '1 mes'], [90, '3 meses']];

export default function Cortesias() {
  const yo = useSesion();
  const esAdmin = yo.rol === 'administrador';
  const navegar = useNavigate();
  const { toast, confirmar } = useFeedback();
  const { data, setData, error, loading, recargar } = useCarga(() => api.listar());
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<Est>('disponible');
  const [abierto, setAbierto] = useState(false);
  const [f, setF] = useState({ cantidad: '1', descripcion: '', destinatario: '', desde: hoyClave(), hasta: claveDia(sumarDias(hoy(), 30)) });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [guardando, setGuardando] = useState(false);
  const [emitidas, setEmitidas] = useState<Cortesia[] | null>(null);

  const todas = data ?? [];
  const Q = useMemo(() => todas.filter((c) => !q || norm(`${c.codigo} ${c.descripcion} ${c.destinatario} ${c.uso?.cliente ?? ''}`).includes(norm(q))), [todas, q]);
  const L = Q.filter((c) => tab === 'all' || c.estado === tab);
  const cuenta = (e: Cortesia['estado']) => todas.filter((c) => c.estado === e).length;
  const t0 = hoy();
  const usadasMes = todas.filter((c) => c.fechaUso && new Date(c.fechaUso).getMonth() === t0.getMonth() && new Date(c.fechaUso).getFullYear() === t0.getFullYear()).length;
  const porVencer = todas.filter((c) => c.estado === 'disponible' && (deClave(c.vigenteHasta).getTime() - t0.getTime()) / 864e5 <= 7).length;

  // navigator.clipboard solo existe en https o localhost; por http (p. ej. la IP del servidor)
  // se copia con un textarea temporal y execCommand('copy').
  const copiarAlPortapapeles = async (texto: string) => {
    if (window.isSecureContext && navigator.clipboard) {
      try { await navigator.clipboard.writeText(texto); return true; } catch { /* se intenta el método alterno */ }
    }
    const area = document.createElement('textarea');
    area.value = texto;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    document.body.appendChild(area);
    area.select();
    try { return document.execCommand('copy'); } catch { return false; } finally { document.body.removeChild(area); }
  };

  const copiar = async (texto: string) => {
    if (await copiarAlPortapapeles(texto)) toast('Copiado', texto.length > 20 ? 'Se copiaron los códigos.' : `${texto} está en el portapapeles.`);
    else toast('No se pudo copiar', 'Selecciona el código y cópialo manualmente.', 'error');
  };

  const emitir = async () => {
    const e: Record<string, string> = {}, n = Number(f.cantidad);
    if (!Number.isInteger(n) || n < 1 || n > 200) e.cantidad = 'De 1 a 200 cortesías.';
    if (f.descripcion.trim().length < 3) e.descripcion = 'Escribe para qué es (al menos 3 caracteres).';
    if (!f.desde || !f.hasta) e.hasta = 'Indica la vigencia.';
    else if (f.hasta < f.desde) e.hasta = 'La fecha final no puede ser anterior a la inicial.';
    else if (f.hasta < hoyClave()) e.hasta = 'La vigencia no puede terminar antes de hoy.';
    setErrs(e);
    if (Object.keys(e).length) return;
    setGuardando(true);
    try {
      const nuevas = await api.emitir({ cantidad: n, descripcion: f.descripcion.trim(), destinatario: f.destinatario.trim(), vigenteDesde: f.desde, vigenteHasta: f.hasta });
      setData((d) => d && [...nuevas, ...d]);
      setAbierto(false); setEmitidas(nuevas); setTab('disponible');
      toast(nuevas.length === 1 ? 'Cortesía emitida' : 'Cortesías emitidas', nuevas.length === 1 ? `${nuevas[0].codigo} · válida hasta el ${fechaCorta(nuevas[0].vigenteHasta)}.` : `${nuevas.length} códigos válidos hasta el ${fechaCorta(f.hasta)}.`);
    } catch (err) { toast('No se pudieron emitir', mensajeError(err), 'error'); }
    finally { setGuardando(false); }
  };

  const cancelar = async (c: Cortesia) => {
    if (!await confirmar({ t: `¿Cancelar la cortesía ${c.codigo}?`, p: 'El código dejará de servir para reservar. No se puede deshacer.', y: 'Sí, cancelar cortesía', n: 'No, mantenerla' })) return;
    try {
      const x = await api.cancelar(c.idCortesia);
      setData((d) => d && d.map((y) => (y.idCortesia === x.idCortesia ? x : y)));
      toast('Cortesía cancelada', `${x.codigo} ya no se puede usar.`);
    } catch (err) { toast('No se pudo cancelar', mensajeError(err), 'error'); }
  };

  const abrir = () => { setF({ cantidad: '1', descripcion: '', destinatario: '', desde: hoyClave(), hasta: claveDia(sumarDias(hoy(), 30)) }); setErrs({}); setAbierto(true); };

  return (
    <>
      <Kpis items={[
        { label: 'Disponibles', value: cuenta('disponible'), tono: 'ok', icon: 'regalo' },
        { label: 'Usadas este mes', value: usadasMes, tono: 'blue', icon: 'on' },
        { label: 'Vencen en 7 días', value: porVencer, tono: 'warn', icon: 'reloj' },
        { label: 'Vencidas sin usar', value: cuenta('vencida'), tono: 'gray', icon: 'calendario' },
        { label: 'Clases regaladas', value: cuenta('usada'), tono: 'accent', icon: 'dinero' },
      ]} />
      {emitidas && emitidas.length > 0 && (
        <section className="dc" style={{ marginBottom: 22 }}>
          <div className="dsech"><h3 className="dih"><span className="si"><Icon n="regalo" /></span>{emitidas.length === 1 ? 'Cortesía lista para entregar' : `${emitidas.length} cortesías listas para entregar`}</h3>
            <div style={{ display: 'flex', gap: 8 }}><button className="btn glass" onClick={() => void copiar(emitidas.map((c) => c.codigo).join('\n'))}><Icon n="codigo" />Copiar {emitidas.length === 1 ? 'código' : 'códigos'}</button>
              <button className="btn glass" onClick={() => setEmitidas(null)}><Icon n="x" />Cerrar</button></div></div>
          <p className="shint" style={{ margin: '0 0 10px' }}>{emitidas[0].descripcion}{emitidas[0].destinatario ? ` · Para ${emitidas[0].destinatario}` : ''} · Válida del {fechaCorta(emitidas[0].vigenteDesde)} al {fechaCorta(emitidas[0].vigenteHasta)} para una clase sin costo.</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{emitidas.map((c) => <span key={c.idCortesia} className="rcode" style={{ fontSize: 14, padding: '6px 10px' }}>{c.codigo}</span>)}</div>
        </section>
      )}
      <SecHead title="Cortesías">
        <Search value={q} onChange={setQ} placeholder="Buscar código, motivo, destinatario o cliente" />
      </SecHead>
      <div className="tabrow">
        <Tabs value={tab} onChange={setTab} tabs={[['disponible', 'Disponibles', Q.filter((c) => c.estado === 'disponible').length], ['usada', 'Usadas', Q.filter((c) => c.estado === 'usada').length],
          ['vencida', 'Vencidas', Q.filter((c) => c.estado === 'vencida').length], ['cancelada', 'Canceladas', Q.filter((c) => c.estado === 'cancelada').length], ['all', 'Todas', Q.length]]} />
        <div className="polw"><button type="button" className="poli" aria-label="Cómo se usan las cortesías"><Icon n="alerta" /></button>
          <div className="poltip" role="tooltip"><b>Cómo se usan</b><ul>
            <li><strong>Una clase gratis:</strong> cada código sirve una sola vez.</li>
            <li><strong>Vigencia:</strong> la clase debe caer dentro de las fechas del código.</li>
            <li><strong>Al llegar:</strong> registra a la persona en Clientes y reserva en Reservaciones &gt; Nueva reservación &gt; Cortesía.</li>
            <li><strong>Lugar:</strong> ocupa un lugar en la clase como cualquier reservación.</li></ul></div></div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className="btn glass" onClick={() => navegar('/reservaciones?cortesia=1')}><Icon n="reservaciones" />Reservar con cortesía</button>
          {esAdmin && <button className="btn acc" onClick={abrir}><Icon n="mas" w={2.4} />Emitir cortesías</button>}
        </div>
      </div>
      {error && <ErrorBox mensaje={error} onRetry={recargar} />}
      <table>
        <thead><tr><th>Código</th><th>Motivo</th><th>Vigencia</th><th>Estatus</th><th>Uso</th><th className="r">Acciones</th></tr></thead>
        <tbody>
          {loading ? <Cargando cols={6} /> : L.length ? L.map((c) => {
            const [txt, cls] = ESTADO[c.estado];
            return (
              <tr className={`r ${c.estado === 'cancelada' ? 'inact' : ''}`} key={c.idCortesia}>
                <td><span className="rcode" style={{ fontSize: 13 }}>{c.codigo}</span>{c.lote && <small style={{ display: 'block', color: 'var(--ink3)', marginTop: 4 }}>Lote {c.lote}</small>}</td>
                <td><div className="hprod"><b>{c.descripcion}</b>{c.destinatario && <small>Para {c.destinatario}</small>}</div></td>
                <td className="dt"><b>{fechaCorta(c.vigenteDesde)} – {fechaCorta(c.vigenteHasta)}</b><small>Emitida {fechaCorta(c.fechaCreacion)}</small></td>
                <td><span className={`pill ${cls}`}>{txt}</span></td>
                <td>{c.uso ? <div className="hprod"><b>{c.uso.cliente}</b><small>{c.uso.clase} · {fechaCorta(c.uso.fechaClase)} {hora12(c.uso.horaClase)} · <span className="mono">{c.uso.codigoReserva}</span></small></div> : <span className="none" style={{ color: 'var(--ink3)' }}>—</span>}</td>
                <td><div className="acts">
                  <IB icon="codigo" tip="Copiar código" onClick={() => void copiar(c.codigo)} />
                  {esAdmin && <IB icon="off" kind="off" tip="Cancelar cortesía" na={c.estado === 'usada' ? 'Ya se usó' : c.estado === 'cancelada' ? 'Ya está cancelada' : ''} onClick={() => void cancelar(c)} />}
                </div></td>
              </tr>
            );
          }) : <EmptyRow cols={6} title="Sin cortesías" text={esAdmin ? 'Emite códigos para regalar una clase: campañas, alianzas o atención a clientes.' : 'No hay cortesías con estos filtros.'} />}
        </tbody>
      </table>

      <Drawer open={abierto} onClose={() => setAbierto(false)} onSubmit={emitir} title="Emitir cortesías" sub="Cada código vale por una clase sin costo, una sola vez."
        footer={<DrawerFooter label={Number(f.cantidad) > 1 ? `Emitir ${f.cantidad} cortesías` : 'Emitir cortesía'} onSave={emitir} onCancel={() => setAbierto(false)} saving={guardando} />}>
        <div className="lbl">Motivo</div>
        <div className="sbox">
          <Field label="¿Para qué es?" req error={errs.descripcion}><input maxLength={120} placeholder="Ej. Campaña de apertura, alianza con empresa, atención a cliente" value={f.descripcion} onChange={(e) => { setF({ ...f, descripcion: e.target.value }); setErrs({}); }} /></Field>
          <Field label="Destinatario" opt last hint="Persona, empresa o campaña a la que se entrega."><input maxLength={120} placeholder="Ej. Corporativo Andrade" value={f.destinatario} onChange={(e) => setF({ ...f, destinatario: e.target.value })} /></Field>
        </div>
        <div className="lbl">Cantidad y vigencia</div>
        <div className="sbox">
          <Field label="Cantidad de códigos" req error={errs.cantidad} hint="Se genera un código distinto por cada cortesía."><div className="unitw"><input inputMode="numeric" value={f.cantidad} onChange={(e) => { setF({ ...f, cantidad: e.target.value.replace(/\D/g, '').slice(0, 3) }); setErrs({}); }} /><span>códigos</span></div></Field>
          <div className="catpick" style={{ marginBottom: 14 }}>{VIGENCIAS.map(([d, l]) => <button type="button" key={d} className={f.desde === hoyClave() && f.hasta === claveDia(sumarDias(hoy(), d)) ? 'on' : ''} onClick={() => setF({ ...f, desde: hoyClave(), hasta: claveDia(sumarDias(hoy(), d)) })}>{l}</button>)}</div>
          <div className="frow2">
            <Field label="Válida desde" req><input type="date" min={hoyClave()} value={f.desde} onChange={(e) => setF({ ...f, desde: e.target.value })} /></Field>
            <Field label="Válida hasta" req error={errs.hasta}><input type="date" min={f.desde || hoyClave()} value={f.hasta} onChange={(e) => { setF({ ...f, hasta: e.target.value }); setErrs({}); }} /></Field>
          </div>
        </div>
        <p className="shint">La clase reservada debe caer dentro de la vigencia. Una cortesía usada ocupa su lugar en la clase y no tiene costo ({money(0)}).</p>
      </Drawer>
    </>
  );
}
