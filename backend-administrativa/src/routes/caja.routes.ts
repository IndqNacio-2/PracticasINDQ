import { Router, type Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler, manejarErrores } from '../lib/asynchandler';
import { Usuario } from '../models/Usuarios/usuarios';
import { correoConfigurado, enviarCorreo } from '../lib/mailer';

/*
 * Caja de cada área: recepción (cobros de clases y membresías, webcobro.pagos) y punto de venta
 * (ventas de productos, webpontoventa.sales). Cada caja es compartida por todo el personal del área.
 *
 *   /api/caja/movimientos   gastos y otros ingresos de la caja (los registra el personal del área)
 *   /api/cortes             corte de caja A CIEGAS
 *
 * Corte a ciegas: quien lo hace solo declara lo que tiene (conteo por denominación, vouchers de
 * tarjeta y comprobantes de transferencia). El servidor suma lo pendiente de corte de esa caja (ventas, gastos y otros ingresos),
 * compara, guarda el reporte y avisa por correo a los administradores. La respuesta a quien lo
 * hizo NUNCA incluye lo esperado ni la diferencia: eso solo lo ve un administrador.
 */

export type Area = 'recepcion' | 'punto_venta';
export const AREAS: Record<Area, string> = { recepcion: 'Recepción', punto_venta: 'Punto de venta' };
const AREA_DE_ROL: Record<string, Area | undefined> = { recepcion: 'recepcion', vendedor: 'punto_venta' };

// Denominaciones de pesos mexicanos, de $1,000 a 50 centavos ($20 cuenta billetes y monedas juntos).
export const DENOMINACIONES: { clave: string; valor: number }[] = [1000, 500, 200, 100, 50, 20, 10, 5, 2, 1, 0.5]
    .map((valor) => ({ clave: valor < 1 ? 'd0_50' : `d${valor}`, valor }));
export const CATEGORIAS = {
    gasto: ['insumos', 'limpieza', 'mantenimiento', 'papeleria', 'servicios', 'transporte', 'alimentos', 'otro'],
    ingreso: ['reembolso', 'renta', 'evento', 'deposito', 'otro'],
} as const;

const METODOS = ['efectivo', 'tarjeta', 'transferencia'] as const;
type Metodo = typeof METODOS[number];
const fallo = (status: number, message: string) => Object.assign(new Error(message), { status });
const centavos = (n: number) => Math.round(n * 100);
const pesos = (c: number) => c / 100;
const texto = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const money = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Suma por método (en centavos) de una lista de cobros con desglose opcional (pago mixto). */
export function porMetodo(filas: { total: number; metodo: string; partes?: { metodo: string; monto: number }[] | null }[]) {
    const suma: Record<Metodo, number> = { efectivo: 0, tarjeta: 0, transferencia: 0 };
    let total = 0;
    for (const f of filas) {
        total += centavos(Number(f.total));
        if (Array.isArray(f.partes) && f.partes.length) {
            for (const p of f.partes) if ((METODOS as readonly string[]).includes(p.metodo)) suma[p.metodo as Metodo] += centavos(Number(p.monto));
        } else if ((METODOS as readonly string[]).includes(f.metodo)) suma[f.metodo as Metodo] += centavos(Number(f.total));
    }
    return { cantidad: filas.length, total, ...suma };
}

/** Valida lo declarado por quien hace el corte. Devuelve importes en centavos. */
export function validarDeclaracion(body: any) {
    const d = body?.denominaciones;
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw fallo(400, 'Captura la cantidad de cada denominación (puede ser 0).');
    const denominaciones: Record<string, number> = {};
    let efectivo = 0;
    for (const { clave, valor } of DENOMINACIONES) {
        const n = d[clave] === undefined || d[clave] === '' || d[clave] === null ? 0 : Number(d[clave]);
        if (!Number.isInteger(n) || n < 0 || n > 100000) throw fallo(400, 'Las cantidades por denominación deben ser números enteros, sin negativos.');
        denominaciones[clave] = n;
        efectivo += Math.round(valor * 100) * n;
    }
    const vouchers = comprobantes(body?.vouchers, 'Voucher', 'vouchers');
    // Cada transferencia recibida se captura con su importe y número de referencia, como un voucher.
    const transferencias = comprobantes(body?.transferencias, 'Transferencia', 'transferencias');
    const suma = (l: { monto: number }[]) => l.reduce((a, v) => a + centavos(v.monto), 0);
    return { denominaciones, efectivo, vouchers, totalVouchers: suma(vouchers), transferencias, totalTransferencias: suma(transferencias), nota: texto(body?.nota, 300) };
}

