import { useEffect, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import { Drawer, Field } from './kit';
import { fechaCorta, horaDe, money } from '../lib/format';

export type MetodoPago = 'efectivo' | 'tarjeta' | 'transferencia' | 'mixto';
/** payments solo aplica al pago mixto: la parte en efectivo y el resto con tarjeta o transferencia. */
export interface DatosPago {
  metodoPago: MetodoPago; efectivoRecibido?: number; referencia?: string;
  payments?: { method: 'efectivo' | 'tarjeta' | 'transferencia'; amount: number }[];
}

const METODOS: [MetodoPago, string, IconName, string][] = [
  ['efectivo', 'Efectivo', 'dinero', 'Calcula el cambio'],
  ['tarjeta', 'Tarjeta', 'tarjeta', 'Débito o crédito en terminal'],
  ['transferencia', 'Transferencia', 'transferencia', 'Captura la referencia'],
  ['mixto', 'Pago mixto', 'cambios', 'Parte en efectivo y el resto con tarjeta o transferencia'],
];

const redondear = (n: number) => Math.round(n * 100) / 100;

/** Panel lateral de cobro: mismo flujo en Recepción, Membresías y Punto de venta. */
export function CobroDrawer({ open, onClose, titulo, sub, total, resumen, onCobrar, extra, etiqueta = 'Cobrar', mixto = false }: {
  open: boolean; onClose: () => void; titulo: string; sub?: ReactNode; total: number; resumen: ReactNode;
  onCobrar: (p: DatosPago) => Promise<void>; extra?: ReactNode; etiqueta?: string;
  /** Muestra la opción de pago mixto (efectivo + tarjeta o transferencia). */
  mixto?: boolean;
}) {
  const [metodo, setMetodo] = useState<MetodoPago>('efectivo');
  const [recibido, setRecibido] = useState('');
  const [ref, setRef] = useState('');
  const [parteEf, setParteEf] = useState('');
  const [resto, setResto] = useState<'tarjeta' | 'transferencia'>('tarjeta');
  const [err, setErr] = useState('');
  const [cobrando, setCobrando] = useState(false);
  useEffect(() => { if (open) { setMetodo('efectivo'); setRecibido(''); setRef(''); setParteEf(''); setResto('tarjeta'); setErr(''); } }, [open]);

  const rec = Number(recibido || 0);
  const ef = redondear(Number(parteEf || 0));
  const restante = redondear(total - ef);
  // En efectivo el cambio es sobre el total; en mixto, sobre la parte en efectivo.
  const conEfectivo = metodo === 'efectivo' || metodo === 'mixto';
  const cambio = rec - (metodo === 'mixto' ? ef : total);
  const cobrar = async () => {
    if (metodo === 'efectivo' && rec < total) { setErr(`El efectivo no alcanza: faltan ${money(total - rec)}.`); return; }
    if (metodo === 'mixto') {
      if (!(ef > 0) || !(restante > 0)) { setErr(`La parte en efectivo debe ser mayor a $0 y menor a ${money(total)}.`); return; }
      if (rec < ef) { setErr(`El efectivo recibido no cubre la parte en efectivo: faltan ${money(ef - rec)}.`); return; }
    }
    setCobrando(true);
    try {
      await onCobrar(metodo === 'mixto'
        ? { metodoPago: 'mixto', efectivoRecibido: rec, payments: [{ method: 'efectivo', amount: ef }, { method: resto, amount: restante }], ...(resto === 'transferencia' ? { referencia: ref.trim() } : {}) }
        : { metodoPago: metodo, ...(metodo === 'efectivo' ? { efectivoRecibido: rec } : {}), ...(metodo === 'transferencia' ? { referencia: ref.trim() } : {}) });
    } finally { setCobrando(false); }
  };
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
        {metodo === 'transferencia' && (
          <Field label="Referencia" opt last><input value={ref} placeholder="Ej. 0042 3381" onChange={(e) => setRef(e.target.value)} /></Field>
        )}
        {metodo === 'tarjeta' && <p className="shint" style={{ margin: '0 0 14px' }}>Cobra en la terminal y confirma cuando el pago sea aprobado.</p>}
        {metodo === 'mixto' && (
          <>
            <Field label="Parte en efectivo" req>
              <div className="money big"><span>$</span><input inputMode="decimal" placeholder="0" value={parteEf} onChange={(e) => { setParteEf(e.target.value.replace(/[^\d.]/g, '')); setErr(''); }} /></div>
            </Field>
            <Field label={`Resto (${money(restante > 0 ? restante : 0)}) con`} req>
              <div className="seg" style={{ flexDirection: 'row', width: '100%' }}>
                {(['tarjeta', 'transferencia'] as const).map((m) => (
                  <button type="button" key={m} className={resto === m ? 'on' : ''} onClick={() => setResto(m)} style={{ width: '50%' }}>{m === 'tarjeta' ? 'Tarjeta' : 'Transferencia'}</button>
                ))}
              </div>
            </Field>
            {resto === 'transferencia' && <Field label="Referencia" opt><input value={ref} placeholder="Ej. 0042 3381" onChange={(e) => setRef(e.target.value)} /></Field>}
            <Field label="Efectivo recibido" req error={err} last>
              <div className="money big"><span>$</span><input inputMode="decimal" placeholder={parteEf || '0'} value={recibido} onChange={(e) => { setRecibido(e.target.value.replace(/[^\d.]/g, '')); setErr(''); }} /></div>
              {ef > 0 && <div className="nu-quick">{[ef, 100, 200, 500, 1000].filter((v, i, a) => v >= ef && a.indexOf(v) === i).slice(0, 4).map((v) => (
                <button type="button" key={v} onClick={() => { setRecibido(String(v)); setErr(''); }}>{v === ef ? 'Exacto' : money(v)}</button>))}</div>}
            </Field>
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
          {ticket.referencia && <div className="tkr"><span>Referencia</span><b>{ticket.referencia}</b></div>}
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
