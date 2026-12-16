import { useEffect, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import { Drawer, Field } from './kit';
import { fechaCorta, horaDe, money } from '../lib/format';

export type MetodoPago = 'efectivo' | 'tarjeta' | 'transferencia' | 'mixto';
/** payments solo aplica al pago mixto: de 2 a 3 métodos distintos (efectivo, tarjeta, transferencia) que suman el total. */
export interface DatosPago {
  metodoPago: MetodoPago; efectivoRecibido?: number; referencia?: string;
  payments?: { method: 'efectivo' | 'tarjeta' | 'transferencia'; amount: number }[];
}

const METODOS: [MetodoPago, string, IconName, string][] = [
  ['efectivo', 'Efectivo', 'dinero', 'Calcula el cambio'],
  ['tarjeta', 'Tarjeta', 'tarjeta', 'Captura el número del voucher'],
  ['transferencia', 'Transferencia', 'transferencia', 'Captura el número de transacción'],
  ['mixto', 'Varios métodos', 'cambios', 'Reparte el total entre efectivo, tarjeta y transferencia'],
];

const redondear = (n: number) => Math.round(n * 100) / 100;
type Parte = 'efectivo' | 'tarjeta' | 'transferencia';
const PARTES: [Parte, string][] = [['efectivo', 'Efectivo'], ['tarjeta', 'Tarjeta'], ['transferencia', 'Transferencia']];
const SIN_PARTES: Record<Parte, string> = { efectivo: '', tarjeta: '', transferencia: '' };

/** Panel lateral de cobro: mismo flujo en Recepción, Membresías y Punto de venta. */
export function CobroDrawer({ open, onClose, titulo, sub, total, resumen, onCobrar, extra, etiqueta = 'Cobrar', mixto = false }: {
  open: boolean; onClose: () => void; titulo: string; sub?: ReactNode; total: number; resumen: ReactNode;
  onCobrar: (p: DatosPago) => Promise<void>; extra?: ReactNode; etiqueta?: string;
  /** Muestra la opción de pagar con varios métodos (2 o 3 entre efectivo, tarjeta y transferencia). */
  mixto?: boolean;
}) {
  const [metodo, setMetodo] = useState<MetodoPago>('efectivo');
  const [recibido, setRecibido] = useState('');
  // Números de transacción del voucher de la terminal y de la transferencia (para cotejar el corte de caja).
  const [ref, setRef] = useState('');
  const [refTarjeta, setRefTarjeta] = useState('');
  const [partes, setPartes] = useState<Record<Parte, string>>(SIN_PARTES);
  const [err, setErr] = useState('');
  const [cobrando, setCobrando] = useState(false);
  useEffect(() => { if (open) { setMetodo('efectivo'); setRecibido(''); setRef(''); setRefTarjeta(''); setPartes(SIN_PARTES); setErr(''); } }, [open]);

  const rec = Number(recibido || 0);
  const monto = (k: Parte) => redondear(Number(partes[k] || 0));
  const ef = monto('efectivo');
  const repartido = redondear(PARTES.reduce((t, [k]) => t + monto(k), 0));
  const restante = redondear(total - repartido);
  const usadas = PARTES.filter(([k]) => monto(k) > 0).map(([k]) => k);
  /** Llena un método con lo que falta por repartir. */
  const completar = (k: Parte) => { setPartes((x) => ({ ...x, [k]: String(redondear(monto(k) + restante)) })); setErr(''); };
  // En efectivo el cambio es sobre el total; en mixto, sobre la parte en efectivo.
  const conEfectivo = metodo === 'efectivo' || (metodo === 'mixto' && ef > 0);
  const cambio = rec - (metodo === 'mixto' ? ef : total);
  const conTarjeta = metodo === 'tarjeta' || (metodo === 'mixto' && monto('tarjeta') > 0);
  const conTransf = metodo === 'transferencia' || (metodo === 'mixto' && monto('transferencia') > 0);
  const cobrar = async () => {
    if (metodo === 'efectivo' && rec < total) { setErr(`El efectivo no alcanza: faltan ${money(total - rec)}.`); return; }
    if (metodo === 'mixto') {
      if (usadas.length < 2) { setErr('Captura el importe de al menos dos métodos de pago.'); return; }
      if (restante !== 0) { setErr(restante > 0 ? `Faltan ${money(restante)} por repartir.` : `Te pasaste por ${money(-restante)}: la suma debe ser ${money(total)}.`); return; }
      if (ef > 0 && rec < ef) { setErr(`El efectivo recibido no cubre la parte en efectivo: faltan ${money(ef - rec)}.`); return; }
    }
    // Número de transacción opcional. Se guarda en un solo campo; con tarjeta y transferencia a la vez se distinguen con TAR / TRF.
    const rt = conTarjeta ? refTarjeta.trim() : '', rf = conTransf ? ref.trim() : '';
    const referencia = rt && rf ? `TAR ${rt} / TRF ${rf}` : rt || rf;
    setCobrando(true);
    try {
      await onCobrar(metodo === 'mixto'
        ? { metodoPago: 'mixto', ...(ef > 0 ? { efectivoRecibido: rec } : {}), payments: usadas.map((k) => ({ method: k, amount: monto(k) })), ...(referencia ? { referencia } : {}) }
        : { metodoPago: metodo, ...(metodo === 'efectivo' ? { efectivoRecibido: rec } : {}), ...(referencia ? { referencia } : {}) });
    } finally { setCobrando(false); }
  };
  const campoTarjeta = (unico: boolean) => (
    <Field label="Número de transacción (tarjeta)" opt last={unico} error={unico ? err : undefined} hint="Viene impreso en el voucher de la terminal. Se usa para cotejar el corte de caja.">
      <input className="mono" value={refTarjeta} maxLength={24} placeholder="Ej. 482913" onChange={(e) => { setRefTarjeta(e.target.value); setErr(''); }} /></Field>
  );
  const campoTransf = (unico: boolean) => (
    <Field label="Número de transacción (transferencia)" opt last={unico} error={unico ? err : undefined} hint="Clave de rastreo o referencia del comprobante. Se usa para cotejar el corte de caja.">
      <input className="mono" value={ref} maxLength={24} placeholder="Ej. 0042 3381" onChange={(e) => { setRef(e.target.value); setErr(''); }} /></Field>
  );
  return (
    <Drawer open={open} onClose={onClose} title={titulo} sub={sub} onSubmit={cobrar}
      footer={<>
        <button type="button" className="btn glass wide" disabled={cobrando || total < 0} onClick={cobrar}>
          {cobrando ? <span className="nu-spin" /> : <Icon n="check" w={2.4} />}{cobrando ? 'Cobrando…' : `${etiqueta} ${money(total)}`}
        </button>
        <button type="button" className="btn cancel" onClick={onClose}>Cancelar</button>
      </>}>
      <div className="lbl">Concepto</div>
      <div className="sbox" style={{ paddingBottom: 18 }}>{resumen}</div>
      {extra}
      <div className="lbl">Forma de pago</div>
      <div className="sbox">
        <div className="mtypes">
          {METODOS.filter(([k]) => mixto || k !== 'mixto').map(([k, l, ic, d]) => (
            <button type="button" key={k} className={metodo === k ? 'on' : ''} onClick={() => { setMetodo(k); setErr(''); }}>
              <span className="mti" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}><Icon n={ic} /></span><b>{l}</b><small>{d}</small>
            </button>
          ))}
        </div>
        <div style={{ height: 14 }} />
        {metodo === 'efectivo' && (
          <Field label="Efectivo recibido" req error={err} last>
            <div className="money big"><span>$</span><input inputMode="decimal" placeholder={String(total)} value={recibido} onChange={(e) => { setRecibido(e.target.value.replace(/[^\d.]/g, '')); setErr(''); }} /></div>
            <div className="nu-quick">{[total, 100, 200, 500, 1000].filter((v, i, a) => v >= total && a.indexOf(v) === i).slice(0, 4).map((v) => (
              <button type="button" key={v} onClick={() => { setRecibido(String(v)); setErr(''); }}>{v === total ? 'Exacto' : money(v)}</button>))}</div>
          </Field>
        )}
        {metodo === 'tarjeta' && campoTarjeta(true)}
        {metodo === 'transferencia' && campoTransf(true)}
        {metodo === 'mixto' && (
          <>
            {PARTES.map(([k, l]) => (
              <Field key={k} label={l}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <div className="money big" style={{ flex: 1 }}><span>$</span><input inputMode="decimal" placeholder="0" aria-label={`Importe con ${l.toLowerCase()}`} value={partes[k]}
                    onChange={(e) => { setPartes((x) => ({ ...x, [k]: e.target.value.replace(/[^\d.]/g, '') })); setErr(''); }} /></div>
                  {restante > 0 && <button type="button" className="btn line sm" onClick={() => completar(k)}>+ {money(restante)}</button>}
                </div>
              </Field>
            ))}
            <p className="shint" style={{ margin: '-4px 0 14px', color: restante === 0 ? 'var(--ok)' : restante < 0 ? 'var(--bad)' : undefined }}>
              {restante === 0 ? `Repartido completo: ${money(total)}.` : restante > 0 ? `Falta por repartir: ${money(restante)} de ${money(total)}.` : `Te pasaste por ${money(-restante)}.`}</p>
            {monto('tarjeta') > 0 && campoTarjeta(false)}
            {monto('transferencia') > 0 && campoTransf(false)}
            {ef > 0 && (
              <Field label="Efectivo recibido" req last>
                <div className="money big"><span>$</span><input inputMode="decimal" placeholder={String(ef)} value={recibido} onChange={(e) => { setRecibido(e.target.value.replace(/[^\d.]/g, '')); setErr(''); }} /></div>
                <div className="nu-quick">{[ef, 100, 200, 500, 1000].filter((v, i, a) => v >= ef && a.indexOf(v) === i).slice(0, 4).map((v) => (
                  <button type="button" key={v} onClick={() => { setRecibido(String(v)); setErr(''); }}>{v === ef ? 'Exacto' : money(v)}</button>))}</div>
              </Field>
            )}
            {err && <div className="msg" style={{ display: 'block', color: 'var(--bad)', fontSize: 13, margin: '-4px 0 14px' }}>{err}</div>}
          </>
        )}
      </div>
      <div className={`vprev ${conEfectivo && recibido && cambio < 0 ? 'bad' : ''}`}>
        <span>{conEfectivo && recibido ? (cambio < 0 ? 'Falta' : 'Cambio') : 'Total a cobrar'}</span>
        <b className="after">{money(conEfectivo && recibido ? Math.abs(cambio) : total)}</b>
      </div>
    </Drawer>
  );
}