/** Valida una lista de comprobantes (vouchers o transferencias): importe y número de operación únicos. */
function comprobantes(valor: unknown, etiqueta: string, plural: string): { monto: number; operacion: string }[] {
    const lista = valor ?? [];
    if (!Array.isArray(lista) || lista.length > 300) throw fallo(400, `La lista de ${plural} no es válida.`);
    const operaciones = new Set<string>();
    return lista.map((v: any, i: number) => {
        const monto = typeof v?.monto === 'number' || typeof v?.monto === 'string' ? String(v.monto).trim() : '';
        if (!/^\d+(\.\d{1,2})?$/.test(monto) || Number(monto) <= 0 || Number(monto) > 999999) throw fallo(400, `${etiqueta} ${i + 1}: escribe un monto mayor a 0 con hasta dos decimales.`);
        const operacion = texto(v?.operacion, 40);
        if (!/^[0-9A-Za-z-]{2,40}$/.test(operacion)) throw fallo(400, `${etiqueta} ${i + 1}: escribe el número de operación (solo letras, números y guiones).`);
        if (operaciones.has(operacion.toUpperCase())) throw fallo(400, `El número de operación ${operacion} está repetido en ${plural}.`);
        operaciones.add(operacion.toUpperCase());
        return { monto: Number(monto), operacion };
    });
}

/** Comparación del sistema contra lo declarado (todo en centavos). */
export function comparar(ventas: ReturnType<typeof porMetodo>, gastos: ReturnType<typeof porMetodo>, ingresos: ReturnType<typeof porMetodo>, declarado: { efectivo: number; totalVouchers: number; totalTransferencias?: number }) {
    const efectivoEsperado = ventas.efectivo + ingresos.efectivo - gastos.efectivo;
    const vouchersEsperado = ventas.tarjeta + ingresos.tarjeta;
    const transferenciasEsperado = ventas.transferencia + ingresos.transferencia;
    const difEfectivo = declarado.efectivo - efectivoEsperado;
    const difVouchers = declarado.totalVouchers - vouchersEsperado;
    const difTransferencias = (declarado.totalTransferencias ?? 0) - transferenciasEsperado;
    return { efectivoEsperado, vouchersEsperado, transferenciasEsperado, difEfectivo, difVouchers, difTransferencias, difTotal: difEfectivo + difVouchers + difTransferencias };
}

// Errores con estado propio (fallo) y tablas faltantes; el resto va al manejador compartido.
const errores = (err: any, req: Request, res: any, next: any) => {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    if (err?.code === '42P01' || err?.code === '42703') return res.status(503).json({ error: 'Falta aplicar db/caja-invitaciones.sql: reinicia el backend unificado para crear las tablas de caja.' });
    return manejarErrores(err, req, res, next);
};

const resultadoTexto = (dif: number) => dif === 0 ? 'la caja cuadró' : dif < 0 ? `salió un faltante de ${money(pesos(-dif))}` : `salió un sobrante de ${money(pesos(dif))}`;

async function nombreDe(id: string) {
    const u = await Usuario.findById(id).select('nombre apellidos').lean().catch(() => null) as any;
    return u ? `${u.nombre ?? ''} ${u.apellidos ?? ''}`.trim() : '';
}

function areaDe(req: Request, solicitada: unknown): Area {
    const rol = req.auth!.rol;
    if (rol === 'administrador') {
        if (solicitada !== 'recepcion' && solicitada !== 'punto_venta') throw fallo(400, 'Elige la caja: recepción o punto de venta.');
        return solicitada;
    }
    const propia = AREA_DE_ROL[rol];
    if (!propia) throw fallo(403, 'Tu rol no tiene una caja asignada.');
    if (solicitada !== undefined && solicitada !== propia) throw fallo(403, 'Solo puedes operar la caja de tu área.');
    return propia;
}

