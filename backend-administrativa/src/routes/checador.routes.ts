import { Router } from 'express';
import type { Pool } from 'pg';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler } from '../lib/asynchandler';

/*
 * Configuración del checador del personal (solo administradores).
 *
 *   GET /api/checador/horario   horario del local y tolerancias
 *   PUT /api/checador/horario   { dias: [{ dia: 0-6, horaEntrada: 'HH:MM' | null }] }
 *
 * La hora de entrada del local es la referencia de recepción y punto de venta. Los entrenadores
 * se evalúan contra su primera clase del día (Clases y horarios). La tabla la crea Cobro al
 * arrancar con db/checador-personal.sql.
 */

export const TOLERANCIAS_PERSONAL = [
    { rol: 'entrenador', referencia: 'Inicio de su primera clase del día', retardoMinutos: 0, faltaMinutos: 5 },
    { rol: 'recepcion', referencia: 'Hora de entrada del local', retardoMinutos: 15, faltaMinutos: 30 },
    { rol: 'vendedor', referencia: 'Hora de entrada del local', retardoMinutos: 15, faltaMinutos: 30 },
];

const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validarHorario(body: any): { dia: number; horaEntrada: string | null }[] {
    const dias = body?.dias;
    if (!Array.isArray(dias) || dias.length === 0 || dias.length > 7) throw Object.assign(new Error('Envía los días de la semana con su hora de entrada.'), { status: 400 });
    const vistos = new Set<number>();
    return dias.map((d: any) => {
        const dia = Number(d?.dia);
        if (!Number.isInteger(dia) || dia < 0 || dia > 6 || vistos.has(dia)) throw Object.assign(new Error('Día de la semana inválido.'), { status: 400 });
        vistos.add(dia);
        const h = d?.horaEntrada === null || d?.horaEntrada === '' || d?.horaEntrada === undefined ? null : String(d.horaEntrada);
        if (h !== null && !HORA.test(h)) throw Object.assign(new Error('La hora de entrada debe tener el formato HH:MM (24 horas).'), { status: 400 });
        return { dia, horaEntrada: h };
    });
}

export function crearRutasChecador(pool: Pool) {
    const router = Router();
    router.use(requireAuth, requireRole('administrador'));

    const leer = async () => {
        const filas = (await pool.query(`SELECT dia_semana AS dia, to_char(hora_entrada, 'HH24:MI') AS "horaEntrada"
            FROM webcobro.horario_local ORDER BY dia_semana`)).rows as { dia: number; horaEntrada: string | null }[];
        const porDia = new Map(filas.map((f) => [f.dia, f.horaEntrada]));
        return { dias: [0, 1, 2, 3, 4, 5, 6].map((dia) => ({ dia, horaEntrada: porDia.get(dia) ?? null })), tolerancias: TOLERANCIAS_PERSONAL };
    };

    router.get('/horario', asyncHandler(async (_req, res) => { res.json(await leer()); }));

    router.put('/horario', asyncHandler(async (req, res) => {
        const dias = validarHorario(req.body);
        const cx = await pool.connect();
        try {
            await cx.query('BEGIN');
            for (const d of dias) {
                await cx.query(`INSERT INTO webcobro.horario_local (dia_semana, hora_entrada, actualizado_por, actualizado_en)
                    VALUES ($1, $2::time, $3, NOW())
                    ON CONFLICT (dia_semana) DO UPDATE SET hora_entrada = EXCLUDED.hora_entrada,
                        actualizado_por = EXCLUDED.actualizado_por, actualizado_en = NOW()`, [d.dia, d.horaEntrada, req.auth!.id]);
            }
            await cx.query('COMMIT');
        } catch (err) {
            await cx.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            cx.release();
        }
        res.json(await leer());
    }));

    // Errores con status (validación) o tabla aún no creada (falta reiniciar Cobro).
    router.use((err: any, _req: any, res: any, _next: any) => {
        if (err?.status) return res.status(err.status).json({ error: err.message });
        if (err?.code === '42P01') return res.status(503).json({ error: 'Falta crear el horario del local: reinicia el backend para aplicar db/checador-personal.sql.' });
        console.error('[checador]', err);
        return res.status(500).json({ error: 'No se pudo guardar el horario del local.' });
    });
    return router;
}
