import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Usuario } from '../models/Usuarios/usuarios';
import { requireAuth } from '../middleware/auth';
import { createHash, randomBytes } from 'node:crypto';
import { correoConfigurado, enviarCorreo } from '../lib/mailer';

const router = Router();

// POST /api/auth/login  { correo, password }
// Autentica contra la colección real de usuarios (MongoDB). La contraseña se
// compara con bcrypt y, si es válida, se firma un token JWT con el rol.
router.post('/login', async (req, res) => {
  const { correo, password } = req.body ?? {};

  if (typeof correo !== 'string' || typeof password !== 'string' || !correo || !password) {
    return res.status(400).json({ message: 'Correo y contraseña son obligatorios.' });
  }

  // El campo password está en select:false, hay que pedirlo explícitamente.
  // Se castea a any para leer el hash: la inferencia de tipos de Mongoose no
  // siempre resuelve bien los campos con select:false.
  const usuario: any = await Usuario.findOne({ correo: correo.trim().toLowerCase() }).select('+password');

  const valido =
    usuario !== null &&
    usuario.estatus === 'activo' &&
    bcrypt.compareSync(password, usuario.password);

  if (!usuario || !valido) {
    return res.status(401).json({ message: 'Credenciales incorrectas o usuario inactivo.' });
  }

  const token = jwt.sign({ rol: usuario.rol }, process.env.JWT_SECRET!, {
    subject: String(usuario._id),
    // El checador es una pantalla fija: su sesión dura un día. Para el resto, la duración
    // es configurable en .env (JWT_EXPIRES_IN, p. ej. "1d"); si no viene, 8 horas.
    expiresIn: (usuario.rol === 'checador' ? '1d' : process.env.JWT_EXPIRES_IN || '8h') as jwt.SignOptions['expiresIn'],
  });

  // usuario.toJSON() ya quita password (select:false + transform).
  return res.json({ token, user: usuario.toJSON() });
});

// GET /api/auth/me  (requiere Authorization: Bearer <token>)
router.get('/me', requireAuth, async (req, res) => {
  // Cast a any: la inferencia de Mongoose para este schema no es fiable.
  const usuario: any = await Usuario.findById(req.auth!.id);
  if (!usuario || usuario.estatus !== 'activo') {
    return res.status(401).json({ message: 'Usuario no disponible.' });
  }
  return res.json({ user: usuario.toJSON() });
});

// Solo permite cambiar la contraseña de la identidad autenticada.
router.post('/cambiar-password', requireAuth, async (req, res) => {
  const { passwordActual, passwordNueva } = req.body ?? {};
  if (typeof passwordActual !== 'string' || typeof passwordNueva !== 'string' || !passwordActual) {
    return res.status(400).json({ message: 'La contraseña actual y la nueva son obligatorias.' });
  }
  // bcrypt solo utiliza hasta 72 bytes; no aceptar contraseñas truncadas.
  if (passwordNueva.length < 8 || Buffer.byteLength(passwordNueva, 'utf8') > 72) {
    return res.status(400).json({ message: 'La nueva contraseña debe tener al menos 8 caracteres y no superar 72 bytes.' });
  }
  if (passwordNueva === passwordActual) {
    return res.status(400).json({ message: 'La nueva contraseña debe ser distinta a la actual.' });
  }

  const usuario: any = await Usuario.findById(req.auth!.id).select('+password');
  if (!usuario || usuario.estatus !== 'activo' || !await bcrypt.compare(passwordActual, usuario.password)) {
    return res.status(401).json({ message: 'La contraseña actual no es correcta o el usuario no está disponible.' });
  }
  const password = await bcrypt.hash(passwordNueva, 10);
  // Evita sobreescribir otro cambio de contraseña realizado simultáneamente.
  const resultado = await Usuario.updateOne(
    { _id: usuario._id, password: usuario.password, estatus: 'activo' },
    { $set: { password } },
    { runValidators: true },
  );
  if (resultado.modifiedCount !== 1) {
    return res.status(409).json({ message: 'La cuenta cambió durante la operación. Vuelve a iniciar sesión.' });
  }
  return res.json({ message: 'Contraseña actualizada. Inicia sesión con tu nueva contraseña.' });
});

