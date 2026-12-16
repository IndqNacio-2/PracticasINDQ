import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { Usuario } from '../models/Usuarios/usuarios';

// Alta exclusiva y repetible de la cuenta del reloj checador: no carga semillas ni cambia
// contraseñas existentes. El acceso al checador se decide por el rol 'checador' del usuario,
// así que no hay que tocar ningún .env. También se puede crear desde la pantalla Usuarios.
async function main() {
    if (!process.env.MONGO_URI) throw new Error('Falta MONGO_URI');
    const correo = 'checador@nuucleo.com';
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    try {
        await Usuario.init();
        let usuario = await Usuario.findOne({ correo });
        let password: string | undefined;
        if (usuario && (String(usuario.get('rol')) !== 'checador' || String(usuario.get('estatus')) !== 'activo')) {
            throw new Error('El correo ya pertenece a otra cuenta o está inactivo. No se modifica.');
        }
        if (!usuario) {
            password = randomBytes(18).toString('base64url');
            usuario = await Usuario.create({
                nombre: 'Reloj', apellidos: 'Checador', correo, rol: 'checador',
                estatus: 'activo', codigoAcceso: `CHE${Date.now().toString().slice(-6)}`,
                password: await bcrypt.hash(password, 12),
            });
        }
        console.log(JSON.stringify({ correo, id: String(usuario._id), rol: usuario.rol, password: password ?? 'Sin cambios: cuenta existente' }));
    } finally {
        await mongoose.disconnect();
    }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
