import { useSyncExternalStore } from 'react';
import { createWalletClient, custom, erc20Abi, getAddress, numberToHex, type EIP1193Provider, type WalletClient } from 'viem';
import { REDES, type ClaveRed, type Red } from './redes';
import { cadena, cliente, gasAlcanza } from './quema';
import i18n from '../../i18n';
import type { SesionWc } from './walletConnectEvm';

/**
 * La billetera de ORIGEN (MetaMask u otra), aparte de la de Stellar. Solo se
 * usa para leer el saldo y pedir dos firmas; desconectarla no toca la sesion
 * de MicoPay.
 */
interface Detalle { info: { uuid: string; name: string; icon: string; rdns: string }; provider: EIP1193Provider }
export interface Opcion { uuid: string; nombre: string; icono: string }
export interface Conectada { nombre: string; cuenta: `0x${string}`; saldos: Partial<Record<ClaveRed, bigint>>; /** Redes que todavia no contestan. */ pendientes?: ClaveRed[]; /** Si alcanza el gas para las dos firmas; sin dato, no se sabe. */ gas?: Partial<Record<ClaveRed, boolean>>; /** Si la billetera solo aprobo algunas. */ redes?: ClaveRed[]; /** Enlace que abre su app, si vino del celular. */ app?: string }

const detectadas = new Map<string, Detalle>();
let opciones: Opcion[] = [];
let conectada: Conectada | null = null;
let proveedor: EIP1193Provider | null = null;
let cerrarSesion: (() => void) | null = null;
const oyentes = new Set<() => void>();
const avisar = () => oyentes.forEach((f) => f());
const suscribir = (f: () => void) => { oyentes.add(f); return () => { oyentes.delete(f); }; };

