import type { Hex } from 'viem';
import { IS_PUBLIC, networkScopedKey } from '../../network/profile';
import type { Cobro } from './servicio';

/**
 * El enlace de pago. La cuenta y el monto van DENTRO del enlace (despues del #,
 * que el navegador no manda al abrirlo) y se comparan con lo que dice el servicio: si
 * alguien cambia uno de los dos, la pagina de pago se detiene.
 */
export function armarEnlace(c: Cobro): string {
  const base = (import.meta.env.VITE_PAYMENT_LINK_BASE as string | undefined)?.replace(/\/$/, '')
    ?? `${window.location.origin}${window.location.pathname.replace(/\/$/, '')}`;
  return `${base}/#/pagar?${new URLSearchParams({ id: c.id, a: c.destino, m: c.neto6, de: c.usuario, ...(IS_PUBLIC ? { n: 'public' } : {}) })}`;
}

/**
 * El mismo cobro, abierto en el navegador de MetaMask. Sin `#`: el telefono puede pasar
 * antes por la pagina de MetaMask, y ahi se pierde. `web/worker.js` lo regresa a `/#/pagar`.
 * Va sin codificar y sin `https://`, como lo lee la app. La cuenta y el monto si llegan al
 * servidor por este camino.
 */
export const enlaceMetaMask = (c: Cobro): string =>
  `https://link.metamask.io/dapp/${armarEnlace(c).replace(/^https?:\/\//, '').replace('/#/pagar?', '/p?')}`;

export function leerEnlace(q: URLSearchParams): Cobro | null {
  const [id, destino, neto6, usuario] = ['id', 'a', 'm', 'de'].map((k) => q.get(k) ?? '') as [string, string, string, string];
  const ok = /^0x[0-9a-f]{32}$/.test(id) && /^G[A-Z2-7]{55}$/.test(destino) && /^\d{1,12}$/.test(neto6) && /^\w{1,40}$/.test(usuario);
  // Un enlace de una red nunca se lee en la otra.
  if ((q.get('n') ?? '') !== (IS_PUBLIC ? 'public' : '')) return null;
  return ok ? { id: id as Hex, destino, neto6, usuario } : null;
}

export const mismoCobro = (a: Cobro, b: Cobro) =>
  a.id === b.id && a.destino === b.destino && a.neto6 === b.neto6 && a.usuario === b.usuario;

/** "20", "20.5" o "20,50" a unidades de 6 decimales; null si no es un monto valido. */
export function aNeto6(texto: string): bigint | null {
  const m = /^(\d{1,5})(?:[.,](\d{1,2}))?$/.exec(texto.trim());
  if (!m) return null;
  const n = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(2, '0')) * 10_000n;
  return n >= 500_000n ? n : null;
}

const CLAVE = networkScopedKey('micopay_cobro');
export function ultimoCobro(destino: string): Cobro | null {
  try {
    const c = JSON.parse(localStorage.getItem(CLAVE) ?? 'null') as Cobro | null;
    return c?.destino === destino ? c : null;
  } catch { return null; }
}
export function recordarCobro(c: Cobro | null): void {
  try { if (c) localStorage.setItem(CLAVE, JSON.stringify(c)); else localStorage.removeItem(CLAVE); } catch { /* solo es comodidad */ }
}
