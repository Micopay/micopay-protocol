import { Networks } from '@stellar/stellar-sdk';
import catalogFile from '../../escrow-contracts.json';
import {
  EscrowCatalogError,
  networkForPassphrase,
  parseEscrowCatalog,
  type EscrowCatalogEntry,
  type EscrowNetwork,
} from './escrowCatalogCore';

export type { EscrowCatalogEntry, EscrowNetwork } from './escrowCatalogCore';

/**
 * Los escrows que ESTE build acepta firmar (P1 de la lista fija).
 *
 * La lista vive en `frontend/escrow-contracts.json`, la misma que lee Gradle
 * para el firmador nativo. Solo cambia con un PR. En testnet,
 * `VITE_ESCROW_CATALOG_EXTRA` (un arreglo JSON con la ficha completa) agrega
 * contratos de ensayo; en PUBLIC se ignora (decision L2).
 */

/** La passphrase fijada en el build, no la que mande el backend. */
export function configuredNetworkPassphrase(): string {
  if (import.meta.env.VITE_NETWORK_PASSPHRASE) return import.meta.env.VITE_NETWORK_PASSPHRASE;
  const network = (import.meta.env.VITE_STELLAR_NETWORK || 'TESTNET').toUpperCase();
  return network === 'PUBLIC' || network === 'MAINNET' ? Networks.PUBLIC : Networks.TESTNET;
}

function readExtra(network: EscrowNetwork): unknown[] {
  const raw = import.meta.env.VITE_ESCROW_CATALOG_EXTRA as string | undefined;
  if (!raw) return [];
  if (network === 'PUBLIC') {
    console.warn('[escrow] VITE_ESCROW_CATALOG_EXTRA se ignora en PUBLIC');
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new EscrowCatalogError('VITE_ESCROW_CATALOG_EXTRA no es un arreglo');
  return parsed;
}

export const ESCROW_NETWORK: EscrowNetwork = networkForPassphrase(configuredNetworkPassphrase());

export const ESCROW_CATALOG: readonly EscrowCatalogEntry[] = Object.freeze(
  parseEscrowCatalog(catalogFile, ESCROW_NETWORK, readExtra(ESCROW_NETWORK)),
);

export function findEscrowEntry(
  contractId: string,
  catalog: readonly EscrowCatalogEntry[] = ESCROW_CATALOG,
): EscrowCatalogEntry | undefined {
  return catalog.find((e) => e.contract === contractId);
}

/** El contrato que crea operaciones nuevas de ese activo en esta red, si hay. */
export function creatingEscrowFor(
  asset: string,
  catalog: readonly EscrowCatalogEntry[] = ESCROW_CATALOG,
): EscrowCatalogEntry | undefined {
  const code = asset.trim().toUpperCase();
  return catalog.find((e) => e.create && e.asset === code);
}
