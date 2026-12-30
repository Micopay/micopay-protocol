import type { Hash, Hex } from 'viem';
import type { EnvioGuardado } from './intencion';

const URL_SERVICIO = (import.meta.env.VITE_CCTP_SERVICE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

export type EstadoEnvio = 'esperando' | 'quemado' | 'atestado' | 'llego' | 'accion' | 'espera' | 'fallo';
export interface EnvioServicio { estado: EstadoEnvio; stellarTx?: string | null; neto7?: string; detalle?: string }

/** Un enlace de pago. El servicio no guarda dinero: solo a que cuenta va y que pagos llegaron. */
export interface Cobro { id: Hex; destino: string; neto6: string; usuario: string }
export interface CobroServicio extends Cobro { pagos: (EnvioServicio & { red: string; tx: Hash })[] }

async function pedir<T>(ruta: string, cuerpo?: object): Promise<T | null> {
  const r = await fetch(`${URL_SERVICIO}${ruta}`, {
    ...(cuerpo ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Servicio de envios: ${r.status}`);
  return (await r.json()) as T;
}

export const registrarEnvio = (i: EnvioGuardado & { tx: Hash; cobro?: Hex }) =>
  pedir<EnvioServicio>('/envios', { id: i.id, red: i.red, destino: i.destino, tx: i.tx, cobro: i.cobro });
export const consultarEnvio = (id: string) => pedir<EnvioServicio>(`/envios/${id}`);
export const registrarCobro = (c: Cobro) => pedir<CobroServicio>('/cobros', c);
export const consultarCobro = (id: string) => pedir<CobroServicio>(`/cobros/${id}`);
