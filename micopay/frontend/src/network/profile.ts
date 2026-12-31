import profilesFile from '../../network-profiles.json';

/**
 * Plan de testnet, fase 3 (§6.1): la misma app habla con mainnet o con testnet.
 *
 * La red se elige UNA vez, al cargar la pagina, antes de que cualquier modulo
 * lea su perfil. Cambiarla = guardar la eleccion y recargar toda la app
 * (`switchNetwork`), asi nada que ya se leyo de una red se queda vivo en la otra.
 *
 * EL HUECO: hasta ahora la red venia fija del build (`VITE_*`). Con un selector,
 * un valor leido de la red vieja (servidor, passphrase, contratos, sesion)
 * firmaria o escribiria en la nueva. Por eso todo sale de aqui y nada se relee
 * en caliente.
 *
 * LO QUE ESTO ES, Y LO QUE NO: los perfiles vienen compilados
 * (`network-profiles.json`), no del servidor. La eleccion guardada solo escoge
 * entre esos dos; un valor desconocido cae a la red por defecto del build.
 */

export type StellarNetwork = 'PUBLIC' | 'TESTNET';

/** Como llama el backend a cada red en sus filas y avisos (`rowNetwork`). */
export type RowNetwork = 'public' | 'testnet';

export interface NetworkProfile {
  network: StellarNetwork;
  apiUrl: string;
  /** Servicio de envios desde otras redes, detras del mismo backend. */
  cctpUrl: string;
  horizonUrl: string;
  sorobanRpcUrl: string;
  passphrase: string;
  sep10SigningKey: string;
  sep10HomeDomain: string;
  sep10WebAuthDomain: string;
  usdcIssuer: string | null;
  cetesIssuer: string | null;
  /** Activos con escrow, el primero es el que se ofrece por defecto. */
  escrowAssets: readonly string[];
  friendbotUrl: string | null;
}

export const NETWORK_STORAGE_KEY = 'micopay_network';

export const NETWORKS: readonly StellarNetwork[] = ['PUBLIC', 'TESTNET'];

export function parseNetwork(value: unknown): StellarNetwork | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toUpperCase();
  if (v === 'PUBLIC' || v === 'MAINNET') return 'PUBLIC';
  if (v === 'TESTNET') return 'TESTNET';
  return null;
}

/** La red con la que arranca el build. Mainnet si no se dice otra cosa (§6.4). */
export function defaultNetwork(): StellarNetwork {
  return parseNetwork(import.meta.env.VITE_DEFAULT_NETWORK) ?? 'PUBLIC';
}

/**
 * La pagina publica de pago (`/#/pagar`). Quien la abre no tiene la app ni eligio
 * red: la dice el enlace, sin guardarla como su eleccion.
 */
export const enPaginaDePago = (): boolean =>
  typeof window !== 'undefined' && /^#\/pagar(\?|$)/.test(window.location.hash);

/** Los enlaces de mainnet llevan `n=public`. Sin eso son de testnet, como los primeros. */
export const redDelEnlace = (): StellarNetwork =>
  /[?&]n=public(&|$)/.test(window.location.hash) ? 'PUBLIC' : 'TESTNET';

export function readSelectedNetwork(): StellarNetwork {
  if (enPaginaDePago()) return redDelEnlace();
  try {
    return parseNetwork(localStorage.getItem(NETWORK_STORAGE_KEY)) ?? defaultNetwork();
  } catch {
    return defaultNetwork();
  }
}

export function profileFor(network: StellarNetwork): NetworkProfile {
  const raw = (profilesFile as unknown as Record<StellarNetwork, Omit<NetworkProfile, 'network'>>)[network];
  const profile: NetworkProfile = { ...raw, network, escrowAssets: Object.freeze([...raw.escrowAssets]) };
  // Solo en desarrollo: el backend local. Un build de produccion nunca lo lee.
  const devApi = import.meta.env.DEV ? (import.meta.env.VITE_API_URL as string | undefined) : undefined;
  if (devApi) profile.apiUrl = devApi;
  const devCctp = import.meta.env.DEV ? (import.meta.env.VITE_CCTP_SERVICE_URL as string | undefined) : undefined;
  if (devCctp) profile.cctpUrl = devCctp.replace(/\/$/, '');
  // Igual, solo en desarrollo y nunca en mainnet: ensayar con otro USDC de testnet
  // (el de Circle, que es el que llega de otras redes).
  const devUsdc = import.meta.env.DEV && network === 'TESTNET' ? (import.meta.env.VITE_DEV_USDC_ISSUER as string | undefined) : undefined;
  if (devUsdc) profile.usdcIssuer = devUsdc;
  return Object.freeze(profile);
}

export function toRowNetwork(network: StellarNetwork): RowNetwork {
  return network === 'PUBLIC' ? 'public' : 'testnet';
}

export const ACTIVE_NETWORK: StellarNetwork = readSelectedNetwork();
export const PROFILE: NetworkProfile = profileFor(ACTIVE_NETWORK);
export const IS_PUBLIC = ACTIVE_NETWORK === 'PUBLIC';
export const IS_TESTNET = ACTIVE_NETWORK === 'TESTNET';
export const ACTIVE_ROW_NETWORK: RowNetwork = toRowNetwork(ACTIVE_NETWORK);

/**
 * La llave de almacenamiento de un dato que pertenece a UNA red (sesion,
 * operacion activa, KYC en cache, cola sin conexion). Cada backend tiene su
 * `JWT_SECRET`, asi que una sesion de mainnet no sirve en testnet ni al reves.
 * Mainnet conserva el nombre de siempre: quien ya tiene la app no pierde su
 * sesion al actualizar.
 */
export function networkScopedKey(key: string, network: StellarNetwork = ACTIVE_NETWORK): string {
  return network === 'PUBLIC' ? key : `${key}@testnet`;
}