// ---------- Recuperación de contraseña (personal) ----------
// POST /api/auth/recuperar  { correo }  → envía un enlace válido 30 minutos. Siempre responde lo mismo
// (no revela qué correos existen). Un nuevo enlace solo cada 2 minutos por cuenta.
const MINUTOS_ENLACE = 30;
const ESPERA_REENVIO_MS = 2 * 60_000;
const MENSAJE_RECUPERAR = `Si el correo está registrado, te enviamos un enlace para crear una nueva contraseña. Es válido por ${MINUTOS_ENLACE} minutos.`;
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const escaparHtml = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

router.post('/recuperar', async (req, res) => {
  const correo = typeof req.body?.correo === 'string' ? req.body.correo.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(correo)) return res.status(400).json({ message: 'Escribe un correo válido.' });
  if (!correoConfigurado()) {
    console.error('Recuperación de contraseña: falta configurar NODEMAILER_EMAIL y NODEMAILER_PASSWORD.');
    return res.status(503).json({ message: 'El envío de correos no está configurado. Pide al administrador del club que restablezca tu contraseña.' });
  }

  const usuario: any = await Usuario.findOne({ correo, estatus: 'activo' }).select('+recuperacion');
  if (usuario) {
    const previo = usuario.recuperacion?.solicitado ? new Date(usuario.recuperacion.solicitado).getTime() : 0;
    if (Date.now() - previo >= ESPERA_REENVIO_MS) {
      const token = randomBytes(32).toString('hex');
      usuario.recuperacion = { tokenHash: hashToken(token), expira: new Date(Date.now() + MINUTOS_ENLACE * 60_000), solicitado: new Date() };
      await usuario.save();
      const base = (process.env.APP_URL || 'http://localhost:8443').replace(/\/$/, '');
      const enlace = `${base}/login?restablecer=${token}`;
      const nombre = escaparHtml(String(usuario.nombre ?? ''));
      try {
        await enviarCorreo({
          to: usuario.correo,
          subject: 'Crea una nueva contraseña · Nuucleo',
          text: `Hola ${usuario.nombre}, entra a este enlace para crear una nueva contraseña: ${enlace} (vence en ${MINUTOS_ENLACE} minutos). Si no lo pediste, ignora este mensaje.`,
          html: `<p>Hola ${nombre},</p><p>Da clic para crear una nueva contraseña:</p><p><a href="${enlace}">${enlace}</a></p>`
            + `<p>El enlace vence en ${MINUTOS_ENLACE} minutos. Si no lo pediste, ignora este mensaje.</p>`,
        });
      } catch (err) {
        console.error('Recuperación de contraseña: no se pudo enviar el correo:', (err as Error).message);
      }
    }
  }
  return res.json({ message: MENSAJE_RECUPERAR });
});

// POST /api/auth/restablecer  { token, password }
router.post('/restablecer', async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const password = req.body?.password;
  if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ message: 'El enlace no es válido.' });
  if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ message: 'La contraseña debe tener al menos 8 caracteres y no superar 72 bytes.' });
  }
  const usuario: any = await Usuario.findOne({ 'recuperacion.tokenHash': hashToken(token), estatus: 'activo' }).select('+recuperacion');
  if (!usuario || !usuario.recuperacion?.expira || new Date(usuario.recuperacion.expira).getTime() < Date.now()) {
    return res.status(400).json({ message: 'El enlace ya venció o ya se usó. Pide uno nuevo.' });
  }
  // Un solo uso: el filtro por tokenHash evita que dos solicitudes simultáneas usen el mismo enlace.
  const resultado = await Usuario.updateOne(
    { _id: usuario._id, 'recuperacion.tokenHash': hashToken(token) },
    { $set: { password: await bcrypt.hash(password, 10), recuperacion: null } },
  );
  if (resultado.modifiedCount !== 1) return res.status(400).json({ message: 'El enlace ya venció o ya se usó. Pide uno nuevo.' });
  return res.json({ message: 'Contraseña actualizada. Ya puedes iniciar sesión.' });
});

export default router;