/**
 * Total cobrado por cada persona. Los cobros guardan el id del usuario (24 hex) o, en ventas
 * antiguas de membresías, su nombre: los ids se traducen a nombre con la colección de usuarios.
 */
async function porUsuario(ventas: { total: number; usuario: string }[]) {
    const suma = new Map<string, { total: number; cantidad: number }>();
    for (const v of ventas) {
        const k = String(v.usuario ?? '').trim();
        const x = suma.get(k) ?? { total: 0, cantidad: 0 };
        x.total += centavos(Number(v.total)); x.cantidad++;
        suma.set(k, x);
    }
    const ids = [...suma.keys()].filter((k) => /^[a-f\d]{24}$/i.test(k));
    const usuarios = ids.length ? await Usuario.find({ _id: { $in: ids } }).select('nombre apellidos').lean().catch(() => []) as any[] : [];
    const nombre = new Map(usuarios.map((u) => [String(u._id), `${u.nombre ?? ''} ${u.apellidos ?? ''}`.trim()]));
    return [...suma.entries()].map(([k, x]) => ({ nombre: nombre.get(k) || (/^[a-f\d]{24}$/i.test(k) ? 'Usuario eliminado' : k || 'Sin registro'), cantidad: x.cantidad, total: pesos(x.total) }))
        .sort((a, b) => b.total - a.total);
}

/** Lo pendiente de corte de una caja, bloqueado para que no entre en dos cortes a la vez. */
export async function pendientes(db: PoolClient, area: Area) {
    const inicio = (await db.query('SELECT inicio FROM webcobro.caja_areas WHERE area = $1', [area])).rows[0]?.inicio;
    if (!inicio) throw fallo(503, 'Falta inicializar las cajas: reinicia el backend para aplicar db/caja-invitaciones.sql.');
    const ventas = area === 'recepcion'
        ? (await db.query(`SELECT id, monto::float8 AS total, metodo_pago AS metodo, to_jsonb(p)->'pagos' AS partes, COALESCE(usuario, '') AS usuario
              FROM webcobro.pagos p WHERE corte_id IS NULL AND creado_en >= $1 ORDER BY id FOR UPDATE`, [inicio])).rows
        : (await db.query(`SELECT id, total::float8 AS total, payment_method AS metodo, COALESCE(seller_id, '') AS usuario,
              (SELECT jsonb_agg(jsonb_build_object('metodo', e->>'method', 'monto', (e->>'amount')::numeric))
                 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(to_jsonb(s)->'payments') = 'array' THEN to_jsonb(s)->'payments' ELSE '[]'::jsonb END) e) AS partes
              FROM webpontoventa.sales s WHERE status = 'completed' AND corte_caja_id IS NULL AND cash_closing_id IS NULL
                AND sold_at >= $1 ORDER BY id FOR UPDATE`, [inicio])).rows;
    const movimientos = (await db.query(`SELECT id, tipo, monto::float8 AS total, metodo_pago AS metodo FROM webcobro.caja_movimientos
        WHERE area = $1 AND estado = 'activo' AND corte_id IS NULL ORDER BY id FOR UPDATE`, [area])).rows;
    return {
        inicio, ventas, movimientos,
        porUsuario: await porUsuario(ventas),
        resumen: {
            ventas: porMetodo(ventas),
            gastos: porMetodo(movimientos.filter((m) => m.tipo === 'gasto')),
            ingresos: porMetodo(movimientos.filter((m) => m.tipo === 'ingreso')),
        },
    };
}

const COLUMNAS_CORTE = `id, folio, area, registrado_por, registrado_nombre, denominaciones, vouchers, efectivo_declarado::float8 AS efectivo_declarado,
    vouchers_declarado::float8 AS vouchers_declarado, sistema, efectivo_esperado::float8 AS efectivo_esperado, vouchers_esperado::float8 AS vouchers_esperado,
    diferencia_efectivo::float8 AS diferencia_efectivo, diferencia_vouchers::float8 AS diferencia_vouchers, diferencia_total::float8 AS diferencia_total,
    nota, desde, creado_en, correo_enviado, transferencias, transferencias_declarado::float8 AS transferencias_declarado,
    transferencias_esperado::float8 AS transferencias_esperado, diferencia_transferencias::float8 AS diferencia_transferencias`;
