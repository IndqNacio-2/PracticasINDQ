import { useMemo, useState } from 'react';
import { mensajeError } from '../lib/api';
import { AREA_CAJA, caja, type AreaCaja, type MovimientoCaja } from '../lib/datos';
import { fechaRelativa, horaDe, iniciales, money, norm } from '../lib/format';
import { useSesion } from '../shell/AppShell';
import { Icon } from '../ui/Icon';
import { Cargando, Drawer, DrawerFooter, EmptyRow, ErrorBox, Field, IB, Kpis, Periodo, Search, SecHead, Tabs, useCarga, useFeedback } from '../ui/kit';

/*
 * Gastos y otros ingresos de cada caja. Lo registra el personal del área (recepción o punto de venta)
 * en el momento en que sale o entra dinero que no es una venta: entra en el siguiente corte de caja.
 * El administrador ve las dos cajas y puede registrar en cualquiera.
 */

export const CATEGORIA: Record<string, string> = {
  insumos: 'Insumos', limpieza: 'Limpieza', mantenimiento: 'Mantenimiento', papeleria: 'Papelería', servicios: 'Servicios',
  transporte: 'Transporte', alimentos: 'Alimentos', reembolso: 'Reembolso', renta: 'Renta de espacio', evento: 'Evento',
  deposito: 'Depósito a caja', otro: 'Otro',
};
const CATS = {
  gasto: ['insumos', 'limpieza', 'mantenimiento', 'papeleria', 'servicios', 'transporte', 'alimentos', 'otro'],
  ingreso: ['reembolso', 'renta', 'evento', 'deposito', 'otro'],
};
const METODO: Record<string, string> = { efectivo: 'Efectivo', tarjeta: 'Tarjeta', transferencia: 'Transferencia' };
type Form = { tipo: 'gasto' | 'ingreso'; area: AreaCaja; concepto: string; categoria: string; monto: string; metodoPago: string; comprobante: string; nota: string };

