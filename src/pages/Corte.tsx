import { useMemo, useState } from 'react';
import { mensajeError } from '../lib/api';
import { AREA_CAJA, cortes, type AreaCaja, type Denominacion, type ReciboCorte, type ReporteCorte } from '../lib/datos';
import { claveDia, fechaCorta, horaDe, hoy, hoyDMY, iniciales, money, sumarDias } from '../lib/format';
import { useSesion } from '../shell/AppShell';
import { Icon } from '../ui/Icon';
import { Cargando, EmptyRow, ErrorBox, IB, Kpis, Periodo, SecHead, Tabs, useCarga, useFeedback } from '../ui/kit';

/*
 * Corte de caja A CIEGAS.
 *  - Recepción y punto de venta: cada uno cuenta SU caja (compartida por el personal del área).
 *    Solo captura lo que tiene: piezas por denominación, vouchers de tarjeta y comprobantes de
 *    transferencia. Nunca ve ventas,
 *    lo esperado ni la diferencia.
 *  - Administrador: ve el reporte de cada corte (lo registrado en el sistema contra lo capturado)
 *    y también puede hacer un corte de cualquier caja.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const etiquetaDen = (d: Denominacion) => money(d.valor);
interface Voucher { monto: string; operacion: string }
const vacio = (): Voucher => ({ monto: '', operacion: '' });
const conDatos = (l: Voucher[]) => l.filter((v) => v.monto !== '' || v.operacion !== '');
const sumaLista = (l: Voucher[]) => r2(l.reduce((a, v) => a + Number(v.monto || 0), 0));
const erroresLista = (l: Voucher[], etiqueta: string) => l.map((v, i) => (!/^\d+(\.\d{1,2})?$/.test(v.monto) || Number(v.monto) <= 0 ? `${etiqueta} ${i + 1}: escribe el monto.`
  : !/^[0-9A-Za-z-]{2,40}$/.test(v.operacion.trim()) ? `${etiqueta} ${i + 1}: escribe el número de ${etiqueta === 'Voucher' ? 'transacción' : 'referencia'}.` : '')).filter(Boolean);
const cuenta = (n: number, uno: string, varios: string) => (n === 1 ? `1 ${uno}` : `${n} ${varios}`);

/** Lista editable de comprobantes (vouchers de tarjeta o transferencias): importe + número de operación. */
function ListaComprobantes({ items, onChange, etiqueta, placeholder, vacioTexto, agregarTexto }: {
  items: Voucher[]; onChange: (l: Voucher[]) => void; etiqueta: string; placeholder: string; vacioTexto: string; agregarTexto: string;
}) {
  const cambiar = (i: number, campo: keyof Voucher, valor: string) => onChange(items.map((x, k) => (k === i ? { ...x, [campo]: valor } : x)));
  const nombre = etiqueta.toLowerCase();
  return (
    <>
      {items.length ? items.map((v, i) => (
        <div className="nu-vou" key={i}>
          <small>{i + 1}</small>
          <div className="money"><span>$</span><input inputMode="decimal" placeholder="Importe" aria-label={`Importe de ${nombre} ${i + 1}`} value={v.monto}
            onChange={(e) => cambiar(i, 'monto', e.target.value.replace(/[^\d.]/g, ''))} /></div>
          <input placeholder={placeholder} aria-label={`${placeholder} de ${nombre} ${i + 1}`} value={v.operacion} maxLength={40}
            onChange={(e) => cambiar(i, 'operacion', e.target.value.replace(/[^0-9A-Za-z-]/g, ''))} />
          <IB icon="basura" kind="off" tip={`Quitar ${nombre}`} label={`Quitar ${nombre} ${i + 1}`} onClick={() => onChange(items.filter((_, k) => k !== i))} />
        </div>
      )) : <div className="dempty" style={{ marginBottom: 10 }}>{vacioTexto}</div>}
      <button type="button" className="btn glass" style={{ marginTop: 4 }} onClick={() => onChange([...items, vacio()])}><Icon n="mas" />{agregarTexto}</button>
    </>
  );
}

