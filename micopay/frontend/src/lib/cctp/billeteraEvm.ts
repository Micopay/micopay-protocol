import { useSyncExternalStore } from 'react';
import { createWalletClient, custom, erc20Abi, getAddress, numberToHex, type EIP1193Provider, type WalletClient } from 'viem';
import { REDES, type ClaveRed, type Red } from './redes';
import { cadena, cliente } from './quema';
import type { SesionWc } from './walletConnectEvm';

/**
 * La billetera de ORIGEN (MetaMask u otra), aparte de la de Stellar. Solo se
 * usa para leer el saldo y pedir dos firmas; desconectarla no toca la sesion
 * de MicoPay.
 */
interface Detalle { info: { uuid: string; name: string; icon: string; rdns: string }; provider: EIP1193Provider }
export interface Opcion { uuid: string; nombre: string; icono: string }
export interface Conectada { nombre: string; cuenta: `0x${string}`; saldos: Partial<Record<ClaveRed, bigint>>; /** Si la billetera solo aprobo algunas. */ redes?: ClaveRed[]; /** Enlace que abre su app, si vino del celular. */ app?: string }

const detectadas = new Map<string, Detalle>();
let opciones: Opcion[] = [];
let conectada: Conectada | null = null;
let proveedor: EIP1193Provider | null = null;
let cerrarSesion: (() => void) | null = null;
const oyentes = new Set<() => void>();
const avisar = () => oyentes.forEach((f) => f());
const suscribir = (f: () => void) => { oyentes.add(f); return () => { oyentes.delete(f); }; };

let buscando = false;
/** EIP-6963: cada extension se anuncia sola, asi no se pelean por `window.ethereum`. */
export function buscarBilleteras(): void {
  if (!buscando) {
    buscando = true;
    window.addEventListener('eip6963:announceProvider', (e) => {
      const d = (e as CustomEvent<Detalle>).detail;
      if (!d?.info?.uuid || detectadas.has(d.info.uuid)) return;
      detectadas.set(d.info.uuid, d);
      opciones = [...detectadas.values()].map(({ info }) => ({ uuid: info.uuid, nombre: info.name, icono: info.icon }));
      avisar();
    });
  }
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

/** Una red que no contesta queda sin saldo (no en cero). */
async function leerSaldos(cuenta: `0x${string}`): Promise<Conectada['saldos']> {
  const claves = Object.keys(REDES) as ClaveRed[];
  const r = await Promise.allSettled(claves.map((c) =>
    Promise.race([
      cliente(REDES[c]).readContract({ address: REDES[c].usdc, abi: erc20Abi, functionName: 'balanceOf', args: [cuenta] }),
      // Una red lenta no debe dejar a la persona viendo "conectando".
      new Promise<never>((_, no) => { setTimeout(() => no(new Error('tarde')), 8000); }),
    ])));
  return Object.fromEntries(claves.flatMap((c, i) => { const x = r[i]!; return x.status === 'fulfilled' ? [[c, x.value]] : []; }));
}

export async function conectar(uuid: string): Promise<void> {
  const d = detectadas.get(uuid);
  if (!d) throw new Error('Billetera no encontrada');
  const cuentas = await d.provider.request({ method: 'eth_requestAccounts' });
  const cuenta = getAddress(cuentas[0]!);
  proveedor = d.provider;
  conectada = { nombre: d.info.name, cuenta, saldos: await leerSaldos(cuenta) };
  // Si cambia de cuenta en la extension, lo que se mostraba ya no es cierto.
  (d.provider as { on?: (e: string, f: () => void) => void }).on?.('accountsChanged', desconectar);
  avisar();
}

/** Conectar una billetera del celular; `alEnlace` recibe el codigo de conexion. */
export async function conectarCelular(alEnlace: (uri: string) => void): Promise<void> {
  const { conectarWc } = await import('./walletConnectEvm');
  const s = await conectarWc(alEnlace, () => { if (proveedor === s.provider) olvidar(); });
  await adoptar(s);
}

let recuperando = false;
/** Al volver de la billetera con la pagina recargada: retoma la conexion ya aprobada. */
export async function recuperarCelular(): Promise<void> {
  if (recuperando || conectada) return;
  recuperando = true;
  try {
    const { recuperarWc } = await import('./walletConnectEvm');
    const s = await recuperarWc(() => { if (s && proveedor === s.provider) olvidar(); });
    if (s && !conectada) await adoptar(s);
  } catch { /* se puede conectar otra vez */ } finally { recuperando = false; }
}

async function adoptar(s: SesionWc): Promise<void> {
  const [cuenta] = await s.provider.request({ method: 'eth_accounts' });
  const direccion = getAddress(cuenta!);
  // Todas, no solo las aprobadas: asi se le puede decir cual le falta activar.
  const saldos = await leerSaldos(direccion);
  proveedor = s.provider;
  cerrarSesion = s.cerrar;
  conectada = { nombre: s.nombre, cuenta: direccion, saldos, redes: s.redes, app: s.app };
  avisar();
}

export async function refrescarSaldos(): Promise<void> {
  if (!conectada) return;
  const { cuenta } = conectada;
  const saldos = await leerSaldos(cuenta);
  if (conectada?.cuenta === cuenta) { conectada = { ...conectada, saldos }; avisar(); }
}

function olvidar(): void { conectada = null; proveedor = null; cerrarSesion = null; avisar(); }
export function desconectar(): void { cerrarSesion?.(); olvidar(); }

/** Cliente para firmar, ya puesto en la red pedida; la agrega si la billetera no la tiene. */
export async function firmarEn(red: Red): Promise<WalletClient> {
  if (!proveedor || !conectada) throw new Error('Sin billetera conectada');
  const chainId = numberToHex(red.chainId);
  try {
    await proveedor.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (e) {
    const { code, data } = e as { code?: number; data?: { originalError?: { code?: number } } };
    if (code !== 4902 && data?.originalError?.code !== 4902) throw e;
    const c = cadena(red);
    await proveedor.request({
      method: 'wallet_addEthereumChain',
      params: [{ chainId, chainName: red.nombre, nativeCurrency: c.nativeCurrency, rpcUrls: [red.rpc], blockExplorerUrls: [red.explorador] }],
    });
  }
  return createWalletClient({ account: conectada.cuenta, chain: cadena(red), transport: custom(proveedor) });
}

/** La persona dijo que no en su billetera (EIP-1193, codigo 4001). */
export function rechazo(e: unknown): boolean {
  for (let x = e as { code?: number; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.code === 4001) return true;
  return false;
}

/** La red propuesta: la primera que alcanza; las rapidas y baratas van primero en `REDES`. */
export const redQueAlcanza = (s: Conectada['saldos'], minimo: bigint, redes?: ClaveRed[]): ClaveRed | null =>
  (Object.keys(REDES) as ClaveRed[]).find((c) => (redes?.includes(c) ?? true) && (s[c] ?? 0n) >= minimo && (s[c] ?? 0n) > 0n) ?? null;
/** La red con mas USDC, para mostrar un saldo antes de saber cuanto se necesita. */
export const redConMas = (s: Conectada['saldos']): ClaveRed | null =>
  (Object.keys(REDES) as ClaveRed[]).reduce<ClaveRed | null>((m, c) => ((s[c] ?? 0n) > (m ? s[m] ?? 0n : 0n) ? c : m), null);

export const useOpciones = () => useSyncExternalStore(suscribir, () => opciones);
export const useConectada = () => useSyncExternalStore(suscribir, () => conectada);
