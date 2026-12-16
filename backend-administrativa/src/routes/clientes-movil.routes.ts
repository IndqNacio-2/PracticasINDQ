import { Router, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { correoConfigurado, enviarCorreo } from '../lib/mailer';
import { normalizarCliente, perfilCompartido, validarPassword } from '../lib/cliente-compartido';
import { asyncHandler } from '../lib/asynchandler';
import { crearConsultasMovil } from './consulta-movil.routes';
import { crearReservasMovil, crearSaludMovil } from './reservas-movil.routes';

const AUDIENCIA = 'clientes-postgres';
const hash = (texto: string) => createHash('sha256').update(texto).digest('hex');
const columnas = "c.id, c.nombre, c.correo, c.telefono, c.activo, c.enfermedades, c.lesiones, to_jsonb(c)->>'codigo_usuario' AS codigo_usuario, "
    + "to_jsonb(c)->'bloqueo_app' AS bloqueo_app, COALESCE(to_jsonb(c)->>'origen_registro', 'web') AS origen_registro";
const fallo = (status: number, message: string) => Object.assign(new Error(message), { status });
const escaparHtml = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function crearRutasClientesMovil(pool: Pool, secreto: () => string | undefined = () => process.env.CLIENTES_JWT_SECRET) {
    const router = Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    const clave = () => {
        const valor = secreto();
        if (!valor || valor.length < 32 || valor === process.env.JWT_SECRET) throw fallo(503, 'Configura CLIENTES_JWT_SECRET independiente, de al menos 32 caracteres.');
        return valor;
    };
    const firmar = (id: number, version: number) => jwt.sign({ tv: version, rol: 'cliente' }, clave(), { subject: String(id), audience: AUDIENCIA, issuer: 'clientes-compartidos', expiresIn: '8h', algorithm: 'HS256' });
    const transaccion = async <T>(fn: (db: PoolClient) => Promise<T>) => {
        const db = await pool.connect();
        try { await db.query('BEGIN'); const resultado = await fn(db); await db.query('COMMIT'); return resultado; }
        catch (error) { await db.query('ROLLBACK'); throw error; }
        finally { db.release(); }
    };

    // Limitador acotado, sin temporizadores. No confiar en X-Forwarded-For enviado por el cliente.
    const intentos = new Map<string, { total: number; hasta: number }>();
    const limitar: RequestHandler = (req, res, next) => {
        const ahora = Date.now();
        for (const [ip, v] of intentos) if (v.hasta <= ahora) intentos.delete(ip);
        const ip = req.ip ?? 'desconocida';
        const v = intentos.get(ip) ?? { total: 0, hasta: ahora + 15 * 60_000 };
        if (v.total >= 10 || (!intentos.has(ip) && intentos.size >= 10_000)) return res.status(429).json({ error: 'Demasiados intentos. Intenta más tarde.' });
        v.total++; intentos.set(ip, v); next();
    };

    router.post('/auth/registro', limitar, asyncHandler(async (req, res) => {
        clave(); // Fallar antes de escribir si no se configuró el acceso móvil.
        let datos: Record<string, unknown>, password: string;
        try { datos = normalizarCliente(req.body); password = validarPassword(req.body.password, req.body.confirmarPassword); }
        catch (e) { throw fallo(400, (e as Error).message); }
        const passwordHash = await bcrypt.hash(password, 10);
        const cliente = await transaccion(async db => {
            const existente = await db.query('SELECT id FROM webcobro.clientes WHERE LOWER(BTRIM(correo)) = $1', [datos.correo]);
            if (existente.rows.length) throw fallo(409, 'Ya existe un cliente con ese correo. Solicita activar su cuenta, no vuelvas a registrarlo.');
            // Autorregistro completo desde la app (con contraseña). Mismo cliente que ve la web; solo cambia el origen.
            const r = await db.query(`INSERT INTO webcobro.clientes (nombre, correo, telefono, membresia, enfermedades, lesiones, fecha_nacimiento, origen_registro)
                VALUES ($1, $2, $3, 'Sin membresía', $4::text[], $5::text[], $6::date, 'app') RETURNING *`,
            [datos.nombre, datos.correo, datos.telefono ?? '', datos.enfermedades ?? [], datos.lesiones ?? [], datos.fecha_nacimiento ?? null]);
            await db.query('INSERT INTO webcobro.clientes_acceso_movil (cliente_id, password_hash) VALUES ($1, $2)', [r.rows[0].id, passwordHash]);
            return r.rows[0];
        });
        res.status(201).json({ token: firmar(cliente.id, 0), cliente: perfilCompartido(cliente) });
    }));

    router.post('/auth/login', limitar, asyncHandler(async (req, res) => {
        clave();
        const { correo, password } = req.body ?? {};
        if (typeof correo !== 'string' || typeof password !== 'string' || !password || Buffer.byteLength(password) > 72) throw fallo(400, 'Correo y contraseña válidos son obligatorios.');
        const r = await pool.query(`SELECT ${columnas}, a.password_hash, a.token_version FROM webcobro.clientes c
            LEFT JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id WHERE LOWER(BTRIM(c.correo)) = $1`, [correo.trim().toLowerCase()]);
        const c = r.rows[0];
        // También ejecutar bcrypt si no existe el correo o aún no tiene contraseña.
        const valido = await bcrypt.compare(password, c?.password_hash ?? '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy');
        if (!c || !c.password_hash || !valido || !c.activo) throw fallo(401, 'Credenciales incorrectas, cuenta inactiva o pendiente de activación.');
        res.json({ token: firmar(c.id, c.token_version), cliente: perfilCompartido(c) });
    }));

    /*
     * Activar cuenta: para clientes que se registraron en recepción (la web solo pide su correo).
     *   1. POST /auth/activar-cuenta/solicitar  { correo }          → envía un código de 6 dígitos al correo
     *   2. POST /auth/activar-cuenta/verificar  { correo, codigo }  → devuelve tokenActivacion (15 min)
     *   3. POST /auth/activar-cuenta            { correo, tokenActivacion, password, confirmarPassword }
     *      → guarda la contraseña. NO inicia sesión: la app regresa al login para entrar con ella.
     */
    const MINUTOS_CODIGO = 15;
    const MAX_INTENTOS = 5;
    const correoDe = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

    router.post('/auth/activar-cuenta/solicitar', limitar, asyncHandler(async (req, res) => {
        clave();
        const correo = correoDe(req.body?.correo);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(correo) || correo.length > 254) throw fallo(400, 'Escribe un correo válido.');
        if (!correoConfigurado()) throw fallo(503, 'El envío de correos no está configurado. Acude a recepción.');
        const codigo = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const destino = await transaccion(async db => {
            const r = await db.query(`SELECT c.id, c.nombre, c.correo, a.password_hash, a.activacion_solicitada FROM webcobro.clientes c
                LEFT JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id
                WHERE LOWER(BTRIM(c.correo)) = $1 AND c.activo = TRUE FOR UPDATE OF c`, [correo]);
            const c = r.rows[0];
            // Ya activada, inexistente o pedida hace menos de un minuto: no se envía nada (misma respuesta).
            if (!c || c.password_hash) return null;
            if (c.activacion_solicitada && Date.now() - new Date(c.activacion_solicitada).getTime() < 60_000) return null;
            await db.query(`INSERT INTO webcobro.clientes_acceso_movil (cliente_id, activacion_hash, activacion_expira, activacion_intentos, activacion_solicitada)
                VALUES ($1, $2, NOW() + make_interval(mins => $3), 0, NOW()) ON CONFLICT (cliente_id) DO UPDATE SET
                activacion_hash = EXCLUDED.activacion_hash, activacion_expira = EXCLUDED.activacion_expira, activacion_intentos = 0,
                activacion_solicitada = NOW(), verificacion_hash = NULL, verificacion_expira = NULL`, [c.id, hash(codigo), MINUTOS_CODIGO]);
            return c;
        });
        if (destino) {
            try {
                await enviarCorreo({
                    to: destino.correo,
                    subject: `Tu código para activar tu cuenta · Nuucleo`,
                    text: `Hola ${destino.nombre}, tu código para activar tu cuenta en la app es ${codigo}. Vence en ${MINUTOS_CODIGO} minutos. Si no lo pediste, ignora este mensaje.`,
                    html: `<p>Hola ${escaparHtml(String(destino.nombre))},</p><p>Tu código para activar tu cuenta en la app es:</p>`
                        + `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${codigo}</p><p>Vence en ${MINUTOS_CODIGO} minutos. Si no lo pediste, ignora este mensaje.</p>`,
                });
            } catch (e) { console.error('Activación de cuenta: no se pudo enviar el correo:', (e as Error).message); }
        }
        res.json({ message: `Si el correo corresponde a una cuenta por activar, te enviamos un código de 6 dígitos. Vence en ${MINUTOS_CODIGO} minutos. Si ya activaste tu cuenta, inicia sesión.` });
    }));

    router.post('/auth/activar-cuenta/verificar', limitar, asyncHandler(async (req, res) => {
        clave();
        const correo = correoDe(req.body?.correo);
        const codigo = typeof req.body?.codigo === 'string' ? req.body.codigo.trim() : '';
        if (!correo || !codigo || codigo.length > 100) throw fallo(400, 'Correo y código son obligatorios.');
        const tokenActivacion = randomBytes(32).toString('hex');
        // El intento fallido se guarda (COMMIT) antes de responder el error.
        const resultado = await transaccion(async db => {
            const r = await db.query(`SELECT a.cliente_id, a.activacion_hash, a.activacion_intentos FROM webcobro.clientes c
                JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id
                WHERE LOWER(BTRIM(c.correo)) = $1 AND c.activo = TRUE AND a.password_hash IS NULL
                  AND a.activacion_hash IS NOT NULL AND a.activacion_expira > NOW() FOR UPDATE OF a`, [correo]);
            const a = r.rows[0];
            if (!a) return 'vencido';
            if (a.activacion_hash !== hash(codigo)) {
                const intentos = a.activacion_intentos + 1;
                await db.query(`UPDATE webcobro.clientes_acceso_movil SET activacion_intentos = $2,
                    activacion_hash = CASE WHEN $2 >= $3 THEN NULL ELSE activacion_hash END WHERE cliente_id = $1`, [a.cliente_id, intentos, MAX_INTENTOS]);
                return intentos >= MAX_INTENTOS ? 'agotado' : 'incorrecto';
            }
            await db.query(`UPDATE webcobro.clientes_acceso_movil SET activacion_hash = NULL, activacion_expira = NULL, activacion_intentos = 0,
                verificacion_hash = $2, verificacion_expira = NOW() + make_interval(mins => $3) WHERE cliente_id = $1`, [a.cliente_id, hash(tokenActivacion), MINUTOS_CODIGO]);
            return 'ok';
        });
        if (resultado === 'vencido') throw fallo(401, 'El código venció o ya se usó. Pide uno nuevo.');
        if (resultado === 'agotado') throw fallo(401, 'Demasiados intentos con un código incorrecto. Pide uno nuevo.');
        if (resultado === 'incorrecto') throw fallo(401, 'El código no es correcto.');
        res.json({ tokenActivacion, expiraEnSegundos: MINUTOS_CODIGO * 60 });
    }));

    router.post('/auth/activar-cuenta', limitar, asyncHandler(async (req, res) => {
        clave();
        const b = req.body ?? {};
        let password: string;
        try { password = validarPassword(b.password, b.confirmarPassword); }
        catch (e) { throw fallo(400, (e as Error).message); }
        const correo = correoDe(b.correo);
        if (!correo || typeof b.tokenActivacion !== 'string' || !/^[a-f0-9]{64}$/.test(b.tokenActivacion)) throw fallo(400, 'Primero verifica el código que te enviamos por correo.');
        const passwordHash = await bcrypt.hash(password, 10);
        await transaccion(async db => {
            const r = await db.query(`SELECT c.id FROM webcobro.clientes c JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id
                WHERE LOWER(BTRIM(c.correo)) = $1 AND c.activo = TRUE AND a.password_hash IS NULL
                  AND a.verificacion_hash = $2 AND a.verificacion_expira > NOW() FOR UPDATE OF c, a`, [correo, hash(b.tokenActivacion)]);
            if (!r.rows[0]) throw fallo(401, 'La verificación venció o ya se usó. Vuelve a pedir el código.');
            await db.query(`UPDATE webcobro.clientes_acceso_movil SET password_hash = $2, verificacion_hash = NULL, verificacion_expira = NULL,
                activacion_hash = NULL, activacion_expira = NULL, token_version = token_version + 1 WHERE cliente_id = $1`, [r.rows[0].id, passwordHash]);
        });
        // Sin token: la app regresa al login para que el cliente entre con su nueva contraseña.
        res.json({ ok: true, requiereLogin: true, message: 'Cuenta activada. Inicia sesión con tu correo y tu nueva contraseña.' });
    }));

    /*
     * Olvidé mi contraseña (cuenta ya activada):
     *   1. POST /auth/recuperar   { correo }  → envía un código de 6 dígitos (vence en 15 min)
     *   2. POST /auth/restablecer { correo, codigo, password, confirmarPassword } → guarda la nueva contraseña,
     *      cierra las sesiones abiertas y NO inicia sesión (la app regresa al login).
     * Usa las mismas columnas del código de activación: aquella exige cuenta sin contraseña y esta, con contraseña.
     */
    const MENSAJE_RECUPERAR = `Si el correo está registrado, te enviamos un código para restablecer tu contraseña. Vence en ${MINUTOS_CODIGO} minutos.`;
    router.post('/auth/recuperar', limitar, asyncHandler(async (req, res) => {
        clave();
        const correo = correoDe(req.body?.correo);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(correo) || correo.length > 254) throw fallo(400, 'Escribe un correo válido.');
        if (!correoConfigurado()) throw fallo(503, 'El envío de correos no está configurado. Acude a recepción.');
        const codigo = String(randomInt(0, 1_000_000)).padStart(6, '0');
        const destino = await transaccion(async db => {
            const r = await db.query(`SELECT c.id, c.nombre, c.correo, a.activacion_solicitada FROM webcobro.clientes c
                JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id
                WHERE LOWER(BTRIM(c.correo)) = $1 AND c.activo = TRUE AND a.password_hash IS NOT NULL FOR UPDATE OF a`, [correo]);
            const c = r.rows[0];
            // Sin cuenta activada o pedido hace menos de un minuto: no se envía nada (misma respuesta).
            if (!c) return null;
            if (c.activacion_solicitada && Date.now() - new Date(c.activacion_solicitada).getTime() < 60_000) return null;
            await db.query(`UPDATE webcobro.clientes_acceso_movil SET activacion_hash = $2, activacion_expira = NOW() + make_interval(mins => $3),
                activacion_intentos = 0, activacion_solicitada = NOW() WHERE cliente_id = $1`, [c.id, hash(codigo), MINUTOS_CODIGO]);
            return c;
        });
        if (destino) {
            try {
                await enviarCorreo({
                    to: destino.correo,
                    subject: 'Tu código para restablecer la contraseña · Nuucleo',
                    text: `Hola ${destino.nombre}, tu código para restablecer tu contraseña es ${codigo}. Vence en ${MINUTOS_CODIGO} minutos. Si no lo pediste, ignora este mensaje.`,
                    html: `<p>Hola ${escaparHtml(String(destino.nombre))},</p><p>Tu código para restablecer tu contraseña es:</p>`
                        + `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${codigo}</p><p>Vence en ${MINUTOS_CODIGO} minutos. Si no lo pediste, ignora este mensaje.</p>`,
                });
            } catch (e) { console.error('Recuperar contraseña: no se pudo enviar el correo:', (e as Error).message); }
        }
        res.json({ mensaje: MENSAJE_RECUPERAR, message: MENSAJE_RECUPERAR });
    }));

    router.post('/auth/restablecer', limitar, asyncHandler(async (req, res) => {
        clave();
        const b = req.body ?? {};
        const correo = correoDe(b.correo);
        const codigo = typeof b.codigo === 'string' ? b.codigo.trim() : '';
        if (!correo || !/^\d{6}$/.test(codigo)) throw fallo(400, 'Correo y código de 6 dígitos son obligatorios.');
        let password: string;
        try { password = validarPassword(b.password, b.confirmarPassword); }
        catch (e) { throw fallo(400, (e as Error).message); }
        const passwordHash = await bcrypt.hash(password, 10);
        // El intento fallido se guarda (COMMIT) antes de responder el error.
        const resultado = await transaccion(async db => {
            const r = await db.query(`SELECT a.cliente_id, a.activacion_hash, a.activacion_intentos FROM webcobro.clientes c
                JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id
                WHERE LOWER(BTRIM(c.correo)) = $1 AND c.activo = TRUE AND a.password_hash IS NOT NULL
                  AND a.activacion_hash IS NOT NULL AND a.activacion_expira > NOW() FOR UPDATE OF a`, [correo]);
            const a = r.rows[0];
            if (!a) return 'vencido';
            if (a.activacion_hash !== hash(codigo)) {
                const intentos = a.activacion_intentos + 1;
                await db.query(`UPDATE webcobro.clientes_acceso_movil SET activacion_intentos = $2,
                    activacion_hash = CASE WHEN $2 >= $3 THEN NULL ELSE activacion_hash END WHERE cliente_id = $1`, [a.cliente_id, intentos, MAX_INTENTOS]);
                return intentos >= MAX_INTENTOS ? 'agotado' : 'incorrecto';
            }
            await db.query(`UPDATE webcobro.clientes_acceso_movil SET password_hash = $2, activacion_hash = NULL, activacion_expira = NULL,
                activacion_intentos = 0, token_version = token_version + 1 WHERE cliente_id = $1`, [a.cliente_id, passwordHash]);
            return 'ok';
        });
        if (resultado === 'vencido') throw fallo(400, 'El código es incorrecto o ya venció. Solicita uno nuevo.');
        if (resultado === 'agotado') throw fallo(429, 'Demasiados intentos con un código incorrecto. Solicita uno nuevo.');
        if (resultado === 'incorrecto') throw fallo(400, 'El código es incorrecto o ya venció. Solicita uno nuevo.');
        const mensaje = 'Contraseña actualizada. Inicia sesión con tu nueva contraseña.';
        res.json({ ok: true, requiereLogin: true, mensaje, message: mensaje });
    }));

    // Catálogos de salud para el formulario de registro (públicos, solo lectura).
    router.use(crearSaludMovil());

    router.use(['/me', '/clases', '/horarios', '/membresias', '/reservaciones', '/notificaciones', '/invitaciones'], asyncHandler(async (req, res, next) => {
        let payload: jwt.JwtPayload;
        const secret = clave();
        try {
            const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
            payload = jwt.verify(token, secret, { algorithms: ['HS256'], audience: AUDIENCIA, issuer: 'clientes-compartidos' }) as jwt.JwtPayload;
            if (!/^\d+$/.test(payload.sub ?? '') || payload.rol !== 'cliente') throw new Error();
        } catch { throw fallo(401, 'Sesión inválida o expirada.'); }
        const r = await pool.query(`SELECT ${columnas}, a.token_version FROM webcobro.clientes c JOIN webcobro.clientes_acceso_movil a ON a.cliente_id = c.id WHERE c.id = $1 AND a.password_hash IS NOT NULL`, [payload.sub]);
        const c = r.rows[0];
        if (!c?.activo || c.token_version !== payload.tv) throw fallo(401, 'Sesión inválida o cliente inactivo.');
        res.locals.cliente = c; next();
    }));
    router.use(crearReservasMovil(pool));
    router.use(crearConsultasMovil(pool));
    router.get('/me', (_req, res) => res.json(perfilCompartido(res.locals.cliente)));
    router.patch('/me', asyncHandler(async (req, res) => {
        if (req.body?.password !== undefined || req.body?.confirmarPassword !== undefined) throw fallo(400, 'Usa la ruta de cambio de contraseña.');
        let datos: Record<string, unknown>;
        try { datos = normalizarCliente(req.body, true); }
        catch (e) { throw fallo(400, (e as Error).message); }
        const campos = Object.keys(datos);
        if (!campos.length) throw fallo(400, 'No hay cambios para guardar.');
        const r = await pool.query(`UPDATE webcobro.clientes SET ${campos.map((c, i) => `${c} = $${i + 1}`).join(', ')}
            WHERE id = $${campos.length + 1} AND activo = TRUE RETURNING *`, [...Object.values(datos), res.locals.cliente.id]);
        if (!r.rows[0]) throw fallo(409, 'El cliente ya no está activo.');
        res.json(perfilCompartido(r.rows[0]));
    }));
    router.patch('/me/password', limitar, asyncHandler(async (req, res) => {
        const b = req.body ?? {};
        let password: string;
        try { password = validarPassword(b.password, b.confirmarPassword); }
        catch (e) { throw fallo(400, (e as Error).message); }
        if (typeof b.passwordActual !== 'string' || Buffer.byteLength(b.passwordActual) > 72) throw fallo(400, 'Contraseña actual inválida.');
        await transaccion(async db => {
            const r = await db.query('SELECT password_hash FROM webcobro.clientes_acceso_movil WHERE cliente_id = $1 FOR UPDATE', [res.locals.cliente.id]);
            if (!r.rows[0]?.password_hash || !await bcrypt.compare(b.passwordActual, r.rows[0].password_hash)) throw fallo(401, 'La contraseña actual es incorrecta.');
            await db.query('UPDATE webcobro.clientes_acceso_movil SET password_hash = $2, token_version = token_version + 1 WHERE cliente_id = $1', [res.locals.cliente.id, await bcrypt.hash(password, 10)]);
        });
        res.json({ ok: true, requiereLogin: true });
    }));

    router.use(((err: any, _req: any, res: any, _next: any) => {
        if (err.code === '23505') return res.status(409).json({ error: 'Ese correo ya está en uso por otro cliente.' });
        if (err.code === '42P01') return res.status(503).json({ error: 'Falta aplicar la migración de acceso móvil.' });
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('Error de clientes compartidos:', err.code ?? err.name);
        res.status(500).json({ error: 'No se pudo completar la operación.' });
    }) as import('express').ErrorRequestHandler);
    return router;
}