import type { SignClient } from '@walletconnect/sign-client';
import type { EIP1193Provider } from 'viem';
import { REDES, type ClaveRed } from './redes';

/**
 * WalletConnect para la billetera de ORIGEN: es la unica forma de conectarla
 * desde el APK, donde no hay extensiones. Aparte de las otras dos conexiones de
 * la app (la de Stellar y MicoPay como billetera), con su propio almacenamiento.
 */
const PROJECT_ID = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined;
export const HAY_WALLETCONNECT = Boolean(PROJECT_ID);

type Cliente = Awaited<ReturnType<typeof SignClient.init>>;
type Sesion = ReturnType<Cliente['session']['get']>;
let cliente: Promise<Cliente> | null = null;
function iniciar(): Promise<Cliente> {
  cliente ??= import('@walletconnect/sign-client')
    .then((m) => m.SignClient.init({
      projectId: PROJECT_ID as string,
      customStoragePrefix: 'micopay-origen',
      metadata: { name: 'MicoPay', description: 'MicoPay', url: (import.meta.env.VITE_WALLET_OFFICIAL_ORIGIN as string | undefined) || 'https://app.micopay.com.mx', icons: [] },
    }))
    .then((c) => {
      // Con alguien escuchando, una conexion aprobada con la pagina cerrada se completa al volver.
      c.on('session_connect', ({ session }) => alConectar?.(session));
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void despertar(c); });
      window.addEventListener('online', () => void despertar(c));
      return c;
    })
    .catch((e: unknown) => { cliente = null; throw e; });
  return cliente;
}

/**
 * Para aprobar, el celular pasa a la app de la billetera y congela esta pagina: la
 * conexion se corta sin avisar y la respuesta no llega. Al volver se abre otra vez.
 */
async function despertar(c: Cliente): Promise<void> {
  for (let i = 0; i < 4; i++) {
    try { await c.core.relayer.restartTransport(); return; } catch { await new Promise((r) => setTimeout(r, 1500)); }
  }
}

/** Si la pagina se recargo mientras tanto: hay una sesion guardada, o una por aprobar. */
const MARCA = 'micopay-origen-wc';
const ESPERA_MS = 5 * 60_000;
const marcar = (v: string | null) => { try { if (v) localStorage.setItem(MARCA, v); else localStorage.removeItem(MARCA); } catch { /* sin guardar solo no se recupera */ } };
const marca = () => { try { return localStorage.getItem(MARCA); } catch { return null; } };
let alConectar: ((s: Sesion) => void) | null = null;

export const esCelular = () => /Android|iPhone|iPad/i.test(navigator.userAgent);

export class SinRedes extends Error {}
const conCodigo = (code: number, message: string) => Object.assign(new Error(message), { code });

export interface SesionWc {
  nombre: string;
  provider: EIP1193Provider;
  /** Solo las redes que la persona aprobo en su billetera. */
  redes: ClaveRed[];
  /** Para abrir su app a mano: el navegador puede bloquear la apertura automatica. */
  app?: string;
  cerrar: () => void;
}

/** Pide la conexion; `alEnlace` recibe el codigo para mostrarlo o abrir la billetera. */
export async function conectarWc(alEnlace: (uri: string) => void, alCerrarse: () => void): Promise<SesionWc> {
  const c = await iniciar();
  alConectar = null;
  marcar(String(Date.now()));
  const { uri, approval } = await c.connect({
    // Opcionales: muchas billeteras rechazan todo si les falta una red de prueba.
    optionalNamespaces: {
      eip155: {
        chains: Object.values(REDES).map((r) => `eip155:${r.chainId}`),
        methods: ['eth_sendTransaction'],
        events: ['accountsChanged', 'chainChanged'],
      },
    },
  });
  if (uri) alEnlace(uri);
  const sesion = await approval().catch((e: { code?: number; message?: string }) => {
    marcar(null);
    // 5100: la billetera no tiene ninguna de nuestras redes (por ejemplo, sin redes de prueba).
    if (e?.code === 5100) throw new SinRedes('Redes no disponibles');
    throw e?.code === 5000 ? conCodigo(4001, 'Rechazada') : e;
  });
  return armar(c, sesion, alCerrarse);
}