// Cortes anteriores a las transferencias no las tienen: cuentan como 0.
const num = (v: unknown) => Number(v ?? 0);

// Reporte completo (solo administradores).
const aReporte = (c: any) => ({
    idCorte: String(c.id), folio: c.folio, area: c.area, areaNombre: AREAS[c.area as Area],
    fecha: new Date(c.creado_en).toISOString(), desde: c.desde ? new Date(c.desde).toISOString() : null,
    registradoPor: c.registrado_por, registradoNombre: c.registrado_nombre, nota: c.nota,
    declarado: { efectivo: c.efectivo_declarado, vouchers: c.vouchers_declarado, transferencias: num(c.transferencias_declarado),
        denominaciones: c.denominaciones, listaVouchers: c.vouchers, listaTransferencias: c.transferencias ?? [] },
    sistema: c.sistema,
    esperado: { efectivo: c.efectivo_esperado, vouchers: c.vouchers_esperado, transferencias: num(c.transferencias_esperado) },
    diferencia: { efectivo: c.diferencia_efectivo, vouchers: c.diferencia_vouchers, transferencias: num(c.diferencia_transferencias), total: c.diferencia_total },
    correoEnviado: c.correo_enviado,
});
// Lo único que ve quien hizo el corte: lo que él mismo declaró.
const aRecibo = (c: any) => ({
    idCorte: String(c.id), folio: c.folio, area: c.area, areaNombre: AREAS[c.area as Area], fecha: new Date(c.creado_en).toISOString(),
    declarado: { efectivo: c.efectivo_declarado, vouchers: c.vouchers_declarado, cantidadVouchers: Array.isArray(c.vouchers) ? c.vouchers.length : 0,
        transferencias: num(c.transferencias_declarado), cantidadTransferencias: Array.isArray(c.transferencias) ? c.transferencias.length : 0 },
});

async function avisarAdministradores(pool: Pool, corte: any) {
    if (!correoConfigurado()) return;
    const admins = await Usuario.find({ rol: 'administrador', estatus: 'activo' }).select('correo').lean() as any[];
    const destinos = [...new Set(admins.map((a) => String(a.correo ?? '').trim()).filter((c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c)))];
    if (!destinos.length) return;
    const dif = centavos(corte.diferencia_total);
    const resultado = resultadoTexto(dif);
    const quien = corte.registrado_nombre || 'Un usuario';
    const fecha = new Date(corte.creado_en).toLocaleString('es-MX', { timeZone: process.env.REPORTES_TZ || 'America/Mazatlan' });
    const fila = (t: string, a: number, b: number) => `<tr><td style="padding:4px 12px 4px 0">${t}</td><td style="padding:4px 12px;text-align:right">${money(a)}</td><td style="padding:4px 0;text-align:right">${money(b)}</td></tr>`;
    const escapar = (t: string) => t.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
    const asunto = `Corte de caja ${corte.folio} · ${AREAS[corte.area as Area]} · ${dif === 0 ? 'cuadró' : `diferencia de ${money(pesos(Math.abs(dif)))}`}`;
    const textoPlano = `El usuario ${quien} hizo un corte de caja de ${AREAS[corte.area as Area]} (${corte.folio}) el ${fecha} y ${resultado}.\n`
        + `Efectivo: declarado ${money(corte.efectivo_declarado)}, esperado ${money(corte.efectivo_esperado)}.\n`
        + `Vouchers: declarado ${money(corte.vouchers_declarado)}, esperado ${money(corte.vouchers_esperado)}.\n`
        + `Transferencias: declarado ${money(num(corte.transferencias_declarado))}, esperado ${money(num(corte.transferencias_esperado))}.\n`
        + 'Consulta el detalle en Corte de caja > Reportes.';
    const html = `<p>El usuario <b>${escapar(quien)}</b> hizo un corte de caja de <b>${AREAS[corte.area as Area]}</b> (${corte.folio}) el ${fecha} y <b>${resultado}</b>.</p>`
        + `<table style="border-collapse:collapse;font-size:14px"><tr><th></th><th style="padding:4px 12px;text-align:right">Declarado</th><th style="text-align:right">Sistema</th></tr>`
        + fila('Efectivo', corte.efectivo_declarado, corte.efectivo_esperado) + fila('Vouchers (tarjeta)', corte.vouchers_declarado, corte.vouchers_esperado)
        + fila('Transferencias', num(corte.transferencias_declarado), num(corte.transferencias_esperado))
        + `</table><p>Consulta el detalle en <b>Corte de caja &gt; Reportes</b>.</p>`;
    let enviado = false;
    for (const to of destinos) {
        try { await enviarCorreo({ to, subject: asunto, text: textoPlano, html }); enviado = true; }
        catch (e) { console.error('Corte de caja: no se pudo enviar el aviso:', (e as Error).message); }
    }
    if (enviado) await pool.query('UPDATE webcobro.cortes_caja SET correo_enviado = TRUE WHERE id = $1', [corte.id]);
}

