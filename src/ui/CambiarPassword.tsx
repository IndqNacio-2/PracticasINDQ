import { useState } from 'react';
import { admin, mensajeError } from '../lib/api';
import { cerrarSesion, LOGIN_PATH } from '../lib/session';
import { Drawer, DrawerFooter, Field, useFeedback } from './kit';

/** Cambio de contraseña de la persona que tiene la sesión abierta (POST /auth/cambiar-password). */
export function CambiarPassword({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { toast } = useFeedback();
  const [actual, setActual] = useState('');
  const [nueva, setNueva] = useState('');
  const [confirmar, setConfirmar] = useState('');
  const [ver, setVer] = useState(false);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [guardando, setGuardando] = useState(false);

  const cerrar = () => { setActual(''); setNueva(''); setConfirmar(''); setErrs({}); onClose(); };

  const guardar = async () => {
    const e: Record<string, string> = {};
    if (!actual) e.actual = 'Escribe tu contraseña actual.';
    if (nueva.length < 8) e.nueva = 'Debe tener al menos 8 caracteres.';
    else if (nueva === actual) e.nueva = 'Debe ser distinta a la actual.';
    if (confirmar !== nueva) e.confirmar = 'Las contraseñas no coinciden.';
    setErrs(e);
    if (Object.keys(e).length) return;
    setGuardando(true);
    try {
      await admin.post('/auth/cambiar-password', { passwordActual: actual, passwordNueva: nueva });
      toast('Contraseña actualizada', 'Inicia sesión con tu nueva contraseña.');
      cerrarSesion();
      window.location.assign(LOGIN_PATH);
    } catch (err) {
      setErrs({ actual: mensajeError(err) });
    } finally { setGuardando(false); }
  };

  return (
    <Drawer open={open} onClose={cerrar} title="Cambiar contraseña" sub="Al guardar se cerrará tu sesión para que entres con la nueva." onSubmit={guardar}
      footer={<DrawerFooter label="Guardar contraseña" onSave={guardar} onCancel={cerrar} saving={guardando} icon="candado" />}>
      <Field label="Contraseña actual" req error={errs.actual}>
        <input type={ver ? 'text' : 'password'} autoComplete="current-password" value={actual} onChange={(e) => setActual(e.target.value)} />
      </Field>
      <Field label="Nueva contraseña" req error={errs.nueva} hint="Mínimo 8 caracteres.">
        <input type={ver ? 'text' : 'password'} autoComplete="new-password" value={nueva} onChange={(e) => setNueva(e.target.value)} />
      </Field>
      <Field label="Confirma la nueva contraseña" req error={errs.confirmar} last>
        <input type={ver ? 'text' : 'password'} autoComplete="new-password" value={confirmar} onChange={(e) => setConfirmar(e.target.value)} />
      </Field>
      <label className="chk" style={{ marginTop: 14 }}><input type="checkbox" checked={ver} onChange={(e) => setVer(e.target.checked)} /><span className="box2" />Mostrar contraseñas</label>
    </Drawer>
  );
}
