import { Router } from 'express';
import type { Pool } from 'pg';
import { asyncHandler, manejarErrores } from '../lib/asynchandler';
import { Notificacion } from '../models/Notificaciones/notificacion';

// Avisos de la administración para la app móvil (solo administrador).
//   GET  /api/avisos                              → últimos envíos (agrupados por lote)
//   POST /api/avisos  { titulo, mensaje, idCliente? } → a todos los clientes activos o a uno solo
// La app los lee en GET /movil/api/notificaciones.
export function crearRutasAvisos(pool: Pool) {
    const router = Router();

    router.get('/', asyncHandler(async (_req, res) => {
        const lotes = await Notificacion.aggregate([
            { $match: { tipo: 'admin' } },
            { $group: { _id: { $cond: [{ $eq: ['$lote', ''] }, '$_id', '$lote'] }, titulo: { $first: '$titulo' }, mensaje: { $first: '$mensaje' },
                fecha: { $max: '$fecha' }, destinatarios: { $sum: 1 }, leidas: { $sum: { $cond: ['$leida', 1, 0] } } } },
            { $sort: { fecha: -1 } },
            { $limit: 50 },
        ]);
        res.json(lotes.map((l) => ({ idAviso: String(l._id), titulo: l.titulo, mensaje: l.mensaje, fecha: l.fecha, destinatarios: l.destinatarios, leidas: l.leidas })));
    }));

    router.post('/', asyncHandler(async (req, res) => {
        const titulo = typeof req.body?.titulo === 'string' ? req.body.titulo.trim() : '';
        const mensaje = typeof req.body?.mensaje === 'string' ? req.body.mensaje.trim() : '';
        if (titulo.length < 3 || titulo.length > 120) return res.status(400).json({ error: 'El título debe tener de 3 a 120 caracteres.' });
        if (mensaje.length > 500) return res.status(400).json({ error: 'El mensaje admite máximo 500 caracteres.' });

        const idCliente = req.body?.idCliente;
        let destinatarios: string[];
        if (idCliente !== undefined && idCliente !== null && idCliente !== '') {
            const id = Number(idCliente);
            if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Cliente inválido.' });
            const r = await pool.query('SELECT id FROM webcobro.clientes WHERE id = $1 AND activo = TRUE', [id]);
            if (!r.rowCount) return res.status(404).json({ error: 'Cliente no encontrado o inactivo.' });
            destinatarios = [String(id)];
        } else {
            destinatarios = (await pool.query('SELECT id FROM webcobro.clientes WHERE activo = TRUE ORDER BY id')).rows.map((c) => String(c.id));
        }
        const lote = `aviso-${Date.now().toString(36)}`;
        const fecha = new Date();
        if (destinatarios.length) {
            await Notificacion.insertMany(destinatarios.map((id) => ({ idCliente: id, tipo: 'admin', titulo, mensaje, leida: false, fecha, lote })));
        }
        res.status(201).json({ idAviso: lote, titulo, mensaje, fecha, destinatarios: destinatarios.length });
    }));

    router.use(manejarErrores);
    return router;
}