export function crearRutasCortes(pool: Pool) {
    const router = Router();
    router.use(requireAuth, requireRole('administrador', 'recepcion', 'vendedor'));
    const soloAdmin = requireRole('administrador');

    // Catálogo para la pantalla: denominaciones y áreas.
    router.get('/configuracion', (req, res) => {
        const propia = AREA_DE_ROL[req.auth!.rol];
        res.json({ denominaciones: DENOMINACIONES, areas: Object.entries(AREAS).map(([area, nombre]) => ({ area, nombre })), areaPropia: propia ?? null });
    });

    // POST /api/cortes { area? (solo admin), denominaciones: { b1000: 2, ... }, vouchers: [{ monto, operacion }], nota? }
    router.post('/', asyncHandler(async (req, res) => {
        const area = areaDe(req, req.body?.area);
        const declarado = validarDeclaracion(req.body);
        const nombre = await nombreDe(req.auth!.id);
        const db = await pool.connect();
        let corte: any;
        try {
            await db.query('BEGIN');
            await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`webcobro-corte-${area}`]);
            const p = await pendientes(db, area);
            const c = comparar(p.resumen.ventas, p.resumen.gastos, p.resumen.ingresos, declarado);
            const anterior = (await db.query('SELECT MAX(creado_en) AS t FROM webcobro.cortes_caja WHERE area = $1', [area])).rows[0]?.t ?? p.inicio;
            const n = Number((await db.query('SELECT COUNT(*)::int + 1 AS n FROM webcobro.cortes_caja WHERE area = $1', [area])).rows[0].n);
            const folio = `${area === 'recepcion' ? 'CR' : 'CP'}-${String(n).padStart(6, '0')}`;
            const aPesos = (r: ReturnType<typeof porMetodo>) => ({ cantidad: r.cantidad, total: pesos(r.total), efectivo: pesos(r.efectivo), tarjeta: pesos(r.tarjeta), transferencia: pesos(r.transferencia) });
            const sistema = { ventas: aPesos(p.resumen.ventas), gastos: aPesos(p.resumen.gastos), ingresos: aPesos(p.resumen.ingresos), porUsuario: p.porUsuario };
            corte = (await db.query(`INSERT INTO webcobro.cortes_caja (folio, area, registrado_por, registrado_nombre, denominaciones, vouchers,
                    efectivo_declarado, vouchers_declarado, sistema, efectivo_esperado, vouchers_esperado,
                    diferencia_efectivo, diferencia_vouchers, diferencia_total, nota, desde,
                    transferencias, transferencias_declarado, transferencias_esperado, diferencia_transferencias)
                VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19, $20) RETURNING ${COLUMNAS_CORTE}`,
            [folio, area, req.auth!.id, nombre, JSON.stringify(declarado.denominaciones), JSON.stringify(declarado.vouchers),
                pesos(declarado.efectivo), pesos(declarado.totalVouchers), JSON.stringify(sistema), pesos(c.efectivoEsperado), pesos(c.vouchersEsperado),
                pesos(c.difEfectivo), pesos(c.difVouchers), pesos(c.difTotal), declarado.nota, anterior,
                JSON.stringify(declarado.transferencias), pesos(declarado.totalTransferencias), pesos(c.transferenciasEsperado), pesos(c.difTransferencias)])).rows[0];
            const ids = p.ventas.map((v) => v.id);
            if (ids.length) {
                await db.query(area === 'recepcion'
                    ? 'UPDATE webcobro.pagos SET corte_id = $1 WHERE id = ANY($2::bigint[])'
                    : 'UPDATE webpontoventa.sales SET corte_caja_id = $1 WHERE id = ANY($2::int[])', [corte.id, ids]);
            }
            if (p.movimientos.length) await db.query('UPDATE webcobro.caja_movimientos SET corte_id = $1 WHERE id = ANY($2::bigint[])', [corte.id, p.movimientos.map((m) => m.id)]);
            await db.query('COMMIT');
        } catch (e) { await db.query('ROLLBACK'); throw e; }
        finally { db.release(); }
        // El correo no detiene la respuesta ni la revela.
        void avisarAdministradores(pool, corte).catch((e) => console.error('Corte de caja: aviso por correo:', (e as Error).message));
        res.status(201).json({ ...aRecibo(corte), mensaje: `Corte ${corte.folio} enviado. Gracias: el resultado lo revisa la administración.` });
    }));

    // Cortes que hizo la persona (sin resultados).
    router.get('/mios', asyncHandler(async (req, res) => {
        const r = await pool.query(`SELECT ${COLUMNAS_CORTE} FROM webcobro.cortes_caja WHERE registrado_por = $1 ORDER BY creado_en DESC LIMIT 50`, [req.auth!.id]);
        res.json(r.rows.map(aRecibo));
    }));

    // Reportes (administrador): ?area=&desde=AAAA-MM-DD&hasta=AAAA-MM-DD
    router.get('/', soloAdmin, asyncHandler(async (req, res) => {
        const filtros: string[] = [], args: unknown[] = [];
        if (req.query.area === 'recepcion' || req.query.area === 'punto_venta') { args.push(req.query.area); filtros.push(`area = $${args.length}`); }
        const zona = process.env.REPORTES_TZ || 'America/Mazatlan';
        for (const [campo, op] of [['desde', '>='], ['hasta', '<=']] as const) {
            const v = req.query[campo];
            if (v === undefined) continue;
            if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw fallo(400, `La fecha "${campo}" debe tener el formato AAAA-MM-DD.`);
            args.push(v); filtros.push(`(creado_en AT TIME ZONE '${zona.replace(/'/g, '')}')::date ${op} $${args.length}::date`);
        }
        const r = await pool.query(`SELECT ${COLUMNAS_CORTE} FROM webcobro.cortes_caja ${filtros.length ? 'WHERE ' + filtros.join(' AND ') : ''}
            ORDER BY creado_en DESC, id DESC LIMIT 500`, args);
        res.json(r.rows.map(aReporte));
    }));

    // Lo que lleva acumulado cada caja desde su último corte (administrador).
    router.get('/en-curso', soloAdmin, asyncHandler(async (_req, res) => {
        const db = await pool.connect();
        try {
            await db.query('BEGIN READ ONLY');
            const salida = [];
            for (const area of Object.keys(AREAS) as Area[]) {
                const p = await pendientesSinBloqueo(db, area);
                salida.push({ area, areaNombre: AREAS[area], ...p });
            }
            await db.query('COMMIT');
            res.json(salida);
        } catch (e) { await db.query('ROLLBACK'); throw e; }
        finally { db.release(); }
    }));

    router.get('/:id', soloAdmin, asyncHandler(async (req, res) => {
        if (!/^\d{1,12}$/.test(String(req.params.id))) throw fallo(404, 'Corte no encontrado.');
        const c = (await pool.query(`SELECT ${COLUMNAS_CORTE} FROM webcobro.cortes_caja WHERE id = $1`, [req.params.id])).rows[0];
        if (!c) throw fallo(404, 'Corte no encontrado.');
        const movimientos = await pool.query(`SELECT id, tipo, concepto, categoria, monto::float8 AS monto, metodo_pago, registrado_nombre, creado_en
            FROM webcobro.caja_movimientos WHERE corte_id = $1 ORDER BY creado_en`, [c.id]);
        res.json({ ...aReporte(c), movimientos: movimientos.rows.map(aMovimiento), cobros: await cobrosDelCorte(pool, c) });
    }));

    router.use(errores);
    return router;
}