const tonoDif = (n: number) => (n === 0 ? 'ok' : n < 0 ? 'bad' : 'warn');
const resultado = (n: number) => (n === 0 ? 'Cuadró' : n < 0 ? `Faltante de ${money(-n)}` : `Sobrante de ${money(n)}`);
const fechaHora = (iso: string) => { const d = new Date(iso); return `${hoyDMY(d)} ${horaDe(iso)}`; };

/* ---------------------------- Captura a ciegas ---------------------------- */

function CapturaCorte({ area, denominaciones, onEnviado }: { area: AreaCaja; denominaciones: Denominacion[]; onEnviado: (r: ReciboCorte) => void }) {
  const { toast, confirmar } = useFeedback();
  const [piezas, setPiezas] = useState<Record<string, string>>({});
  const [vouchers, setVouchers] = useState<Voucher[]>([]);
  const [transferencias, setTransferencias] = useState<Voucher[]>([]);
  const [nota, setNota] = useState('');
  const [enviando, setEnviando] = useState(false);

  const efectivo = r2(denominaciones.reduce((a, d) => a + d.valor * Number(piezas[d.clave] || 0), 0));
  const llenos = conDatos(vouchers);
  const totalVouchers = sumaLista(llenos);
  const transLlenas = conDatos(transferencias);
  const totalTransferencias = sumaLista(transLlenas);
  const totalRecibido = r2(efectivo + totalVouchers + totalTransferencias);

  const enviar = async () => {
    const errV = erroresLista(llenos, 'Voucher');
    if (errV.length) { toast('Revisa los vouchers', errV[0], 'error'); return; }
    const errT = erroresLista(transLlenas, 'Transferencia');
    if (errT.length) { toast('Revisa las transferencias', errT[0], 'error'); return; }
    const ok = await confirmar({
      t: '¿Enviar el corte de caja?', icon: 'corte', tono: 'warn', y: 'Sí, enviar corte', n: 'Revisar',
      p: <>Declaras <b>{money(efectivo)}</b> en efectivo, <b>{money(totalVouchers)}</b> en {cuenta(llenos.length, 'voucher', 'vouchers')} y <b>{money(totalTransferencias)}</b> en {cuenta(transLlenas.length, 'transferencia', 'transferencias')}: <b>{money(totalRecibido)}</b> en total. Una vez enviado no se puede modificar.</>,
    });
    if (!ok) return;
    setEnviando(true);
    try {
      const r = await cortes.enviar({
        area, nota: nota.trim(),
        denominaciones: Object.fromEntries(denominaciones.map((d) => [d.clave, Number(piezas[d.clave] || 0)])),
        vouchers: llenos.map((v) => ({ monto: v.monto, operacion: v.operacion.trim() })),
        transferencias: transLlenas.map((v) => ({ monto: v.monto, operacion: v.operacion.trim() })),
      });
      setPiezas({}); setVouchers([]); setTransferencias([]); setNota('');
      onEnviado(r);
    } catch (e) { toast('No se pudo enviar el corte', mensajeError(e), 'error'); }
    finally { setEnviando(false); }
  };

  return (
    <div className="nu-desk">
      <section className="dc">
        <div className="dsech"><h3 className="dih"><span className="si"><Icon n="dinero" /></span>Dinero reportado</h3><span className="dcount">Caja de {AREA_CAJA[area]}</span></div>
        <div className="nu-ciego"><Icon n="candado" /><span>Cuenta todo el efectivo de la caja y escribe cuántas piezas tienes de cada denominación (billetes y monedas). Deja en blanco las que no tengas.</span></div>
        <table className="nu-den1">
          <thead><tr><th>Denominación</th><th>Cantidad</th><th className="r">Importe</th></tr></thead>
          <tbody>{denominaciones.map((d) => (
            <tr key={d.clave}>
              <td><b>{etiquetaDen(d)}</b></td>
              <td><input inputMode="numeric" placeholder="0" aria-label={`Cantidad de ${etiquetaDen(d)}`} value={piezas[d.clave] ?? ''}
                onChange={(e) => setPiezas({ ...piezas, [d.clave]: e.target.value.replace(/\D/g, '').slice(0, 6) })} /></td>
              <td className="r" style={{ color: 'var(--ink2)' }}>{money(d.valor * Number(piezas[d.clave] || 0))}</td>
            </tr>
          ))}</tbody>
        </table>
        <div className="nu-tot" style={{ marginTop: 14 }}><div className="big"><span>Total de efectivo</span><b>{money(efectivo)}</b></div></div>
      </section>
      <section className="dc">
        <div className="dsech"><h3 className="dih"><span className="si"><Icon n="tarjeta" /></span>Vouchers</h3><span className="dcount">{llenos.length}</span></div>
        <p className="shint" style={{ margin: '0 0 12px' }}>Registra cada voucher de tarjeta con su importe y número de transacción: sirven para cotejar los recibos.</p>
        <ListaComprobantes items={vouchers} onChange={setVouchers} etiqueta="Voucher" placeholder="# Transacción"
          vacioTexto="Sin vouchers. Agrega uno por cada recibo de tarjeta." agregarTexto="Agregar voucher" />
        <div className="dsech" style={{ marginTop: 22 }}><h3 className="dih"><span className="si"><Icon n="transferencia" /></span>Transferencias</h3><span className="dcount">{transLlenas.length}</span></div>
        <p className="shint" style={{ margin: '0 0 12px' }}>Registra cada transferencia recibida con su importe y número de referencia del comprobante.</p>
        <ListaComprobantes items={transferencias} onChange={setTransferencias} etiqueta="Transferencia" placeholder="# Referencia"
          vacioTexto="Sin transferencias. Agrega una por cada comprobante." agregarTexto="Agregar transferencia" />
        <div className="fld" style={{ marginTop: 16 }}><label>Nota <span className="opt">(opcional)</span></label>
          <textarea rows={2} maxLength={300} placeholder="Algo que la administración deba saber de este corte" value={nota} onChange={(e) => setNota(e.target.value)} /></div>
        <div className="nu-tot">
          <div><span>Total de efectivo</span><b>{money(efectivo)}</b></div>
          <div><span>Total de vouchers</span><b>{money(totalVouchers)}</b></div>
          <div><span>Total de transferencias</span><b>{money(totalTransferencias)}</b></div>
          <div className="big"><span>Total recibido (efectivo + vouchers + transferencias)</span><b>{money(totalRecibido)}</b></div>
        </div>
        <button className="btn acc wide" style={{ marginTop: 16 }} disabled={enviando} onClick={enviar}>
          {enviando ? <span className="nu-spin" /> : <Icon n="enviar" w={2.2} />}Enviar corte de caja</button>
      </section>
    </div>
  );
}

