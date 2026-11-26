import { Schema, model, type Model } from 'mongoose';

// Catálogos de enfermedades y lesiones que se ofrecen al registrar un cliente. El cliente guarda
// textos (webcobro.clientes.enfermedades / lesiones): lo que no esté aquí se registra como
// "adicional" en su ficha, y borrar algo del catálogo no lo quita de los clientes que ya lo tienen.

/** Nombre sin acentos, mayúsculas ni espacios repetidos: evita repetidos como "Asma" y "ásma". */
export const claveDe = (nombre: string) =>
    nombre.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

function crearCatalogo(nombreModelo: string, coleccion: string) {
    const esquema = new Schema(
        {
            nombre: { type: String, required: true, trim: true, maxlength: 80 },
            clave: { type: String, unique: true, sparse: true },
            estatus: { type: String, enum: ['activo', 'inactivo'], default: 'activo' },
            fechaCreacion: { type: Date, default: Date.now, immutable: true },
        },
        {
            toJSON: {
                transform(_doc, ret: Record<string, any>) {
                    ret.id = ret._id.toString();
                    delete ret._id;
                    delete ret.__v;
                    delete ret.clave;
                    return ret;
                },
            },
        },
    );
    esquema.pre('validate', function () {
        (this as any).clave = claveDe(String((this as any).nombre ?? ''));
    });
    return model(nombreModelo, esquema, coleccion);
}

export const Enfermedad = crearCatalogo('Enfermedad', 'webadministrativa_enfermedades') as unknown as Model<any>;
export const Lesion = crearCatalogo('Lesion', 'webadministrativa_lesiones') as unknown as Model<any>;

// Listas iniciales: se cargan la primera vez que se consulta un catálogo vacío.
export const BASE = {
    enfermedades: ['Asma', 'Diabetes tipo 1', 'Diabetes tipo 2', 'Hipertensión arterial', 'Hipotensión', 'Cardiopatía', 'Arritmia cardiaca',
        'Epilepsia', 'Migraña', 'Hipotiroidismo', 'Hipertiroidismo', 'Anemia', 'Artritis', 'Osteoporosis', 'Obesidad', 'Colesterol alto',
        'Enfermedad renal', 'Hernia discal', 'Escoliosis', 'Vértigo', 'Ansiedad', 'Depresión', 'Alergia a medicamentos', 'Embarazo', 'Fibromialgia'],
    lesiones: ['Esguince de tobillo', 'Esguince de rodilla', 'Lesión de ligamento cruzado', 'Lesión de menisco', 'Tendinitis rotuliana',
        'Tendinitis de Aquiles', 'Fascitis plantar', 'Lesión de manguito rotador', 'Luxación de hombro', 'Tendinitis de hombro', 'Epicondilitis (codo de tenista)',
        'Túnel carpiano', 'Esguince de muñeca', 'Lumbalgia', 'Hernia lumbar', 'Cervicalgia', 'Contractura muscular', 'Desgarre muscular',
        'Fractura reciente', 'Cirugía reciente', 'Periostitis tibial'],
};

const preparados = new Set<string>();
/**
 * Deja listo el catálogo: completa la clave de registros antiguos y, si está vacío, carga la lista
 * inicial. Es idempotente y se ejecuta una vez por proceso.
 */
export async function prepararCatalogo(Modelo: Model<any>, nombres: string[]) {
    if (preparados.has(Modelo.modelName)) return;
    const sinClave = await Modelo.find({ $or: [{ clave: { $exists: false } }, { clave: null }] }).select('_id nombre').lean();
    for (const d of sinClave as { _id: unknown; nombre?: string }[]) {
        await Modelo.updateOne({ _id: d._id }, { $set: { clave: claveDe(String(d.nombre ?? '')) } }).catch(() => undefined);
    }
    if (!(await Modelo.estimatedDocumentCount())) {
        await Modelo.bulkWrite(nombres.map((nombre) => ({
            updateOne: { filter: { clave: claveDe(nombre) }, update: { $setOnInsert: { nombre, estatus: 'activo', fechaCreacion: new Date() } }, upsert: true },
        })));
    }
    preparados.add(Modelo.modelName);
}
