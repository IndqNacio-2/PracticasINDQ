import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { pool } from '../lib/post';

// Cuenta de cliente de la app móvil para la revisión de Google Play y App Store.
// Repetible: si ya existe, solo genera una contraseña nueva (y cierra sus sesiones abiertas).
// Uso: npm run db:crear-cliente-revision [-- correo@dominio.com]
const NOMBRE = 'Revision Tiendas';

async function main() {
    const correo = (process.argv[2] ?? 'revision.app@nuucleo.com').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(correo)) throw new Error('Correo inválido.');
    const password = `Rev-${randomBytes(9).toString('base64url')}`;
    const hash = await bcrypt.hash(password, 10);
    const db = await pool.connect();
    try {
        await db.query('BEGIN');
        const existente = (await db.query('SELECT id, nombre FROM webcobro.clientes WHERE LOWER(BTRIM(correo)) = $1 FOR UPDATE', [correo])).rows[0];
        if (existente && existente.nombre !== NOMBRE) throw new Error('Ese correo ya pertenece a un cliente real. No se modifica.');
        const id = existente?.id ?? (await db.query(`INSERT INTO webcobro.clientes (nombre, correo, telefono, membresia, enfermedades, lesiones, fecha_nacimiento, origen_registro)
            VALUES ($1, $2, '', 'Sin membresía', '{}'::text[], '{}'::text[], '1990-01-01', 'app') RETURNING id`, [NOMBRE, correo])).rows[0].id;
        await db.query('UPDATE webcobro.clientes SET activo = TRUE WHERE id = $1', [id]);
        await db.query(`INSERT INTO webcobro.clientes_acceso_movil (cliente_id, password_hash) VALUES ($1, $2)
            ON CONFLICT (cliente_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, token_version = clientes_acceso_movil.token_version + 1`, [id, hash]);
        await db.query('COMMIT');
        console.log(JSON.stringify({ id, correo, password, nuevo: !existente }));
    } catch (e) {
        await db.query('ROLLBACK');
        throw e;
    } finally {
        db.release();
        await pool.end();
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
