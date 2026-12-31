import type { Hash, Hex } from 'viem';
import { PROFILE } from '../../network/profile';
import type { EnvioGuardado } from './intencion';
import type { ClaveRed, RedStellar } from './redes';

export type EstadoEnvio = 'esperando' | 'quemado' | 'atestado' | 'llego' | 'accion' | 'espera' | 'fallo';
export interface EnvioServicio { estado: EstadoEnvio; stellarTx?: string | null; neto7?: string; detalle?: string }

/** Un enlace de pago. El servicio no guarda dinero: solo a que cuenta va y que pagos llegaron. */
export interface Cobro { id: Hex; destino: string; neto6: string; usuario: string }
/** `pagos` trae solo los comprobados en su red; `pagado`, si ya cubren lo pedido. */
export interface CobroServicio extends Cobro { pagado: boolean; /** Alguien ya empezo a pagarlo. */ enProceso?: boolean; pagos: (EnvioServicio & { red: string; tx: Hash })[] }

/** Lo que se pregunta antes de pedir una firma: despues ya no hay vuelta atras. */
export interface Condiciones { red: RedStellar; permitido: boolean; operativo: boolean; minimo6: string; tope6: string; redes: ClaveRed[] }

export class ErrorServicio extends Error {
  constructor(public status: number, public codigo: string) { super(`Servicio de envios: ${status} ${codigo}`); }
}

async function pedir<T>(ruta: string, cuerpo?: object, token?: string): Promise<T | null> {
  const r = await fetch(`${PROFILE.apiUrl}/cctp${ruta}`, {
    ...(cuerpo ? {
      method: 'POST', body: JSON.stringify(cuerpo),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new ErrorServicio(r.status, ((await r.json().catch(() => ({}))) as { error?: string }).error ?? '');
  return (await r.json()) as T;
}

export const registrarEnvio = (i: EnvioGuardado & { tx: Hash }) =>
  pedir<EnvioServicio>('/envios', { id: i.id, red: i.red, destino: i.destino, tx: i.tx });
/** Un envio ya anunciado por la misma billetera: se sigue con ese, no con uno nuevo. */
export interface Adoptado { id: Hex; amount: string; maxFee: string; desdeBloque: string; paso: 'permiso' | 'quema' }
/** Antes de cada firma. Aparta el enlace, y si la pagina se cierra el servicio busca el pago. */
export const anunciar = (i: EnvioGuardado, paso: 'permiso' | 'quema') =>
  pedir<{ ok?: boolean; adoptar?: Adoptado }>('/anuncios', { id: i.id, red: i.red, destino: i.destino, cuenta: i.cuenta, amount: i.amount, maxFee: i.maxFee, desdeBloque: i.desdeBloque, paso });
/** La persona dijo que no, o empezo de nuevo. Si no llega, el apartado se vence solo. */
export const cancelarAnuncio = (id: string) => pedir(`/anuncios/${id}`, {}).catch(() => null);
/** Solo el monto: la cuenta y el nombre los pone el servidor segun la sesion. */
export const crearCobro = (neto6: string, token: string) => pedir<CobroServicio>('/cobros', { neto6 }, token);
export const consultarCobro = (id: string) => pedir<CobroServicio>(`/cobros/${id}`);
export const consultarCondiciones = (cuenta: string) => pedir<Condiciones>(`/condiciones/${cuenta}`);