/* --------------------------- Reporte de un corte --------------------------- */

function ReporteDetalle({ id, denominaciones, onVolver }: { id: string; denominaciones: Denominacion[]; onVolver: () => void }) {
  const { data: c, loading, error } = useCarga(() => cortes.detalle(id), [id]);
  const fila = (t: string, v: number | string, cls = '') => <div className={`row ${cls}`}><span>{t}</span><span>{typeof v === 'number' ? money(v) : v}</span></div>;

  return (
    <>
      <div className="tabrow" style={{ marginBottom: 18 }}>
        <button className="btn glass" onClick={onVolver}><Icon n="chevL" />Reportes</button>
        <h2 style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 20, fontWeight: 600, margin: '0 0 0 8px' }}>
          <Icon n="reportes" />Reporte corte de caja{c && <span className="rcode" style={{ fontSize: 13 }}>{c.folio}</span>}</h2>
        {c && <span className="dcount" style={{ marginLeft: 'auto' }}>{c.areaNombre}</span>}
      </div>
      {loading ? <div className="dempty"><span className="nu-spin" />Cargando…</div> : error ? <ErrorBox mensaje={error} /> : c && (() => {
        const v = c.sistema.ventas, g = c.sistema.gastos, i = c.sistema.ingresos;
        const enCaja = r2(v.efectivo + v.tarjeta + v.transferencia);
        const otrosIngresos = r2(i.efectivo + i.tarjeta + i.transferencia);
        const totalSistema = r2(c.esperado.efectivo + c.esperado.vouchers + (c.esperado.transferencias ?? 0));
        const totalReporte = r2(c.declarado.efectivo + c.declarado.vouchers + (c.declarado.transferencias ?? 0));
        const difT = c.diferencia.transferencias ?? 0;
        const dif = c.diferencia.total;
        return (
          <>
            <div className="nu-rc">
              <div>
                <h4>Dinero reportado</h4>
                <table className="nu-rc-tab"><thead><tr><th>Denominación</th><th style={{ textAlign: 'center' }}>Cantidad</th></tr></thead><tbody>
                  {denominaciones.map((d) => <tr key={d.clave}><td><b>{etiquetaDen(d)}</b></td><td className="c">{Number(c.declarado.denominaciones[d.clave] || 0)}</td></tr>)}
                </tbody></table>
              </div>
              <div>
                <h4>Vouchers</h4>
                <div className="nu-rc-scroll"><table className="nu-rc-tab"><thead><tr><th>Importe</th><th># Transacción</th></tr></thead><tbody>
                  {c.declarado.listaVouchers.length ? c.declarado.listaVouchers.map((x) => <tr key={x.operacion}><td><b>{money(x.monto)}</b></td><td className="mono">{x.operacion}</td></tr>)
                    : <tr><td colSpan={2} style={{ textAlign: 'center', color: 'var(--ink3)' }}>No se reportaron vouchers.</td></tr>}
                </tbody></table></div>
                <h4 style={{ marginTop: 18 }}>Transferencias</h4>
                <div className="nu-rc-scroll"><table className="nu-rc-tab"><thead><tr><th>Importe</th><th># Referencia</th></tr></thead><tbody>
                  {c.declarado.listaTransferencias?.length ? c.declarado.listaTransferencias.map((x) => <tr key={x.operacion}><td><b>{money(x.monto)}</b></td><td className="mono">{x.operacion}</td></tr>)
                    : <tr><td colSpan={2} style={{ textAlign: 'center', color: 'var(--ink3)' }}>No se reportaron transferencias.</td></tr>}
                </tbody></table></div>
              </div>
              <div className="nu-rc-sum">
                {fila('Fecha', fechaHora(c.fecha))}
                {fila('Responsable', c.registradoNombre || 'Sin nombre')}
                {c.desde && fila('Periodo', `desde ${fechaHora(c.desde)}`, 'mut')}
                <div className="sep" />
                <div className="hd">Registrado en el sistema</div>
                {fila(`Ventas (${v.cantidad})`, '')}
                {fila('Efectivo', v.efectivo, 'in1')}
                {fila('Tarjeta', v.tarjeta, 'in1')}
                {fila('Transferencia', v.transferencia, 'in1')}
                <div className="sep" />
                {fila('Total de ventas', enCaja)}
                {fila('Otros ingresos', otrosIngresos)}
                {fila('Gastos', g.efectivo ? -g.efectivo : 0)}
                <div className="nu-rc-bar"><span>Total en el sistema</span><span>{money(totalSistema)}</span></div>
                <div className="hd">Registrado por usuario</div>
                {(c.sistema.porUsuario ?? []).length ? c.sistema.porUsuario!.map((u) => fila(`${u.nombre} (${u.cantidad})`, u.total)) : fila('Sin cobros en este corte', '', 'mut')}
                <div className="sep" />
                <div className="hd">Capturado en el corte de caja</div>
                {fila('Total de efectivo reportado', c.declarado.efectivo)}
                {fila('Total vouchers reportado', c.declarado.vouchers)}
                {fila('Total transferencias reportado', c.declarado.transferencias ?? 0)}
                <div className="nu-rc-bar"><span>Total en el reporte de caja</span><span>{money(totalReporte)}</span></div>
                <div className={`nu-rc-res ${tonoDif(dif)}`}>
                  <span>{dif === 0 ? 'La caja cuadra' : dif < 0 ? 'Te faltan' : 'Te sobran'}
                    <small>Efectivo {c.diferencia.efectivo === 0 ? 'cuadra' : `${c.diferencia.efectivo > 0 ? '+' : '−'}${money(Math.abs(c.diferencia.efectivo))}`} · Vouchers {c.diferencia.vouchers === 0 ? 'cuadran' : `${c.diferencia.vouchers > 0 ? '+' : '−'}${money(Math.abs(c.diferencia.vouchers))}`} · Transferencias {difT === 0 ? 'cuadran' : `${difT > 0 ? '+' : '−'}${money(Math.abs(difT))}`}</small></span>
                  <span>{dif === 0 ? money(0) : `${dif > 0 ? '+' : '-'}${money(Math.abs(dif))}`}</span>
                </div>
              </div>
            </div>
            {!!c.cobros?.length && <>
              <SecHead title={`Cobros incluidos (${c.cobros.length})`} />
              <table className="htab"><thead><tr><th>Fecha</th><th>Folio</th><th>Concepto</th><th>Forma de pago</th><th className="r">Efectivo</th><th className="r">Tarjeta</th><th className="r">Transferencia</th><th className="r">Total</th></tr></thead><tbody>
                {c.cobros.map((x) => <tr className="r" key={x.folio}><td className="dt"><b>{fechaCorta(x.fecha)}</b><small>{horaDe(x.fecha)}</small></td>
                  <td className="mono">{x.folio}</td><td>{x.concepto}</td>
                  <td>{x.metodo === 'mixto' ? 'Varios métodos' : x.metodo.charAt(0).toUpperCase() + x.metodo.slice(1)}{x.referencia && <small style={{ display: 'block', color: 'var(--ink3)' }}>Ref. {x.referencia}</small>}</td>
                  {([x.efectivo, x.tarjeta, x.transferencia] as number[]).map((m, k) => <td className="num" key={k} style={m ? undefined : { color: 'var(--ink3)' }}>{m ? money(m) : '—'}</td>)}
                  <td className="num" style={{ fontWeight: 700 }}>{money(x.total)}</td></tr>)}
                <tr className="r"><td colSpan={4}><b>Total</b></td>
                  {(['efectivo', 'tarjeta', 'transferencia', 'total'] as const).map((k) => <td className="num" key={k} style={{ fontWeight: 700 }}>{money(r2(c.cobros!.reduce((a, x) => a + x[k], 0)))}</td>)}</tr>
              </tbody></table>
            </>}
            {!!c.movimientos?.length && <>
              <SecHead title="Gastos y otros ingresos incluidos" />
              <table className="htab"><thead><tr><th>Fecha</th><th>Concepto</th><th>Método</th><th>Registró</th><th className="r">Monto</th></tr></thead><tbody>
                {c.movimientos.map((m) => <tr className="r" key={m.idMovimiento}><td className="dt"><b>{fechaCorta(m.fecha)}</b><small>{horaDe(m.fecha)}</small></td>
                  <td>{m.tipo === 'gasto' ? 'Gasto' : 'Ingreso'}: {m.concepto}</td><td style={{ textTransform: 'capitalize' }}>{m.metodoPago}</td><td>{m.registradoNombre}</td>
                  <td className="num" style={{ color: m.tipo === 'gasto' ? 'var(--bad)' : 'var(--ok)', fontWeight: 700 }}>{m.tipo === 'gasto' ? '−' : '+'}{money(m.monto)}</td></tr>)}
              </tbody></table>
            </>}
            {c.nota && <div className="stbox" style={{ marginTop: 18 }}><span className="sti"><Icon n="info" /></span><span><b style={{ color: 'var(--ink)' }}>Nota de quien hizo el corte:</b> {c.nota}</span></div>}
            <p className="shint" style={{ marginTop: 14 }}>{c.correoEnviado ? 'Se envió el aviso por correo a los administradores.' : 'No se envió aviso por correo (revisa la configuración SMTP).'}</p>
          </>
        );
      })()}
    </>
  );
}

