import { Schema, model } from 'mongoose';

// Notificaciones que ve el cliente en la app móvil. idCliente es el id del cliente en
// PostgreSQL (webcobro.clientes.id) guardado como texto. tipo 'admin' = aviso de la administración.
const notificacionSchema = new Schema({
    idCliente: { type: String, required: true, index: true },
    tipo: { type: String, default: 'admin' },
    titulo: { type: String, required: true },
    mensaje: { type: String, default: '' },
    leida: { type: Boolean, default: false },
    fecha: { type: Date, default: Date.now },
    // Agrupa los avisos enviados en el mismo envío (a todos los clientes o a uno).
    lote: { type: String, default: '' },
});
notificacionSchema.index({ idCliente: 1, fecha: -1 });

export const Notificacion = model('NotificacionMovil', notificacionSchema, 'movil_notificaciones');
