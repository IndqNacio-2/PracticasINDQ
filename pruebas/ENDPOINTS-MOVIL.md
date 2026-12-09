# Adaptación parcial de UnionApp — 23 de noviembre de 2026

Referencia revisada: `origin/UnionApp`, commit `ab9772f3f6e5d1f6de7fc7a609cc9ce85b75b74f`.
No se realizó un merge completo: se adaptaron consultas compatibles con la
arquitectura local. Los clientes, compras y reservas siguen en PostgreSQL;
los catálogos de clases, horarios y membresías conservan los modelos existentes.

## Consultas incorporadas

Prefijo del router: `/api/movil`. Cuando se monta Administración bajo `/admin`,
el prefijo externo es `/admin/api/movil`.

Todas requieren `Authorization: Bearer <token de cliente>` obtenido mediante
el login móvil existente. No admiten tokens de personal. Se comprueba cliente
activo y versión de token en cada solicitud. Las respuestas llevan `Cache-Control: no-store`.

| Método y ruta relativa | Resultado |
| --- | --- |
| GET `/clases` | Clases activas, sin información privada del entrenador. |
| GET `/horarios?desde=YYYY-MM-DD&hasta=YYYY-MM-DD` | Sesiones activas y visibles, con clase y entrenador activos; cupo calculado con reservas PostgreSQL. Por defecto, día actual del servidor; intervalo máximo de 31 días. Filtro opcional `idClase`. |
| GET `/membresias` | Catálogo activo existente. |
| GET `/membresias/mis-compras` | Contratos pagados del cliente autenticado y sus condiciones originales. No calcula cartera ni saldo de entradas. |
| GET `/reservaciones` | Reservaciones del cliente autenticado, incluidos sus estados históricos. |

Horarios, compras y reservaciones devuelven arreglos paginados mediante
`pagina` (1 por defecto, máximo 10000) y `limite` (50 por defecto, máximo 100).
No se acepta un identificador de cliente para consultar registros ajenos.
Los cupos son informativos: consultar un horario no garantiza un lugar.
Los códigos de reservación existentes `RSV-…` no se cambian por códigos `NU-…`.

## Alcance pendiente

- No se modificó la app móvil para consumir estas rutas; su integración requiere comprobar su contrato y URL base.
- No se incorporaron las escrituras de reservaciones, cancelación/reagenda, asistencia ni los apartados de membresías de UnionApp. Se conserva el flujo de Recepción existente.
- Un apartado sin pago no cabe en el esquema local de compras, que exige `pago_id`, fechas de vigencia y condiciones. Requiere un diseño adicional, no insertar compras ficticias.
- No se incorporaron los catálogos de salud, dashboard, cambios de menores ni otras pantallas de UnionApp.
- Las respuestas usan el contrato descrito aquí; no son una sustitución transparente de todos los endpoints MongoDB de UnionApp.
- No se ejecutaron migraciones, semillas, consultas contra datos reales ni servidores habituales.
- Las pruebas HTTP usan modelos y consultas simulados. Falta validación con base de pruebas y navegación móvil real.

## Pruebas aisladas

Desde la raíz del proyecto:

```text
node --test pruebas/pagos-mixtos.test.cjs pruebas/correcciones-integridad.test.cjs pruebas/endpoints-movil.test.cjs
```

El nuevo archivo cubre autenticación, revocación por versión, aislamiento por
identidad, catálogos activos, ocupación real simulada y validación de parámetros.
## Registro y activación de cuenta — 26 de noviembre de 2026

La web y la app usan el mismo cliente (`webcobro.clientes`). La columna
`origen_registro` (`web` o `app`) solo indica dónde se dio de alta; la app la
recibe como `origenRegistro` en el perfil. El gateway también expone estas
rutas como `/movil/api/...`.

**Registro desde la app.** `POST /auth/registro` hace todo el alta, incluida
la contraseña (`password` y `confirmarPassword`).

**Activar cuenta (cliente dado de alta en recepción).** En la web solo se
captura el correo, sin contraseña. El cliente termina en la pantalla
*Activar cuenta* de la app:

| Paso | Método y ruta | Cuerpo | Respuesta |
| --- | --- | --- | --- |
| 1. Pedir código | POST `/auth/activar-cuenta/solicitar` | `{ correo }` | 200 con mensaje genérico (no revela si el correo existe). Envía al correo un código de 6 dígitos que vence en 15 minutos. Un envío por minuto como máximo. 503 si el servidor no tiene SMTP configurado. |
| 2. Verificar código | POST `/auth/activar-cuenta/verificar` | `{ correo, codigo }` | 200 `{ tokenActivacion, expiraEnSegundos }`. 401 si el código es incorrecto o venció; tras 5 intentos fallidos el código se invalida y hay que pedir otro. |
| 3. Crear contraseña | POST `/auth/activar-cuenta` | `{ correo, tokenActivacion, password, confirmarPassword }` | 200 `{ ok: true, requiereLogin: true, message }`. **No devuelve token**: la app debe regresar al login para que el cliente entre con su correo y su nueva contraseña. |

Se eliminó `POST /clientes/:id/activacion` (código generado por recepción) y
`/auth/activar-cuenta` ya no acepta `codigoAcceso` en un solo paso.
Requiere las columnas nuevas de `webcobro.clientes_acceso_movil`, incluidas en
`backend-administrativa/scripts/clientes-movil.sql`; si la tabla ya existía,
`backend-cobro/db/recepcion-app.sql` las agrega al arrancar el backend.

## Reservaciones, horarios y recuperación — 26 de noviembre de 2026

Se agregaron los endpoints que tenía el backend móvil anterior
(`movilClientes/backendMovil`, commit `ab9772f`), con las mismas URL y formas
de respuesta. Ya no usan MongoDB: las reservaciones son las de
`webcobro.reservas`, las mismas que ve recepción. Crear, cancelar y reagendar
usan las funciones de Cobro (`app.locals.reservasMovil`), así que aplican las
mismas reglas que recepción:
- cupo y lista de espera;
- límite de 3 reservaciones activas;
- cobertura por membresía;
- bloqueo por inasistencia;
- cancelar hasta 24 h antes de que inicie la clase (la lista de espera se puede dejar en cualquier momento);
- reagendar una vez a la misma clase.

Si la membresía no cubre la clase, la reservación queda pendiente y se paga en
recepción con su código. Las rutas de reservaciones necesitan el gateway; un
backend administrativo suelto responde 503.

Todas van con `Authorization: Bearer <token>` salvo las marcadas como públicas.
El cliente siempre se toma del token, nunca del cuerpo.

| Método y ruta | Cuerpo / query | Respuesta |
| --- | --- | --- |
| GET `/horarios/dias` | `?cantidad=14` (1–60) | `{ hoy, dias: [{ fecha, diaSemana, esHoy, clases }] }` |
| GET `/horarios/:idHorario` | — | Hoja de confirmación: cupo (`capacidad`, `ocupados`, `disponibles`, `nivelCupo`), `estado` (`disponible`, `llena` o `finalizada`), `yaReservada`, `idReservacion`, `reservable`, `incluidaEnPaquete`, `precio`, `pago` y `politicas` |
| GET `/reservaciones` | `?tipo=proximas\|historial\|todas` | `{ conteo, proximas, historial }` con elementos de reservación. Sin `tipo` sigue el listado paginado anterior. |
| GET `/reservaciones/:id` | — | Reservación (detalle para "Ver QR") |
| POST `/reservaciones` | `{ idHorario, cortesia? }` | 201: reservación + `mensaje` + `accesosRestantes`. Con `cortesia` (`CT-XXXXXX`) la clase no tiene costo, el código queda usado y la reservación sale con código `CO-`. Los errores de Cobro llegan tal cual (400, 403, 409). |
| POST `/reservaciones/:id/cancelar` | — | Reservación cancelada + `mensaje` |
| GET `/reservaciones/:id/opciones-reagendar` | — | `{ reservacion, opciones: [{ idHorario, clase, fecha, horaInicio, horaFin, entrenador, entrenadorIniciales, disponibles }] }`. Hasta 6 opciones de la misma clase en los próximos 30 días. |
| POST `/reservaciones/:id/reagendar` | `{ idHorario }` | Reservación reagendada + `mensaje` |
| POST `/membresias/:idApartado/cancelar` | — | Apartado cancelado. Solo cancela apartados del propio cliente que aún no se cobran. |
| GET `/salud/enfermedades`, `/salud/lesiones` (públicas) | — | `[{ id, nombre }]` activos, para el formulario de registro |
| POST `/auth/recuperar` (pública) | `{ correo }` | 200 `{ mensaje }` genérico. Envía un código de 6 dígitos que vence en 15 minutos, como máximo uno por minuto. Solo se envía a cuentas ya activadas. 503 sin SMTP. |
| POST `/auth/restablecer` (pública) | `{ correo, codigo, password, confirmarPassword }` | 200 `{ ok, requiereLogin: true, mensaje }`, **sin token**. Cierra las sesiones abiertas. 400 si el código es incorrecto o venció; 429 tras 5 intentos fallidos. |