/**
 * Cobros que entraron en un corte, cada uno con el importe por método: un pago con varios
 * métodos se reparte en efectivo, tarjeta y transferencia, igual que en los totales del corte.
 */
export function aCobroCorte(f: { folio: string; fecha: Date | string; concepto: string | null; total: number; metodo: string; partes?: { metodo: string; monto: number }[] | null; referencia?: string | null }) {
    const m = porMetodo([f]);
    return {
        folio: f.folio, fecha: new Date(f.fecha).toISOString(), concepto: f.concepto ?? '', metodo: f.metodo, referencia: f.referencia ?? '',
        total: pesos(m.total), efectivo: pesos(m.efectivo), tarjeta: pesos(m.tarjeta), transferencia: pesos(m.transferencia),
    };
}

async function cobrosDelCorte(pool: Pool, c: { id: string; area: Area }) {
    const filas = c.area === 'recepcion'
        ? (await pool.query(`SELECT folio, creado_en AS fecha, cliente_nombre AS concepto, monto::float8 AS total, metodo_pago AS metodo,
              to_jsonb(p)->'pagos' AS partes, referencia FROM webcobro.pagos p WHERE corte_id = $1 ORDER BY creado_en, id`, [c.id])).rows
        : (await pool.query(`SELECT folio, sold_at AS fecha, 'Venta de productos' AS concepto, total::float8 AS total, payment_method AS metodo, transfer_ref AS referencia,
              (SELECT jsonb_agg(jsonb_build_object('metodo', e->>'method', 'monto', (e->>'amount')::numeric))
                 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(to_jsonb(s)->'payments') = 'array' THEN to_jsonb(s)->'payments' ELSE '[]'::jsonb END) e) AS partes
              FROM webpontoventa.sales s WHERE corte_caja_id = $1 ORDER BY sold_at, id`, [c.id])).rows;
    return filas.map(aCobroCorte);
}