export default function Gastos() {
  const yo = useSesion();
  const esAdmin = yo.rol === 'administrador';
  const propia: AreaCaja = yo.rol === 'vendedor' ? 'punto_venta' : 'recepcion';
  const { toast, confirmar } = useFeedback();
  const [area, setArea] = useState<'' | AreaCaja>('');
  const { data, setData, error, loading, recargar } = useCarga(() => caja.movimientos({ area: esAdmin ? area : '' }), [area]);
  const [q, setQ] = useState('');
  const [per, setPer] = useState<'today' | '7' | 'month' | 'all'>('month');
  const [tab, setTab] = useState<'all' | 'gasto' | 'ingreso' | 'pend'>('all');
  const [abierto, setAbierto] = useState(false);
  const [f, setF] = useState<Form>({ tipo: 'gasto', area: propia, concepto: '', categoria: 'insumos', monto: '', metodoPago: 'efectivo', comprobante: '', nota: '' });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [guardando, setGuardando] = useState(false);

  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const enRango = (d: Date) => per === 'today' ? d >= t0 : per === '7' ? d >= new Date(t0.getTime() - 6 * 864e5) : per === 'month' ? d >= new Date(t0.getFullYear(), t0.getMonth(), 1) : true;
  const R = (data ?? []).filter((m) => enRango(new Date(m.fecha)));
  const activos = R.filter((m) => m.estado === 'activo');
  const Q = R.filter((m) => !q || norm(`${m.concepto} ${CATEGORIA[m.categoria] ?? ''} ${m.comprobante} ${m.registradoNombre} ${m.nota}`).includes(norm(q)));
  const L = useMemo(() => Q.filter((m) => tab === 'all' || (tab === 'pend' ? m.estado === 'activo' && !m.enCorte : m.tipo === tab)), [Q, tab]);
  const suma = (tipo: string, metodo?: string) => activos.filter((m) => m.tipo === tipo && (!metodo || m.metodoPago === metodo)).reduce((a, m) => a + m.monto, 0);

  const abrir = (tipo: 'gasto' | 'ingreso') => {
    setF({ tipo, area: esAdmin && area ? area : propia, concepto: '', categoria: CATS[tipo][0], monto: '', metodoPago: 'efectivo', comprobante: '', nota: '' });
    setErrs({}); setAbierto(true);
  };
  const guardar = async () => {
    const e: Record<string, string> = {};
    if (f.concepto.trim().length < 3) e.concepto = 'Describe el concepto (al menos 3 caracteres).';
    if (!/^\d+(\.\d{1,2})?$/.test(f.monto) || Number(f.monto) <= 0) e.monto = 'Escribe un monto mayor a 0.';
    setErrs(e);
    if (Object.keys(e).length) return;
    setGuardando(true);
    try {
      const m = await caja.registrar({ ...f, area: esAdmin ? f.area : undefined, concepto: f.concepto.trim(), comprobante: f.comprobante.trim(), nota: f.nota.trim() });
      setData((d) => d && [m, ...d]);
      toast(f.tipo === 'gasto' ? 'Gasto registrado' : 'Ingreso registrado', `${m.concepto} · ${money(m.monto)} (${METODO[m.metodoPago].toLowerCase()}). Entra en el próximo corte de ${AREA_CAJA[m.area]}.`);
      setAbierto(false);
    } catch (err) { toast('No se pudo registrar', mensajeError(err), 'error'); }
    finally { setGuardando(false); }
  };
  const cancelar = async (m: MovimientoCaja) => {
    if (!await confirmar({ t: `¿Cancelar este ${m.tipo}?`, p: `${m.concepto} · ${money(m.monto)}. Ya no se tomará en cuenta en el corte de caja.`, y: 'Sí, cancelar', n: 'No, mantenerlo' })) return;
    try {
      const x = await caja.cancelar(m.idMovimiento);
      setData((d) => d && d.map((y) => (y.idMovimiento === x.idMovimiento ? x : y)));
      toast('Movimiento cancelado', `${x.concepto} ya no cuenta para el corte.`);
    } catch (err) { toast('No se pudo cancelar', mensajeError(err), 'error'); }
  };

  return (
    <>
      <Kpis items={[
        { label: 'Gastos del periodo', value: money(suma('gasto')), tono: 'bad', icon: 'flechaAbajo' },
        { label: 'Gastos en efectivo', value: money(suma('gasto', 'efectivo')), tono: 'warn', icon: 'dinero' },
        { label: 'Otros ingresos', value: money(suma('ingreso')), tono: 'ok', icon: 'flechaArriba' },
        { label: 'Movimientos', value: activos.length, tono: 'blue', icon: 'cambios' },
        { label: 'Pendientes de corte', value: activos.filter((m) => !m.enCorte).length, tono: 'accent', icon: 'corte' },
      ]} />
      <SecHead title={esAdmin ? 'Gastos e ingresos de caja' : `Gastos e ingresos · Caja de ${AREA_CAJA[propia]}`}>
        <Search value={q} onChange={setQ} placeholder="Buscar concepto, categoría, comprobante o quién registró" />
        {esAdmin && <Periodo style={{ marginLeft: 'auto', borderLeft: 'none' }} etiqueta="Caja" value={area} onChange={setArea} opciones={[['', 'Todas'], ['recepcion', 'Recepción'], ['punto_venta', 'Punto de venta']]} />}
        <Periodo style={esAdmin ? undefined : { marginLeft: 'auto', borderLeft: 'none' }} value={per} onChange={setPer} opciones={[['today', 'Hoy'], ['7', '7 días'], ['month', 'Este mes'], ['all', 'Todo']]} />
      </SecHead>
      <div className="tabrow">
        <Tabs value={tab} onChange={setTab} tabs={[['all', 'Todos', Q.length], ['gasto', 'Gastos', Q.filter((m) => m.tipo === 'gasto').length],
          ['ingreso', 'Otros ingresos', Q.filter((m) => m.tipo === 'ingreso').length], ['pend', 'Sin corte', Q.filter((m) => m.estado === 'activo' && !m.enCorte).length]]} />
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className="btn glass" onClick={() => abrir('ingreso')}><Icon n="flechaArriba" />Registrar ingreso</button>
          <button className="btn acc" onClick={() => abrir('gasto')}><Icon n="mas" w={2.4} />Registrar gasto</button>
        </div>
      </div>
      {error && <ErrorBox mensaje={error} onRetry={recargar} />}
      <table className="htab">
        <thead><tr><th>Fecha</th><th>Concepto</th>{esAdmin && <th>Caja</th>}<th>Método</th><th className="r">Monto</th><th>Registró</th><th>Corte</th><th className="r">Acciones</th></tr></thead>
        <tbody>
          {loading ? <Cargando cols={esAdmin ? 8 : 7} /> : L.length ? L.map((m) => {
            const cancelado = m.estado === 'cancelado';
            const puede = !cancelado && !m.enCorte && (esAdmin || m.registradoPor === yo.idUsuario);
            return (
              <tr className={`r ${cancelado ? 'inact' : ''}`} key={m.idMovimiento}>
                <td><div className="hdate"><b>{fechaRelativa(m.fecha)}</b><small>{horaDe(m.fecha)}</small></div></td>
                <td className="hcon"><div className="hprod"><b>{m.concepto}</b>
                  <small><span className={`pill ${m.tipo === 'gasto' ? 't-loss' : 'st-asis'}`} style={{ marginRight: 6 }}>{m.tipo === 'gasto' ? 'Gasto' : 'Ingreso'}</span>{CATEGORIA[m.categoria] ?? m.categoria}{m.comprobante && <> · <span className="mono">{m.comprobante}</span></>}</small>
                  {m.nota && <small style={{ display: 'block', color: 'var(--ink3)', marginTop: 3 }}>{m.nota}</small>}</div></td>
                {esAdmin && <td>{AREA_CAJA[m.area]}</td>}
                <td>{METODO[m.metodoPago]}</td>
                <td className="num" style={{ color: cancelado ? 'var(--ink3)' : m.tipo === 'gasto' ? 'var(--bad)' : 'var(--ok)', fontWeight: 700, textDecoration: cancelado ? 'line-through' : undefined }}>{m.tipo === 'gasto' ? '−' : '+'}{money(m.monto)}</td>
                <td><div className="huser">{m.registradoNombre ? <><span className="av">{iniciales(m.registradoNombre)}</span>{m.registradoNombre}</> : <span className="none">—</span>}</div></td>
                <td>{cancelado ? <span className="pill st-canc">Cancelado</span> : m.enCorte ? <span className="pill st-asis">En corte</span> : <span className="pill st-pend">Pendiente</span>}</td>
                <td><div className="acts"><IB icon="off" kind="off" tip="Cancelar movimiento" na={cancelado ? 'Ya está cancelado' : m.enCorte ? 'Ya entró en un corte' : !puede ? 'Solo quien lo registró o un administrador' : ''} onClick={() => void cancelar(m)} /></div></td>
              </tr>
            );
          }) : <EmptyRow cols={esAdmin ? 8 : 7} title="Sin movimientos" text="Registra aquí cada gasto pagado con dinero de la caja y cualquier ingreso que no sea una venta." />}
        </tbody>
      </table>

      <Drawer open={abierto} onClose={() => setAbierto(false)} onSubmit={guardar} title={f.tipo === 'gasto' ? 'Registrar gasto' : 'Registrar otro ingreso'}
        sub={f.tipo === 'gasto' ? 'Dinero que sale de la caja y no es una devolución de venta.' : 'Dinero que entra a la caja y no es una venta.'}
        footer={<DrawerFooter label={f.tipo === 'gasto' ? 'Registrar gasto' : 'Registrar ingreso'} onSave={guardar} onCancel={() => setAbierto(false)} saving={guardando} />}>
        <div className="lbl">Tipo y caja</div>
        <div className="sbox">
          <div className="seg2" style={{ marginBottom: 14 }}>
            <button type="button" className={f.tipo === 'gasto' ? 'on' : ''} onClick={() => setF({ ...f, tipo: 'gasto', categoria: CATS.gasto[0] })}>Gasto</button>
            <button type="button" className={f.tipo === 'ingreso' ? 'on' : ''} onClick={() => setF({ ...f, tipo: 'ingreso', categoria: CATS.ingreso[0] })}>Otro ingreso</button>
          </div>
          {esAdmin ? (
            <div className="seg2" style={{ marginBottom: 14 }}>
              {(['recepcion', 'punto_venta'] as AreaCaja[]).map((a) => <button type="button" key={a} className={f.area === a ? 'on' : ''} onClick={() => setF({ ...f, area: a })}>Caja de {AREA_CAJA[a]}</button>)}
            </div>
          ) : <p className="shint" style={{ margin: '0 0 14px' }}>Se registra en la caja de <b style={{ color: 'var(--ink)' }}>{AREA_CAJA[propia]}</b>.</p>}
        </div>
        <div className="lbl">Categoría</div>
        <div className="sbox"><div className="catpick" style={{ marginBottom: 14 }}>{CATS[f.tipo].map((k) => <button type="button" key={k} className={f.categoria === k ? 'on' : ''} onClick={() => setF({ ...f, categoria: k })}>{CATEGORIA[k]}</button>)}</div></div>
        <div className="lbl">Detalle</div>
        <div className="sbox">
          <Field label="Concepto" req error={errs.concepto}><input maxLength={120} placeholder={f.tipo === 'gasto' ? 'Ej. Garrafones de agua para recepción' : 'Ej. Renta del salón para taller'} value={f.concepto} onChange={(e) => { setF({ ...f, concepto: e.target.value }); setErrs({}); }} /></Field>
          <div className="frow2">
            <Field label="Monto" req error={errs.monto}><div className="money"><span>$</span><input inputMode="decimal" placeholder="0.00" value={f.monto} onChange={(e) => { setF({ ...f, monto: e.target.value.replace(/[^\d.]/g, '') }); setErrs({}); }} /></div></Field>
            <Field label="Método de pago" req>
              <select className="sel" value={f.metodoPago} onChange={(e) => setF({ ...f, metodoPago: e.target.value })}>
                {Object.entries(METODO).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </Field>
          </div>
          <Field label={f.metodoPago === 'efectivo' ? 'Comprobante' : 'Número de transacción o comprobante'} opt
            hint={f.metodoPago === 'efectivo' ? 'Folio de ticket o factura, si lo hay.' : `Número del ${f.metodoPago === 'tarjeta' ? 'voucher de la terminal' : 'comprobante de la transferencia'}, o folio de ticket o factura.`}>
            <input maxLength={60} placeholder={f.metodoPago === 'efectivo' ? 'Ej. F-10293' : 'Ej. 482913'} value={f.comprobante} onChange={(e) => setF({ ...f, comprobante: e.target.value })} /></Field>
          <Field label="Nota" opt last><textarea rows={2} maxLength={300} value={f.nota} onChange={(e) => setF({ ...f, nota: e.target.value })} /></Field>
        </div>
        {f.metodoPago === 'efectivo'
          ? <p className="shint">{f.tipo === 'gasto' ? 'Un gasto en efectivo reduce el efectivo que debe haber en la caja al hacer el corte.' : 'Un ingreso en efectivo aumenta el efectivo que debe haber en la caja al hacer el corte.'}</p>
          : <p className="shint">{f.tipo === 'ingreso' ? `Un ingreso ${f.metodoPago === 'tarjeta' ? 'con tarjeta se coteja con los vouchers' : 'por transferencia se coteja con las transferencias'} del corte.` : 'No cambia el efectivo de la caja; queda registrado para el reporte.'}</p>}
      </Drawer>
    </>
  );
}
