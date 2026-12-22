/**
 * T7 · La red de la consola es la de este proceso, no la de la petición.
 *
 * Cada backend atiende su propia consola con su propia base: mainnet en
 * admin.micopay.com.mx → api.micopay.app, testnet en su propio hostname →
 * api-testnet.micopay.app. Una petición que pida otra red no se traduce ni se
 * reenvía: se rechaza, aunque llegue directo a la API.
 *
 * - Sin `network`: la del proceso.
 * - La del proceso: se acepta.
 * - `unverified` (sin red acreditada): solo donde la ruta lo admite y solo en
 *   mainnet, que es donde quedaron esas filas.
 * - Vacía, repetida (`?network=a&network=b` llega como lista), desconocida o
 *   de la otra red: `null`, y la ruta responde 400.
 */
import { rowNetwork } from '../db/schema.js';
import type { AdminNetwork } from '../services/adminTrades.service.js';

export function processNetwork(): AdminNetwork {
  return rowNetwork();
}

export function resolveNetwork(raw: unknown, opts: { unverified?: boolean } = {}): AdminNetwork | 'unverified' | null {
  if (raw === undefined) return processNetwork();
  if (typeof raw !== 'string') return null;
  if (raw === processNetwork()) return raw as AdminNetwork;
  if (raw === 'unverified' && opts.unverified && processNetwork() === 'public') return 'unverified';
  return null;
}

/** Como `resolveNetwork`, para las rutas que no admiten `unverified`. */
export function resolveOwnNetwork(raw: unknown): AdminNetwork | null {
  return resolveNetwork(raw) as AdminNetwork | null;
}

/** Una fila se sirve si es de la red del proceso, o sin red acreditada en mainnet. */
export function servesRow(network: string | null): boolean {
  if (network === processNetwork()) return true;
  const unverified = network === null || network === 'unverified';
  return unverified && processNetwork() === 'public';
}
