import type { Hash } from 'viem';
import type { Intencion } from './intencion';

const URL_SERVICIO = (import.meta.env.VITE_CCTP_SERVICE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

export type EstadoEnvio = 'esperando' | 'quemado' | 'atestado' | 'llego' | 'accion' | 'espera' | 'fallo';
export interface EnvioServicio { estado: EstadoEnvio; stellarTx?: string | null; neto7?: string; detalle?: string }

async function pedir(ruta: string, init?: RequestInit): Promise<EnvioServicio | null> {
  const r = await fetch(`${URL_SERVICIO}${ruta}`, { ...init, signal: AbortSignal.timeout(15_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Servicio de envios: ${r.status}`);
  return (await r.json()) as EnvioServicio;
}

export const registrarEnvio = (i: Intencion & { tx: Hash }) => pedir('/envios', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id: i.id, red: i.red, destino: i.destino, tx: i.tx }),
});
export const consultarEnvio = (id: string) => pedir(`/envios/${id}`);