const INYECTADA = 'window.ethereum';
function agregar(d: Detalle): void {
  detectadas.set(d.info.uuid, d);
  opciones = [...detectadas.values()].map(({ info }) => ({ uuid: info.uuid, nombre: info.name, icono: info.icon }));
  avisar();
}
let buscando = false;
/** EIP-6963: cada extension se anuncia sola, asi no se pelean por `window.ethereum`. */
export function buscarBilleteras(): void {
  if (!buscando) {
    buscando = true;
    window.addEventListener('eip6963:announceProvider', (e) => {
      const d = (e as CustomEvent<Detalle>).detail;
      if (!d?.info?.uuid || detectadas.has(d.info.uuid)) return;
      detectadas.delete(INYECTADA);
      agregar(d);
    });
    // Algunos navegadores de billeteras solo ponen `window.ethereum`.
    setTimeout(() => {
      const e = (window as { ethereum?: EIP1193Provider & { isMetaMask?: boolean } }).ethereum;
      if (e?.request && !detectadas.size) agregar({ info: { uuid: INYECTADA, name: e.isMetaMask ? 'MetaMask' : i18n.t('otraRed.yourWallet'), icon: '', rdns: '' }, provider: e });
    }, 250);
  }
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

const CLAVES = Object.keys(REDES) as ClaveRed[];
/** Una red lenta no debe dejar a la persona esperando. */
const aTiempo = <R>(p: Promise<R>): Promise<R> => Promise.race([p, new Promise<never>((_, no) => { setTimeout(() => no(new Error('tarde')), 8000); })]);

/** Cada red aparece en cuanto contesta. La que no contesta queda sin saldo (no en cero). */
async function leerSaldos(cuenta: `0x${string}`): Promise<void> {
  const poner = (c: ClaveRed, saldo?: bigint, gas?: boolean) => {
    if (conectada?.cuenta !== cuenta) return;
    conectada = {
      ...conectada, pendientes: conectada.pendientes?.filter((x) => x !== c),
      saldos: saldo === undefined ? conectada.saldos : { ...conectada.saldos, [c]: saldo },
      gas: gas === undefined ? conectada.gas : { ...conectada.gas, [c]: gas },
    };
    avisar();
  };
  await Promise.all(CLAVES.map(async (c) => {
    const pub = cliente(REDES[c]);
    const [saldo, gas] = await Promise.allSettled([
      aTiempo(pub.readContract({ address: REDES[c].usdc, abi: erc20Abi, functionName: 'balanceOf', args: [cuenta] })),
      aTiempo(gasAlcanza(REDES[c], cuenta, pub)),
    ]);
    poner(c, saldo.status === 'fulfilled' ? saldo.value : undefined, gas.status === 'fulfilled' ? gas.value : undefined);
  }));
}
/** Conectada se muestra ya; los saldos llegan despues. */
function mostrar(c: Pick<Conectada, 'nombre' | 'cuenta' | 'redes' | 'app'>): void {
  conectada = { ...c, saldos: {}, pendientes: CLAVES };
  avisar();
  void leerSaldos(c.cuenta);
}

export async function conectar(uuid: string): Promise<void> {
  const d = detectadas.get(uuid);
  if (!d) throw new Error('Billetera no encontrada');
  const cuentas = await d.provider.request({ method: 'eth_requestAccounts' });
  const cuenta = getAddress(cuentas[0]!);
  proveedor = d.provider;
  // Si cambia de cuenta en la extension, lo que se mostraba ya no es cierto.
  (d.provider as { on?: (e: string, f: (c: string[]) => void) => void }).on?.('accountsChanged', (c) => {
    if (proveedor === d.provider && c[0]?.toLowerCase() !== conectada?.cuenta.toLowerCase()) desconectar();
  });
  mostrar({ nombre: d.info.name, cuenta });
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
  proveedor = s.provider;
  cerrarSesion = s.cerrar;
  // Se leen todas las redes, no solo las aprobadas: asi se le puede decir cual le falta activar.
  mostrar({ nombre: s.nombre, cuenta: direccion, redes: s.redes, app: s.app });
}

export async function refrescarSaldos(): Promise<void> {
  if (conectada) await leerSaldos(conectada.cuenta);
}

function olvidar(): void { conectada = null; proveedor = null; cerrarSesion = null; avisar(); }
export function desconectar(): void { cerrarSesion?.(); olvidar(); }

export class OtraCuenta extends Error {}
/** Cliente para firmar, ya puesto en la red pedida; la agrega si la billetera no la tiene. */
export async function firmarEn(red: Red): Promise<WalletClient> {
  if (!proveedor || !conectada) throw new Error('Sin billetera conectada');
  const chainId = numberToHex(red.chainId);
  // No todas avisan al cambiar de cuenta: pagar con otra perderia el rastro del envio.
  const [activa] = await proveedor.request({ method: 'eth_accounts' });
  if (activa?.toLowerCase() !== conectada.cuenta.toLowerCase()) { desconectar(); throw new OtraCuenta('Cambio la cuenta'); }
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

/** La primera con saldo suficiente, aunque la billetera no la haya compartido. */
export const redQueAlcanza = (s: Conectada['saldos'], minimo: bigint, redes?: ClaveRed[]): ClaveRed | null =>
  (Object.keys(REDES) as ClaveRed[]).find((c) => (redes?.includes(c) ?? true) && (s[c] ?? 0n) >= minimo && (s[c] ?? 0n) > 0n) ?? null;
/** La red con mas USDC, para mostrar un saldo antes de saber cuanto se necesita. */
export const redConMas = (s: Conectada['saldos']): ClaveRed | null =>
  (Object.keys(REDES) as ClaveRed[]).reduce<ClaveRed | null>((m, c) => ((s[c] ?? 0n) > (m ? s[m] ?? 0n : 0n) ? c : m), null);

export const useOpciones = () => useSyncExternalStore(suscribir, () => opciones);
export const useConectada = () => useSyncExternalStore(suscribir, () => conectada);
