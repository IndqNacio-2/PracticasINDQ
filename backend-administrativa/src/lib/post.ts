import { Pool } from 'pg';

// Usa la configuración del POS, sin cargar otro .env ni conectar al importar.
// La sesión usa la zona del gimnasio (La Paz) para CURRENT_DATE y los ::date.
const zona = `-c timezone=${(process.env.REPORTES_TZ || 'America/Mazatlan').replace(/'/g, '')}`;
export const pool = new Pool(process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL, options: zona }
    : {
        options: zona,
        host: process.env.POSTGRES_HOST ?? process.env.PG_HOST,
        port: Number(process.env.POSTGRES_PORT ?? process.env.PG_PORT ?? 5432),
        database: process.env.POSTGRES_DB ?? process.env.PG_DB,
        user: process.env.POSTGRES_USER ?? process.env.PG_USER,
        password: process.env.POSTGRES_PASSWORD ?? process.env.PG_PASSWORD,
    });

pool.on('error', (err) => {
    console.error('Error inesperado en el pool de Postgres:', err);
});