Campos de cada reservación:

| Campo | Contenido |
| --- | --- |
| `idReservacion`, `idHorario`, `codigo` | Identificadores. `codigo` es el texto del QR: `NU-` (por pagar en recepción), `PQ-` (cubierta por membresía), `CO-` (cortesía) o `IN-` (invitado), seguido de 5 dígitos. |
| `clase`, `entrenador`, `entrenadorIniciales` | Clase y entrenador |
| `fechaClase`, `horaInicio`, `horaFin`, `fechaReservacion` | Fechas y horas |
| `estado` | `proxima`, `asistio`, `no_asistio` o `cancelada` |
| `confirmacion` | `pendiente`, `confirmada` o `cancelada` |
| `estadoCupo` | `confirmada` o `espera` |
| `reagendada` | Si ya se reagendó |
| `pago` | `{ tipo: paquete \| recepcion, monto, estado: pagado \| pendiente }` |
| `puedeCancelar`, `puedeReagendar`, `motivoNoCancelar`, `motivoNoReagendar`, `cancelableHasta` | Lo que se puede hacer con la reservación y, si no se puede, el motivo |
| `penalizacion` | `true` cuando `estado` es `no_asistio` |

No se trajo
`/asistencia` (confirmar llegada por código); eso lo hacen recepción y el
checador en la web.

Pruebas: `node --test pruebas/reservas-movil.test.cjs pruebas/activacion-cuenta.test.cjs`.

## Confirmar asistencia e invitados — 26 de noviembre de 2026

Todas requieren `Authorization: Bearer <token>` del cliente.

| Método y ruta | Cuerpo / query | Respuesta |
| --- | --- | --- |
| POST `/reservaciones/:id/confirmar-asistencia` | — | Reservación + `mensaje`. El cliente confirma que sí va a asistir. Se puede desde 24 h antes hasta 10 min antes de la clase, con lugar confirmado (no en lista de espera). 409 con el motivo si no se puede. |
| GET `/invitaciones` | `?fecha=AAAA-MM-DD` (por defecto hoy) | `{ mes, disponibles, membresias: [{ idCompra, nombre, clasesIds, total, usadas, disponibles }] }`. Invitaciones del mes de esa fecha. |
| POST `/reservaciones/invitado` | `{ idHorario, invitado: { nombre, apellidos?, correo, telefono?, enfermedades?, lesiones? } }` | 201: reservación del invitado + `mensaje` + `invitadoRegistrado`. El invitado se registra con los mismos datos que `/auth/registro`, salvo la contraseña, y puede activar su cuenta después. Si su correo ya existe, se usa ese cliente. |

**Reglas de las invitaciones:**
- La membresía define `invitaciones` por mes en el catálogo; se fija al venderse.
- No se acumulan: cada mes de calendario empieza de nuevo.
- Se pueden usar el mismo día para dos personas o para una persona en dos sesiones.
- La membresía debe estar vigente el día de la clase e incluir esa clase.
- El invitado ocupa un lugar, tiene su propio código `IN-` y no paga. No consume entradas de la membresía del socio.
- Una invitación cancelada se devuelve; si el invitado no asiste, la invitación cuenta como usada.

**Campos nuevos en cada reservación:**

| Campo | Contenido |
| --- | --- |
| `asistenciaConfirmadaCliente`, `puedeConfirmar`, `motivoNoConfirmar`, `confirmableDesde`, `confirmableHasta` | Confirmación de asistencia desde la app |
| `invitadoPor` | `{ idCliente, nombre }` del socio que invitó, o `null` |
| `cortesia` | Código de cortesía con que se reservó, o `null` |
| `pago.tipo` | Ahora también puede ser `invitacion` o `cortesia` |

Pruebas: `node --test pruebas/reservas-movil.test.cjs pruebas/caja-cortesias.test.cjs`.
