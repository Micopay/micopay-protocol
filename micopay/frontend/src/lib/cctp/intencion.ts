import { useSyncExternalStore } from 'react';
import type { Hash, Hex } from 'viem';
import { networkScopedKey } from '../../network/profile';
import type { ClaveRed } from './redes';

/**
 * Un envio desde otra red, guardado en el dispositivo ANTES de cada firma: si la
 * app se cierra a la mitad, al volver se sabe que se pidio y no se envia dos
 * veces. No guarda secretos, solo datos publicos.
 */
export type Paso =
  | 'permiso' // se pidio el permiso
  | 'autorizado' // el permiso ya esta en la red; falta pagar
  | 'firmando' // se pidio la firma del envio; puede que ya haya salido
  | 'enviado' // hay hash en la red de origen
  | 'llego'; // el USDC esta en la cuenta de destino

export interface EnvioGuardado {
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
  /** Cuando se pidio la ultima firma, si hubo reintento. */
  intento?: number;
}

/** El retiro que espera USDC: lleva el estado de la ruta /confirm para retomarlo. */
export interface Intencion extends EnvioGuardado {
  retiro: Record<string, unknown> & { merchantId: string; amountMxn: number };
}
/** El pago de un enlace. */
export interface Pago extends EnvioGuardado { cobro: Hex }

export interface Almacen<T extends EnvioGuardado> {
  leer(): T | null;
  /** Lanza si no se pudo guardar: sin registro no se debe pedir la firma. */
  guardar(i: T): void;
  borrar(): void;
  useValor(): T | null;
}

function almacen<T extends EnvioGuardado>(nombre: string): Almacen<T> {
  const clave = networkScopedKey(nombre);
  const oyentes = new Set<() => void>();
  let crudo: string | null | undefined;
  let actual: T | null = null;
  const leer = (): T | null => {
    let texto: string | null = null;
    try { texto = localStorage.getItem(clave); } catch { /* sin almacenamiento */ }
    if (texto !== crudo) {
      crudo = texto;
      try { actual = texto ? (JSON.parse(texto) as T) : null; } catch { actual = null; }
    }
    return actual;
  };
  const avisar = () => oyentes.forEach((f) => f());
  // `storage` avisa de lo que hizo otra pestana.
  const suscribir = (f: () => void) => {
    oyentes.add(f);
    window.addEventListener('storage', f);
    return () => { oyentes.delete(f); window.removeEventListener('storage', f); };
  };
  return {
    leer,
    guardar(i) { localStorage.setItem(clave, JSON.stringify(i)); avisar(); },
    borrar() { try { localStorage.removeItem(clave); } catch { /* sin almacenamiento */ } avisar(); },
    useValor: () => useSyncExternalStore(suscribir, leer),
  };
}

export const retiroPendiente = almacen<Intencion>('micopay_traer_usdc');

const pagos = new Map<string, Almacen<Pago>>();
/**
 * Un registro por enlace: un pago anterior, terminado o no, no estorba al de otro
 * enlace, y el mismo enlace no se paga dos veces.
 */
export function pagoDe(cobro: string): Almacen<Pago> {
  let a = pagos.get(cobro);
  if (!a) {
    a = almacen<Pago>(`micopay_pago_usdc_${cobro}`);
    pagos.set(cobro, a);
    // Antes habia un solo registro para todos los enlaces.
    const viejo = almacen<Pago>('micopay_pago_usdc');
    const v = viejo.leer();
    if (v?.cobro === cobro && !a.leer()) { try { a.guardar(v); viejo.borrar(); } catch { /* sin espacio: se queda donde estaba */ } }
  }
  return a;
}

/** Hay dinero en camino o por revisar: no se puede empezar otro envio. */
export const enCurso = (i: EnvioGuardado | null): boolean => i !== null && i.paso !== 'permiso' && i.paso !== 'autorizado';
