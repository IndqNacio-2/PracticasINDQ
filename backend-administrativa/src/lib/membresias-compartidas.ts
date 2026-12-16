import { createRequire } from 'node:module';

// Reutiliza las mismas reglas que Recepción (backend-cobro): condiciones de la membresía del
// catálogo y alta de membresías apartadas (AP-XXXXX). No mantener otra copia para la app.
const require = createRequire(import.meta.url);

export const { condicionesDe, buscarCobertura, saldo } = require('../../../backend-cobro/membresiasService.js') as {
    condicionesDe: (membresia: unknown, opcionId: string) => unknown;
    /** Compra vigente que cubre la clase en esa fecha y aún tiene accesos (o null). */
    buscarCobertura: (db: unknown, clienteId: number, claseId: string, fecha: string) => Promise<any | null>;
    saldo: (db: unknown, compra: unknown, claseId: string) => Promise<{ total: number | null; disponibles: number | null }>;
};

export const apartados = require('../../../backend-cobro/apartadosMembresia.js') as {
    COLUMNAS: string;
    UUID: RegExp;
    aApartado: (fila: unknown) => unknown;
    validarUnaMembresia: (db: unknown, clienteId: number, opciones?: { excluirApartadoId?: number | string | null; app?: boolean }) => Promise<void>;
    crearApartado: (db: unknown, datos: {
        clienteId: number; membresiaId: string; opcionId: string; solicitudId: string; condiciones: unknown; origen: 'app' | 'recepcion';
    }) => Promise<{ apartado: unknown; repetido: boolean }>;
    cancelarApartado: (db: unknown, id: string, clienteId?: number | null) => Promise<unknown>;
};