async function pendientesSinBloqueo(db: PoolClient, area: Area) {
    // Misma consulta que el corte, sin FOR UPDATE (lectura para el administrador).
    const original = db.query.bind(db);
    const lector = { query: (sql: string, args?: unknown[]) => original(sql.replace(/ FOR UPDATE/g, ''), args) } as unknown as PoolClient;
    const p = await pendientes(lector, area);
    const aPesos = (r: ReturnType<typeof porMetodo>) => ({ cantidad: r.cantidad, total: pesos(r.total), efectivo: pesos(r.efectivo), tarjeta: pesos(r.tarjeta), transferencia: pesos(r.transferencia) });
    const ultimo = (await db.query('SELECT MAX(creado_en) AS t FROM webcobro.cortes_caja WHERE area = $1', [area])).rows[0]?.t ?? p.inicio;
    return { desde: new Date(ultimo).toISOString(), ventas: aPesos(p.resumen.ventas), gastos: aPesos(p.resumen.gastos), ingresos: aPesos(p.resumen.ingresos), porUsuario: p.porUsuario };
}

const aMovimiento = (m: any) => ({
    idMovimiento: String(m.id), area: m.area, tipo: m.tipo, concepto: m.concepto, categoria: m.categoria, monto: Number(m.monto),
    metodoPago: m.metodo_pago, comprobante: m.comprobante ?? '', nota: m.nota ?? '', registradoPor: m.registrado_por,
    registradoNombre: m.registrado_nombre, estado: m.estado, enCorte: m.corte_id != null, fecha: new Date(m.creado_en).toISOString(),
});