/* ------------------------------ Reportes (admin) ------------------------------ */

function Reportes({ onVer }: { onVer: (id: string) => void }) {
  const [area, setArea] = useState<'' | AreaCaja>('');
  const [per, setPer] = useState<'7' | '30' | 'mes' | 'todo'>('30');
  const rango = useMemo(() => {
    const t = hoy();
    if (per === 'todo') return {};
    if (per === 'mes') return { desde: claveDia(new Date(t.getFullYear(), t.getMonth(), 1)), hasta: claveDia(t) };
    return { desde: claveDia(sumarDias(t, -(Number(per) - 1))), hasta: claveDia(t) };
  }, [per]);
  const { data, loading, error, recargar } = useCarga(async () => {
    const [lista, enCurso] = await Promise.all([cortes.reportes({ area, ...rango }), cortes.enCurso().catch(() => [])]);
    return { lista, enCurso };
  }, [area, rango]);
  const lista = data?.lista ?? [];
  const conDif = lista.filter((c) => c.diferencia.total !== 0);
  const faltantes = r2(lista.reduce((a, c) => a + Math.min(0, c.diferencia.total), 0));
  const sobrantes = r2(lista.reduce((a, c) => a + Math.max(0, c.diferencia.total), 0));

  return (
    <>
      <Kpis items={[
        { label: 'Cortes en el periodo', value: lista.length, tono: 'blue', icon: 'corte' },
        { label: 'Cuadraron', value: lista.length - conDif.length, tono: 'ok', icon: 'check' },
        { label: 'Con diferencia', value: conDif.length, tono: 'warn', icon: 'alerta' },
        { label: 'Faltantes', value: money(-faltantes), tono: 'bad', icon: 'flechaAbajo' },
        { label: 'Sobrantes', value: money(sobrantes), tono: 'purple', icon: 'flechaArriba' },
      ]} />
      {!!data?.enCurso.length && <>
        <SecHead title="Acumulado desde el último corte" />
        <div className="nu-encurso">{data.enCurso.map((e) => (
          <section className="dc" key={e.area}>
            <div className="dsech"><h3 className="dih"><span className="si"><Icon n={e.area === 'recepcion' ? 'recepcion' : 'venta'} /></span>{e.areaNombre}</h3><span className="dcount">desde {fechaHora(e.desde)}</span></div>
            <div className="nu-tot">
              <div><span>Ventas en efectivo</span><b>{money(e.ventas.efectivo)}</b></div>
              <div><span>Ventas con tarjeta</span><b>{money(e.ventas.tarjeta)}</b></div>
              <div><span>Ventas por transferencia</span><b>{money(e.ventas.transferencia)}</b></div>
              <div><span>Otros ingresos / Gastos</span><b>+{money(r2(e.ingresos.efectivo + e.ingresos.tarjeta + e.ingresos.transferencia))} / −{money(e.gastos.efectivo)}</b></div>
              <div className="big"><span>Total en el sistema</span><b>{money(r2(e.ventas.efectivo + e.ventas.tarjeta + e.ventas.transferencia + e.ingresos.efectivo + e.ingresos.tarjeta + e.ingresos.transferencia - e.gastos.efectivo))}</b></div>
            </div>
          </section>
        ))}</div>
      </>}
      <SecHead title="Reportes de cortes">
        <Periodo style={{ marginLeft: 'auto', borderLeft: 'none' }} etiqueta="Caja" value={area} onChange={setArea} opciones={[['', 'Todas'], ['recepcion', 'Recepción'], ['punto_venta', 'Punto de venta']]} />
        <Periodo value={per} onChange={setPer} opciones={[['7', '7 días'], ['30', '30 días'], ['mes', 'Este mes'], ['todo', 'Todo']]} />
      </SecHead>
      {error && <ErrorBox mensaje={error} onRetry={recargar} />}
      <table>
        <thead><tr><th>Corte</th><th>Fecha</th><th>Caja</th><th>Responsable</th><th className="r">Total en el sistema</th><th className="r">Total en el reporte</th><th className="r">Resultado</th></tr></thead>
        <tbody>
          {loading ? <Cargando cols={7} /> : lista.length ? lista.map((c) => (
            <tr className="r" key={c.idCorte} style={{ cursor: 'pointer' }} onClick={() => onVer(c.idCorte)} title="Ver reporte">
              <td className="mono">{c.folio}</td>
              <td className="dt"><b>{fechaCorta(c.fecha)}</b><small>{horaDe(c.fecha)}</small></td>
              <td>{c.areaNombre}</td>
              <td><div className="huser">{c.registradoNombre ? <><span className="av">{iniciales(c.registradoNombre)}</span>{c.registradoNombre}</> : <span className="none">—</span>}</div></td>
              <td className="num">{money(r2(c.esperado.efectivo + c.esperado.vouchers + (c.esperado.transferencias ?? 0)))}</td>
              <td className="num">{money(r2(c.declarado.efectivo + c.declarado.vouchers + (c.declarado.transferencias ?? 0)))}</td>
              <td className="num"><span className={`nu-dif ${tonoDif(c.diferencia.total)}`}>{resultado(c.diferencia.total)}</span></td>
            </tr>
          )) : <EmptyRow cols={7} title="Sin cortes" text="Aquí verás cada corte con lo registrado en el sistema, lo capturado en caja y la diferencia." />}
        </tbody>
      </table>
    </>
  );
}