export interface Ticket {
  folio: string; fecha: string; cliente?: string; usuario?: string | null; metodoPago: string; total: number;
  pagos?: { metodo: string; monto: number }[];
  efectivoRecibido?: number | null; cambio?: number | null; referencia?: string | null; codigo?: string | null;
  items: { descripcion: string; cantidad: number; precioUnitario: number; importe: number }[];
  membresia?: string; fechaInicio?: string; fechaFin?: string; clase?: string; fechaClase?: string; horaClase?: string;
}

/** Comprobante con opción de imprimir (impresora del navegador). */
export function TicketDialog({ ticket, onClose }: { ticket: Ticket | null; onClose: () => void }) {
  if (!ticket) return null;
  return (
    <div className="dlg-veil show" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dlg nu-ticket" role="dialog" aria-label="Comprobante de pago">
        <div className="dic ok"><Icon n="on" /></div>
        <h5>Cobro registrado</h5>
        <div className="nu-tk" id="nu-ticket-print">
          <img src="/branding/nuucleo-logo-blanco.png" alt="Nuucleo" />
          <div className="tkr"><span>Folio</span><b className="mono">{ticket.folio}</b></div>
          <div className="tkr"><span>Fecha</span><b>{fechaCorta(ticket.fecha)} · {horaDe(ticket.fecha)}</b></div>
          {ticket.cliente && <div className="tkr"><span>Cliente</span><b>{ticket.cliente}</b></div>}
          {ticket.codigo && <div className="tkr"><span>Código</span><b className="mono">{ticket.codigo}</b></div>}
          {ticket.membresia && <div className="tkr"><span>Vigencia</span><b>{fechaCorta(ticket.fechaInicio)} – {fechaCorta(ticket.fechaFin)}</b></div>}
          {ticket.clase && <div className="tkr"><span>Clase</span><b>{ticket.clase} · {fechaCorta(ticket.fechaClase)} {ticket.horaClase}</b></div>}
          <div className="tksep" />
          {ticket.items.map((i, k) => <div className="tkr" key={k}><span>{i.cantidad} × {i.descripcion}</span><b>{money(i.importe)}</b></div>)}
          <div className="tksep" />
          <div className="tkr tot"><span>Total</span><b>{money(ticket.total)}</b></div>
          <div className="tkr"><span>Pago</span><b style={{ textTransform: 'capitalize' }}>{ticket.metodoPago}</b></div>
          {ticket.pagos?.map((p) => <div className="tkr" key={p.metodo}><span style={{ textTransform: 'capitalize' }}>· {p.metodo}</span><b>{money(p.monto)}</b></div>)}
          {ticket.efectivoRecibido != null && <div className="tkr"><span>Recibido</span><b>{money(ticket.efectivoRecibido)}</b></div>}
          {ticket.cambio != null && <div className="tkr"><span>Cambio</span><b>{money(ticket.cambio)}</b></div>}
          {ticket.referencia && <div className="tkr"><span>No. transacción</span><b>{ticket.referencia}</b></div>}
          {ticket.usuario && <div className="tkr"><span>Atendió</span><b>{ticket.usuario}</b></div>}
        </div>
        <div className="btns">
          <button className="btn acc" onClick={() => window.print()}><Icon n="imprimir" />Imprimir comprobante</button>
          <button className="btn" style={{ color: 'var(--ink2)', fontWeight: 500 }} onClick={onClose}>Listo</button>
        </div>
      </div>
    </div>
  );
}
