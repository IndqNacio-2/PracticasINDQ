const jwt = require('jsonwebtoken');

// La pantalla del checador solo la opera un usuario de tipo 'checador' (rol del token).
// Es una cuenta dedicada del reloj: ningún otro rol puede registrar entradas o salidas.
function accesoChecador(req, res, next) {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ') || !process.env.JWT_SECRET) throw new Error('Sesión requerida');
    const payload = jwt.verify(header.slice(7), process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || !payload.sub) throw new Error('Sesión inválida');
    if (payload.rol !== 'checador') {
      return res.status(403).json({ error: 'Solo la cuenta de tipo checador puede operar el checador.' });
    }
    req.operadorChecador = { id: String(payload.sub) };
    return next();
  } catch {
    return res.status(401).json({ error: 'Inicia sesión para operar el checador.' });
  }
}

module.exports = { accesoChecador };
