// Pago con varios métodos (clases y membresías): de 2 a 3 métodos distintos entre efectivo,
// tarjeta y transferencia, con importes positivos que suman exactamente el total.
const METODOS = ['efectivo', 'tarjeta', 'transferencia'];
const error = message => Object.assign(new Error(message), { status: 400 });
function centavos(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+(\.\d{1,2})?$/.test(String(value))) throw error('Importe inválido: usa hasta dos decimales.');
  const n = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(n) || n < 0 || n > 9999999999) throw error('Importe fuera de rango.');
  return n;
}
function validarMixto(body, total) {
  const pagos = body.payments;
  if (!Array.isArray(pagos) || pagos.length < 2 || pagos.length > 3) throw error('El pago con varios métodos requiere dos o tres métodos.');
  const vistos = new Set();
  const partes = pagos.map((p) => {
    const metodo = p?.method;
    if (!METODOS.includes(metodo)) throw error('Los métodos deben ser efectivo, tarjeta o transferencia.');
    if (vistos.has(metodo)) throw error('No repitas el mismo método de pago.');
    vistos.add(metodo);
    const monto = centavos(p.amount);
    if (monto <= 0) throw error('Cada método debe tener un importe mayor a $0.');
    return { metodo, monto };
  });
  if (partes.reduce((t, p) => t + p.monto, 0) !== centavos(total)) throw error('La suma de los métodos debe cubrir exactamente el total.');
  const efectivo = partes.find((p) => p.metodo === 'efectivo')?.monto ?? 0;
  let recibido = null;
  if (efectivo > 0) {
    recibido = centavos(body.efectivoRecibido);
    if (recibido < efectivo) throw error('El efectivo recibido no cubre la parte en efectivo.');
  }
  return {
    pagos: partes.map((p) => ({ metodo: p.metodo, monto: p.monto / 100 })),
    efectivoRecibido: recibido === null ? null : recibido / 100,
    cambio: recibido === null ? null : (recibido - efectivo) / 100,
    // Números de transacción de la tarjeta y/o la transferencia (para cotejar el corte de caja).
    referencia: vistos.has('transferencia') || vistos.has('tarjeta') ? String(body.referencia ?? '').trim() : null,
  };
}
module.exports = { validarMixto };
