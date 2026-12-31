import { useEffect, useState } from 'react';
import type { Almacen, EnvioGuardado } from './intencion';
import { consultarEnvio, registrarEnvio, type EnvioServicio } from './servicio';

/** Pregunta por el envio mientras no llega. */
export function useSeguimiento<T extends EnvioGuardado>(i: T | null, almacen: Almacen<T>): EnvioServicio | null {
  const [envio, setEnvio] = useState<EnvioServicio | null>(null);
  const id = i?.paso === 'enviado' ? i.id : null;
  const tx = i?.tx;

  useEffect(() => {
    if (!id || !tx) { setEnvio(null); return; }
    let vivo = true;
    let espera: ReturnType<typeof setTimeout>;
    const preguntar = async () => {
      try {
        const actual = almacen.leer();
        if (!actual?.tx || actual.id !== id) return;
        // Registrar es repetible: tambien avisa al servicio si la billetera cambio el hash.
        const previo = await consultarEnvio(id);
        const e = previo && previo.estado !== 'esperando' && previo.estado !== 'fallo' ? previo : await registrarEnvio({ ...actual, tx: actual.tx });
        if (!vivo) return;
        setEnvio(e);
        if (e?.estado === 'llego') { almacen.guardar({ ...actual, paso: 'llego' }); return; }
        if (e?.estado === 'fallo') return;
      } catch { /* sin red o servicio caido: se vuelve a preguntar */ }
      if (vivo) espera = setTimeout(preguntar, 4000);
    };
    void preguntar();
    return () => { vivo = false; clearTimeout(espera); };
  }, [id, tx, almacen]);

  return envio;
}
