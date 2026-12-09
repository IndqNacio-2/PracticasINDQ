/**
 * Gateway unificado de la aplicación.
 *
 * Levanta las tres API del proyecto en UN solo proceso y UN solo puerto (3000):
 *
 *   http://localhost:3000/pos/api/...    -> Punto de Venta   (backend/)
 *   http://localhost:3000/admin/api/...  -> Administrativa   (backend-administrativa/)
 *   http://localhost:3000/cobro/api/...  -> Cobro            (backend-cobro/)
 *   http://localhost:3000/movil/api/...  -> App de clientes  (rutas móviles de backend-administrativa)
 *
 * Cada servidor conserva su código y sus rutas internas (/api/...); solo se
 * monta bajo un prefijo para que no se pisen (los tres usan /api/clientes y
 * /api/health). Con GATEWAY_MODE definido, los servidores NO abren su propio
 * puerto: quien escucha es este gateway.
 *
 * Arranque: desde la carpeta backend -> npm run dev:unified
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import express from "express";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..", "..");

// Carga los .env de los tres backends ANTES de importarlos. dotenv no pisa
// variables ya definidas, así que cada variable gana la del primer archivo que
// la declare (los datos de conexión coinciden en los tres archivos).
loadEnv({ path: path.join(projectRoot, "backend", ".env") });
loadEnv({ path: path.join(projectRoot, "backend-administrativa", ".env") });
loadEnv({ path: path.join(projectRoot, "backend-cobro", ".env") });

// Zona horaria del gimnasio: La Paz, BCS (America/Mazatlan, UTC-7). Se fija antes de
// importar los servidores: Node la usa para "hoy" y las horas, y las conexiones a
// PostgreSQL, para CURRENT_DATE y los ::date. Se puede cambiar con REPORTES_TZ.
process.env.REPORTES_TZ ||= "America/Mazatlan";
process.env.TZ = process.env.REPORTES_TZ;

// Avisa a los tres servidores que NO abran su propio puerto: lo hace el gateway.
process.env.GATEWAY_MODE = "1";

// Import dinámico: los .env de arriba ya quedaron cargados antes de que cada
// servidor lea sus variables (PORT, JWT_SECRET, MONGO_URI, POSTGRES_*...).
const { default: posApp } = await import("./server.js");
const { default: adminApp } = await import("../../backend-administrativa/src/server.js");
const { default: cobroApp } = await import("../../backend-cobro/serverWebCobro.js");
const { Usuario } = await import("../../backend-administrativa/src/models/Usuarios/usuarios.js");
const { requireAuth } = await import("../../backend-administrativa/src/middleware/auth.js");
const { Horario } = await import("../../backend-administrativa/src/models/Horarios/horarios.js");

// Consulta mínima, interna y de solo lectura: nunca publica correos ni contraseñas.
cobroApp.locals.asistenciaUsuarios = async (codigo: string) => {
  const interno = /^USR-([A-F0-9]{24})$/.exec(codigo);
  const filtro = interno
    ? { _id: interno[1], estatus: "activo" }
    : { codigoAcceso: codigo, estatus: "activo" };
  const u = await Usuario.findOne(filtro).select("_id nombre apellidos rol").lean();
  return u ? { id: String(u._id), nombre: `${u.nombre} ${u.apellidos}`.trim(), rol: u.rol } : null;
};

// Sesión del personal para Cobro (membresías) sin llamada HTTP: mismo token y misma validación que /admin/api/auth/me.
cobroApp.locals.validarPersonal = async (authorization: string) => {
  const auth = await new Promise<{ id: string } | null>((resolve) => {
    const req = { headers: { authorization } } as unknown as Parameters<typeof requireAuth>[0];
    const res = { status: () => ({ json: () => resolve(null) }) } as unknown as Parameters<typeof requireAuth>[1];
    requireAuth(req, res, () => resolve(req.auth ?? null));
  });
  if (!auth) return null;
  const u = await Usuario.findById(auth.id).select("_id nombre apellidos rol estatus").lean();
  return u && u.estatus === "activo" ? { idUsuario: String(u._id), nombre: u.nombre, apellidos: u.apellidos, rol: u.rol, estatus: u.estatus } : null;
};

// Checador del personal: hora de inicio ("HH:MM") de la primera clase activa del entrenador ese día.
cobroApp.locals.primeraClaseDelDia = async (entrenadorId: string, fecha: string) => {
  const h = await Horario.findOne({ entrenadorId, fecha, estatus: "activo" })
    .sort({ horaInicio: 1 }).select("horaInicio").lean<{ horaInicio?: string } | null>();
  return h?.horaInicio ?? null;
};
// Personal que se evalúa en el checador (retardos y faltas): entrenadores, recepción y punto de venta activos.
cobroApp.locals.personalChecador = async () => {
  const usuarios = await Usuario.find({ rol: { $in: ["entrenador", "recepcion", "vendedor"] }, estatus: "activo" })
    .select("_id nombre apellidos rol").lean();
  return usuarios.map((u) => ({ id: String(u._id), nombre: `${u.nombre} ${u.apellidos}`.trim(), rol: u.rol }));
};

// Reservaciones de la app móvil: las rutas /movil/api (administrativa) usan las mismas
// funciones de reserva que recepción (cobro), dentro de este proceso.
adminApp.locals.reservasCobro = cobroApp.locals.reservasMovil;

const app = express();
const port = 3000;

// Bienvenida del backend unificado.
app.get("/", (_request, response) => {
  response.json({
    message: "API unificada de la aplicacion",
    backends: {
      pos: "/pos/api/health",
      administrativa: "/admin/api/health",
      cobro: "/cobro/api/kpis",
      movil: "/movil/api/auth/login",
    },
  });
});

// Las tres APIs montadas cada una bajo su prefijo.
app.use("/pos", posApp);
app.use("/admin", adminApp);
app.use("/cobro", cobroApp);

// API de la app móvil de clientes: /movil/api/<ruta> es el mismo servicio que
// /admin/api/movil/<ruta> (registro, login, perfil, horarios, membresías y apartados).
app.use("/movil/api", (request, response, next) => {
  request.url = `/api/movil${request.url}`;
  adminApp(request, response, next);
});

// Responde 404 para todo lo que no pertenezca a los tres prefijos.
app.use((_request, response) => {
  response.status(404).json({ status: "error", message: "Ruta no encontrada" });
});

app.listen(port, () => {
  console.log(`API unificada disponible en http://localhost:${port}`);
  console.log(`  Punto de Venta -> http://localhost:${port}/pos/api`);
  console.log(`  Administrativa -> http://localhost:${port}/admin/api`);
  console.log(`  Cobro          -> http://localhost:${port}/cobro/api`);
  console.log(`  App móvil      -> http://localhost:${port}/movil/api`);
});