/** Se quedo una conexion a medias o lista antes de recargar. */
export const hayPorRecuperar = (): boolean => HAY_WALLETCONNECT && marca() !== null;

/** La conexion que la persona ya aprobo, si la pagina se recargo. Null si no hay ninguna. */
export async function recuperarWc(alCerrarse: () => void): Promise<SesionWc | null> {
  const m = marca();
  if (!m || !HAY_WALLETCONNECT) return null;
  const c = await iniciar();
  const deEstaRed = (s: Sesion) => (s.namespaces.eip155?.accounts ?? []).some((a) => Object.values(REDES).some((r) => a.startsWith(`eip155:${r.chainId}:`)));
  const guardada = c.session.getAll().filter((s) => s.expiry * 1000 > Date.now() && deEstaRed(s)).sort((a, b) => b.expiry - a.expiry)[0];
  if (guardada) return armar(c, guardada, alCerrarse);
  const falta = Number(m) + ESPERA_MS - Date.now();
  if (!(falta > 0)) return null;
  const nueva = await new Promise<Sesion | null>((r) => { alConectar = r; setTimeout(() => r(null), falta); });
  return nueva && armar(c, nueva, alCerrarse);
}

function armar(c: Cliente, sesion: Sesion, alCerrarse: () => void): SesionWc {
  const { topic, peer } = sesion;
  marcar('lista');
  const cerrar = () => { marcar(null); void c.disconnect({ topic, reason: { code: 6000, message: 'User disconnected' } }).catch(() => {}); };

  // "eip155:84532:0xabc…": se usa una sola cuenta, la primera, y las redes donde esta.
  const cuentas = (sesion.namespaces.eip155?.accounts ?? []).map((a) => a.split(':') as [string, string, string]);
  const cuenta = cuentas[0]?.[2];
  const redes = (Object.keys(REDES) as ClaveRed[]).filter((k) =>
    cuentas.some(([, id, a]) => Number(id) === REDES[k].chainId && a.toLowerCase() === cuenta?.toLowerCase()));
  if (!cuenta || !redes.length) { cerrar(); throw new SinRedes('Ninguna de las cinco redes'); }

  const cerrada = (e: { topic: string }) => { if (e.topic === topic) { marcar(null); alCerrarse(); } };
  c.on('session_delete', cerrada);
  c.on('session_expire', cerrada);

  let chainId = REDES[redes[0]!].chainId;
  // Lo manda la billetera: solo se acepta un esquema de app, nunca codigo.
  const nativo = peer.metadata.redirect?.native ?? '';
  const app = /^(?!javascript:|data:|vbscript:)[a-z][a-z0-9+.-]*:\/\//i.test(nativo) ? nativo : undefined;
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [cuenta];
    if (method === 'eth_chainId') return `0x${chainId.toString(16)}`;
    // Aqui la red va en cada peticion; no hay que pedirle a la billetera que cambie.
    if (method === 'wallet_switchEthereumChain') {
      const pedida = Number((params as [{ chainId: string }])[0].chainId);
      if (!redes.some((k) => REDES[k].chainId === pedida)) throw conCodigo(4901, 'Red no aprobada');
      chainId = pedida;
      return null;
    }
    if (method !== 'eth_sendTransaction') throw conCodigo(4200, `No disponible: ${method}`);
    const respuesta = c.request({ topic, chainId: `eip155:${chainId}`, request: { method, params } });
    // En el celular la peticion espera en la otra app: se abre sola.
    if (app && esCelular()) window.location.href = app;
    // Solo un "no" explicito cuenta como cancelado. Un corte o un vencimiento no:
    // la transaccion pudo salir, y eso se revisa en la cadena.
    return respuesta.catch((e: { code?: number }) => { throw e?.code === 5000 ? conCodigo(4001, 'Rechazada') : e; });
  };
  return { nombre: peer.metadata.name || 'WalletConnect', provider: { request, on() {}, removeListener() {} } as unknown as EIP1193Provider, redes, app, cerrar };
}
