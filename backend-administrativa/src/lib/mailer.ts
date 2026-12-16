import nodemailer, { type SendMailOptions, type Transporter } from 'nodemailer';

// Envío de correos con Gmail. La cuenta sale del .env (NODEMAILER_EMAIL / NODEMAILER_PASSWORD);
// NODEMAILER_PASSWORD debe ser una "contraseña de aplicación" de Google, no la contraseña normal.
let transporte: Transporter | null = null;

export function correoConfigurado(): boolean {
    return Boolean(process.env.NODEMAILER_EMAIL && process.env.NODEMAILER_PASSWORD);
}

function obtenerTransporte(): Transporter {
    if (!transporte) {
        transporte = nodemailer.createTransport({
            service: 'gmail',
            auth: {
                user: process.env.NODEMAILER_EMAIL,
                pass: process.env.NODEMAILER_PASSWORD,
            },
        });
    }
    return transporte;
}

export async function enviarCorreo(opciones: {
    to: string;
    subject: string;
    text?: string;
    html: string;
    attachments?: SendMailOptions['attachments'];
}) {
    if (!correoConfigurado()) {
        throw new Error('Falta configurar NODEMAILER_EMAIL y NODEMAILER_PASSWORD en el .env');
    }
    try {
        const info = await obtenerTransporte().sendMail({
            from: `Nuucleo <${process.env.NODEMAILER_EMAIL}>`,
            ...opciones,
        });
        console.log('Correo enviado: %s', info.messageId);
        return info;
    } catch (error) {
        console.error('Error al enviar email:', error);
        throw error;
    }
}