/* --------------------------------- Página --------------------------------- */

export default function Corte() {
  const yo = useSesion();
  const esAdmin = yo.rol === 'administrador';
  const { data, loading, error, recargar } = useCarga(async () => {
    const [config] = await Promise.all([cortes.configuracion()]);
    return { config };
  });
  const [vista, setVista] = useState<'reportes' | 'corte'>('reportes');
  const [areaAdmin, setAreaAdmin] = useState<AreaCaja>('recepcion');
  const [recibo, setRecibo] = useState<ReciboCorte | null>(null);
  const [ver, setVer] = useState<string | null>(null);
  const denominaciones = data?.config.denominaciones ?? [];
  const area = esAdmin ? areaAdmin : data?.config.areaPropia ?? null;

  if (esAdmin && ver) return <ReporteDetalle id={ver} denominaciones={denominaciones} onVolver={() => setVer(null)} />;

  const captura = (
    <>
      {recibo && (
        <section className="dc" style={{ marginBottom: 22 }}>
          <div className="nu-recibo"><div className="ok"><Icon n="check" w={2.4} /></div>
            <h4>Corte {recibo.folio} enviado</h4>
            <p>{recibo.areaNombre} · {fechaHora(recibo.fecha)} · Reportaste {money(recibo.declarado.efectivo)} en efectivo, {money(recibo.declarado.vouchers)} en vouchers y {money(recibo.declarado.transferencias ?? 0)} en transferencias: <b>{money(r2(recibo.declarado.efectivo + recibo.declarado.vouchers + (recibo.declarado.transferencias ?? 0)))}</b> en total.</p>
            <p style={{ marginTop: 6 }}>La administración revisa el resultado.</p>
            <button className="btn glass" style={{ marginTop: 14 }} onClick={() => setRecibo(null)}>Hacer otro corte</button></div>
        </section>
      )}
      {!recibo && area && denominaciones.length > 0 && <CapturaCorte area={area} denominaciones={denominaciones} onEnviado={(r) => { setRecibo(r); void recargar(true); }} />}
      {!recibo && !area && !loading && <div className="dempty">Tu usuario no tiene una caja asignada.</div>}
    </>
  );

  return (
    <>
      {error && <ErrorBox mensaje={error} onRetry={recargar} />}
      {esAdmin ? (
        <>
          <div className="tabrow" style={{ marginBottom: 22 }}>
            <Tabs value={vista} onChange={setVista} tabs={[['reportes', 'Reportes'], ['corte', 'Hacer corte']]} />
            {vista === 'corte' && <Periodo style={{ marginLeft: 'auto', borderLeft: 'none' }} etiqueta="Caja" value={areaAdmin} onChange={(a) => { setAreaAdmin(a); setRecibo(null); }}
              opciones={[['recepcion', 'Recepción'], ['punto_venta', 'Punto de venta']]} />}
          </div>
          {vista === 'reportes' ? <Reportes onVer={setVer} /> : captura}
        </>
      ) : captura}
    </>
  );
}