export function crearRutasMovimientosCaja(pool: Pool) {
    const router = Router();
    router.use(requireAuth, requireRole('administrador', 'recepcion', 'vendedor'));

    router.get('/configuracion', (req, res) => res.json({ categorias: CATEGORIAS, metodos: METODOS, areaPropia: AREA_DE_ROL[req.auth!.rol] ?? null,
        areas: Object.entries(AREAS).map(([area, nombre]) => ({ area, nombre })) }));

    // GET /api/caja/movimientos?area=&tipo=&desde=&hasta= — el personal solo ve su caja.
    router.get('/movimientos', asyncHandler(async (req, res) => {
        const filtros: string[] = [], args: unknown[] = [];
        const area = req.auth!.rol === 'administrador' ? (req.query.area === undefined || req.query.area === '' ? null : areaDe(req, req.query.area)) : areaDe(req, undefined);
        if (area) { args.push(area); filtros.push(`area = $${args.length}`); }
        if (req.query.tipo === 'gasto' || req.query.tipo === 'ingreso') { args.push(req.query.tipo); filtros.push(`tipo = $${args.length}`); }
        const zona = (process.env.REPORTES_TZ || 'America/Mazatlan').replace(/'/g, '');
        for (const [campo, op] of [['desde', '>='], ['hasta', '<=']] as const) {
            const v = req.query[campo];
            if (v === undefined || v === '') continue;
            if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw fallo(400, `La fecha "${campo}" debe tener el formato AAAA-MM-DD.`);
            args.push(v); filtros.push(`(creado_en AT TIME ZONE '${zona}')::date ${op} $${args.length}::date`);
        }
        const r = await pool.query(`SELECT * FROM webcobro.caja_movimientos ${filtros.length ? 'WHERE ' + filtros.join(' AND ') : ''}
            ORDER BY creado_en DESC, id DESC LIMIT 1000`, args);
        res.json(r.rows.map(aMovimiento));
    }));

    // POST /api/caja/movimientos { area? (admin), tipo, concepto, categoria, monto, metodoPago, comprobante?, nota? }
    router.post('/movimientos', asyncHandler(async (req, res) => {
        const b = req.body ?? {};
        const area = areaDe(req, b.area);
        if (b.tipo !== 'gasto' && b.tipo !== 'ingreso') throw fallo(400, 'Indica si es un gasto o un ingreso.');
        const concepto = texto(b.concepto, 120);
        if (concepto.length < 3) throw fallo(400, 'Describe el concepto (al menos 3 caracteres).');
        const categoria = (CATEGORIAS[b.tipo as 'gasto' | 'ingreso'] as readonly string[]).includes(b.categoria) ? b.categoria : 'otro';
        const monto = String(b.monto ?? '').trim();
        if (!/^\d+(\.\d{1,2})?$/.test(monto) || Number(monto) <= 0 || Number(monto) > 9999999) throw fallo(400, 'Escribe un monto mayor a 0 con hasta dos decimales.');
        const metodo = b.metodoPago === undefined ? 'efectivo' : b.metodoPago;
        if (!(METODOS as readonly string[]).includes(metodo)) throw fallo(400, 'Método de pago inválido.');
        const r = await pool.query(`INSERT INTO webcobro.caja_movimientos (area, tipo, concepto, categoria, monto, metodo_pago, comprobante, nota, registrado_por, registrado_nombre)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [area, b.tipo, concepto, categoria, monto, metodo, texto(b.comprobante, 60), texto(b.nota, 300), req.auth!.id, await nombreDe(req.auth!.id)]);
        res.status(201).json(aMovimiento(r.rows[0]));
    }));

    // Cancelar: quien lo registró o un administrador, y solo si aún no entra en un corte.
    router.patch('/movimientos/:id/cancelar', asyncHandler(async (req, res) => {
        if (!/^\d{1,12}$/.test(String(req.params.id))) throw fallo(404, 'Movimiento no encontrado.');
        const actual = (await pool.query('SELECT * FROM webcobro.caja_movimientos WHERE id = $1', [req.params.id])).rows[0];
        if (!actual) throw fallo(404, 'Movimiento no encontrado.');
        if (req.auth!.rol !== 'administrador' && actual.registrado_por !== req.auth!.id) throw fallo(403, 'Solo quien lo registró o un administrador puede cancelarlo.');
        if (actual.corte_id != null) throw fallo(409, 'Este movimiento ya entró en un corte de caja: no se puede cancelar.');
        if (actual.estado === 'cancelado') throw fallo(409, 'Este movimiento ya estaba cancelado.');
        const r = await pool.query(`UPDATE webcobro.caja_movimientos SET estado = 'cancelado' WHERE id = $1 AND corte_id IS NULL RETURNING *`, [req.params.id]);
        if (!r.rows[0]) throw fallo(409, 'El movimiento cambió mientras se cancelaba. Vuelve a consultarlo.');
        res.json(aMovimiento(r.rows[0]));
    }));

    router.use(errores);
    return router;
}
