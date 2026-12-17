import 'dotenv/config';
// Zona horaria del gimnasio (La Paz, BCS) para las fechas y horas de Node.
process.env.REPORTES_TZ ||= 'America/Mazatlan';
process.env.TZ = process.env.REPORTES_TZ;
import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth';
import clienteRoutes from './routes/clientes.routes';
import reservacionRoutes from './routes/reservaciones.routes';
import horarioRoutes from './routes/horarios.routes';
import claseRoutes from './routes/clases.routes';
import plantillaHorarioRoutes from './routes/plantillas-horarios.routes';
import productoRoutes from './routes/productos.routes';
import movimientoRoutes from './routes/movimientos.routes';
import usuarioRoutes from './routes/usuarios.routes';
import ventaRoutes from './routes/ventas.routes';
import membresiaRoutes from './routes/membresia.routes';
import reportesRoutes from './routes/reportes.routes';
import saludRoutes, { enfermedadesRoutes, lesionesRoutes } from './routes/salud.routes';
import dashboardRoutes from './routes/dashboard.routes';
import { crearRutasAvisos } from './routes/avisos.routes';
import { requireAuth, requireRole } from './middleware/auth';
import { accesoProgramacion } from './middleware/programacion';
import { connectDB } from './lib/mongo';
import { pool } from './lib/post';
import { crearRutasClientesMovil } from './routes/clientes-movil.routes';
import { crearRutasCortes, crearRutasMovimientosCaja } from './routes/caja.routes';
import { crearRutasChecador } from './routes/checador.routes';
import { iniciarMantenimientoHorizonte } from './services/mantener-horizonte-sesiones';

if (!process.env.JWT_SECRET) {
  throw new Error('Falta JWT_SECRET en el archivo .env');
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors({ origin: process.env.CORS_ORIGIN || 'http://localhost:5173' }));
// Límite ampliado exclusivamente para usuarios con foto reducida.
app.use('/api/usuarios', express.json({ limit: '25mb' }));
app.use(express.json());

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/auth', authRoutes);
app.use('/api/movil', crearRutasClientesMovil(pool));
// Catálogos compartidos no conceden permisos administrativos de escritura.
app.use(['/api/clases', '/api/horarios', '/api/plantillas-horarios'], accesoProgramacion);
app.use('/api/reservaciones', requireAuth, requireRole('administrador', 'recepcion'));
app.use('/api/ventas', requireAuth, requireRole('administrador'));
app.use('/api/clientes', requireAuth, requireRole('administrador', 'recepcion', 'vendedor'));
// El vendedor consulta y registra clientes, pero no los modifica ni da de baja.
app.use('/api/clientes', (req, res, next) => (req.auth?.rol === 'vendedor' && ['PATCH', 'PUT', 'DELETE'].includes(req.method)
    ? res.status(403).json({ error: 'El punto de venta solo puede consultar y registrar clientes. Pide a recepción o a un administrador que haga el cambio.' }) : next()));
app.use('/api/clientes', clienteRoutes);
app.use('/api/reservaciones', reservacionRoutes);
app.use('/api/horarios', horarioRoutes);
app.use('/api/clases', claseRoutes);
app.use('/api/plantillas-horarios', plantillaHorarioRoutes);
app.use('/api/productos', productoRoutes);
app.use('/api/movimientos', movimientoRoutes);
app.use('/api/usuarios', usuarioRoutes);
app.use('/api/ventas', ventaRoutes);
app.use('/api/membresias', membresiaRoutes);
app.use('/api/reportes', requireAuth, requireRole('administrador'), reportesRoutes);
// Catálogos de salud (solo lectura) e ingresos del panel administrativo.
app.use('/api/salud', saludRoutes);
app.use('/api/enfermedades', enfermedadesRoutes);
app.use('/api/lesiones', lesionesRoutes);
app.use('/api/dashboard', dashboardRoutes);
// Avisos para la app móvil: solo el administrador los envía.
app.use('/api/avisos', requireAuth, requireRole('administrador'), crearRutasAvisos(pool));
// Caja de recepción y de punto de venta: corte a ciegas, gastos y otros ingresos.
app.use('/api/cortes', crearRutasCortes(pool));
app.use('/api/caja', crearRutasMovimientosCaja(pool));
// Horario del local y tolerancias del checador del personal (administrador).
app.use('/api/checador', crearRutasChecador(pool));

// Exporta la app para que el gateway unificado pueda montarla bajo su prefijo
// (/admin) en un solo puerto. Con GATEWAY_MODE no abre su propio puerto y un
// fallo de MongoDB solo afecta a esta sección: no apaga el proceso completo.
export default app;

connectDB()
  .then(() => {
    // iniciarMantenimientoHorizonte();
    if (process.env.GATEWAY_MODE) {
      console.log('API administrativa conectada a MongoDB (gateway unificado)');
      return;
    }
    app.listen(PORT, () => {
      console.log(`API escuchando en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    if (process.env.GATEWAY_MODE) {
      console.error('MongoDB no disponible; la sección administrativa fallará:', err);
      return;
    }
    console.error('No se pudo conectar a MongoDB:', err);
    process.exit(1);
  });