import { useSyncExternalStore } from 'react';
import type { Hash, Hex } from 'viem';
import { networkScopedKey } from '../../network/profile';
import type { ClaveRed } from './redes';

/**
 * El retiro que espera USDC de otra red. Se guarda ANTES de cada firma: si la
 * app se cierra a la mitad, al volver se sabe que se pidio y no se envia dos
 * veces. No guarda secretos, solo datos publicos.
 */
export type Paso =
  | 'permiso' // se pidio el permiso
  | 'firmando' // se pidio la firma del envio; puede que ya haya salido
  | 'enviado' // hay hash en la red de origen
  | 'llego'; // el USDC esta en la cuenta MicoPay

export interface Intencion {
  id: Hex;
  destino: string;
  red: ClaveRed;
  cuenta: `0x${string}`;
  /** Unidades de 6 decimales, como texto porque JSON no tiene bigint. */
  amount: string;
  maxFee: string;
  paso: Paso;
  desdeBloque: string;
  tx?: Hash;
  creado: number;
  /** Estado de la ruta /confirm: agente, monto y comisiones que eligio la persona. */
  retiro: Record<string, unknown> & { merchantId: string; amountMxn: number };
}

const CLAVE = networkScopedKey('micopay_traer_usdc');
const oyentes = new Set<() => void>();
let cruda: string | null | undefined;
let actual: Intencion | null = null;

export function leerIntencion(): Intencion | null {
  let texto: string | null = null;
  try { texto = localStorage.getItem(CLAVE); } catch { /* sin almacenamiento */ }
  if (texto !== cruda) {
    cruda = texto;
    try { actual = texto ? (JSON.parse(texto) as Intencion) : null; } catch { actual = null; }
  }
  return actual;
}

/** Lanza si no se pudo guardar: sin registro no se debe pedir la firma. */
export function guardarIntencion(i: Intencion): void {
  localStorage.setItem(CLAVE, JSON.stringify(i));
  oyentes.forEach((f) => f());
}

export function borrarIntencion(): void {
  try { localStorage.removeItem(CLAVE); } catch { /* sin almacenamiento */ }
  oyentes.forEach((f) => f());
}

const suscribir = (f: () => void) => { oyentes.add(f); return () => { oyentes.delete(f); }; };
export const useIntencion = (): Intencion | null => useSyncExternalStore(suscribir, leerIntencion);
/** Hay dinero en camino o por revisar: no se puede empezar otro envio. */
export const enCurso = (i: Intencion | null): boolean => i !== null && i.paso !== 'permiso';
