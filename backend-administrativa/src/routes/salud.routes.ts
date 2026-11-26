import { Router } from 'express';
import { isValidObjectId, type Model } from 'mongoose';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler, manejarErrores } from '../lib/asynchandler';
import { BASE, Enfermedad, Lesion, prepararCatalogo } from '../models/Salud/catalogo';

// Catálogos de enfermedades y lesiones para el registro de clientes.
//   GET /api/salud/:tipo                → activos, para los formularios (cualquier sesión del personal)
//   /api/enfermedades y /api/lesiones   → CRUD. Lectura: administrador, recepción y vendedor;
//                                         alta, edición y baja: administrador.
const MODELOS = { enfermedades: Enfermedad, lesiones: Lesion } as const;

const router = Router();
router.use(requireAuth);
router.get('/:tipo', asyncHandler(async (req, res) => {
    const tipo = req.params.tipo as keyof typeof MODELOS;
    if (!(tipo in MODELOS)) return res.status(404).json({ error: 'Catálogo no encontrado.' });
    await prepararCatalogo(MODELOS[tipo], BASE[tipo]);
    const filas = await MODELOS[tipo].find({ estatus: { $ne: 'inactivo' } }).select('nombre').sort({ nombre: 1 })
        .collation({ locale: 'es', strength: 2 }).lean();
    res.json(filas.map((f: any) => ({ id: String(f._id), nombre: String(f.nombre) })));
}));
router.use(manejarErrores);
export default router;

function crud(Modelo: Model<any>, nombres: string[], etiqueta: string) {
    const r = Router();
    const error = (res: any, status: number, mensaje: string) => res.status(status).json({ error: mensaje });
    const nombreValido = (v: unknown) => {
        const n = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
        return n.length >= 2 && n.length <= 80 ? n : null;
    };
    const duplicado = (err: any) => err?.code === 11000;
    const escribir = requireRole('administrador');

    r.use(requireAuth, requireRole('administrador', 'recepcion', 'vendedor'));
    r.use(asyncHandler(async (_req, _res, next) => { await prepararCatalogo(Modelo, nombres); next(); }));

    // ?estatus=activo|inactivo & ?q=texto
    r.get('/', asyncHandler(async (req, res) => {
        const filtro: Record<string, any> = {};
        if (req.query.estatus === 'activo' || req.query.estatus === 'inactivo') filtro.estatus = req.query.estatus;
        if (typeof req.query.q === 'string' && req.query.q.trim()) {
            filtro.nombre = { $regex: req.query.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
        }
        res.json(await Modelo.find(filtro).sort({ nombre: 1 }).collation({ locale: 'es', strength: 2 }));
    }));

    r.get('/:id', asyncHandler(async (req, res) => {
        if (!isValidObjectId(req.params.id)) return error(res, 400, 'ID inválido');
        const item = await Modelo.findById(req.params.id);
        if (!item) return error(res, 404, `${etiqueta} no encontrada`);
        res.json(item);
    }));

    r.post('/', escribir, asyncHandler(async (req, res) => {
        const nombre = nombreValido(req.body?.nombre);
        if (!nombre) return error(res, 400, 'El nombre es obligatorio (2 a 80 caracteres)');
        try {
            res.status(201).json(await Modelo.create({ nombre, estatus: req.body?.estatus === 'inactivo' ? 'inactivo' : 'activo' }));
        } catch (err) {
            if (duplicado(err)) return error(res, 409, `Ya existe esa ${etiqueta.toLowerCase()} en el catálogo`);
            throw err;
        }
    }));

    r.patch('/:id', escribir, asyncHandler(async (req, res) => {
        if (!isValidObjectId(req.params.id)) return error(res, 400, 'ID inválido');
        const item = await Modelo.findById(req.params.id);
        if (!item) return error(res, 404, `${etiqueta} no encontrada`);
        if (req.body?.nombre !== undefined) {
            const nombre = nombreValido(req.body.nombre);
            if (!nombre) return error(res, 400, 'El nombre debe tener de 2 a 80 caracteres');
            item.nombre = nombre;
        }
        if (req.body?.estatus === 'activo' || req.body?.estatus === 'inactivo') item.estatus = req.body.estatus;
        try {
            res.json(await item.save());
        } catch (err) {
            if (duplicado(err)) return error(res, 409, `Ya existe esa ${etiqueta.toLowerCase()} en el catálogo`);
            throw err;
        }
    }));

    // Se quita del catálogo; los clientes que ya la tienen la conservan (en su ficha se guarda como texto).
    r.delete('/:id', escribir, asyncHandler(async (req, res) => {
        if (!isValidObjectId(req.params.id)) return error(res, 400, 'ID inválido');
        const item = await Modelo.findByIdAndDelete(req.params.id);
        if (!item) return error(res, 404, `${etiqueta} no encontrada`);
        res.json({ mensaje: `${etiqueta} eliminada del catálogo` });
    }));

    r.use(manejarErrores);
    return r;
}

export const enfermedadesRoutes = crud(Enfermedad, BASE.enfermedades, 'Enfermedad');
export const lesionesRoutes = crud(Lesion, BASE.lesiones, 'Lesión');
