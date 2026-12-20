import { Asset, Networks, StrKey } from '@stellar/stellar-sdk';

/**
 * Nucleo del catalogo de escrows (`frontend/escrow-contracts.json`), sin
 * `import.meta.env` ni i18n: lo usan la app, las pruebas y `vite.config.ts`
 * (que detiene el build si el catalogo de la red no es valido).
 *
 * Cada entrada fija red + activo + emisor + SAC + contrato. La app compara esa
 * asociacion con el activo que eligio la persona, nunca con lo que diga el
 * backend: un contrato puede ser nuestro y aun asi ser del activo equivocado.
 */

export type EscrowNetwork = 'PUBLIC' | 'TESTNET';

export interface EscrowCatalogEntry {
  contract: string;
  /** Codigo en mayusculas, como `trades.asset_code`. */
  asset: string;
  /** Emisor del activo; null para XLM nativo. */
  issuer: string | null;
  /** Stellar Asset Contract del activo en esta red. */
  sac: string;
  /** true: acepta operaciones nuevas (`lock`); false: solo cierra las que existen. */
  create: boolean;
}

export class EscrowCatalogError extends Error {
  constructor(detail: string) {
    super(`Catalogo de escrows invalido: ${detail}`);
    this.name = 'EscrowCatalogError';
  }
}

export function networkPassphraseFor(network: EscrowNetwork): string {
  return network === 'PUBLIC' ? Networks.PUBLIC : Networks.TESTNET;
}

export function networkForPassphrase(passphrase: string): EscrowNetwork {
  if (passphrase === Networks.PUBLIC) return 'PUBLIC';
  if (passphrase === Networks.TESTNET) return 'TESTNET';
  throw new EscrowCatalogError(`red desconocida (${passphrase})`);
}

/** El SAC que corresponde al activo en la red; asi se detecta un SAC cruzado. */
export function expectedSac(asset: string, issuer: string | null, network: EscrowNetwork): string {
  const token = asset === 'XLM' && issuer === null ? Asset.native() : new Asset(asset, issuer ?? '');
  return token.contractId(networkPassphraseFor(network));
}

function parseEntry(raw: unknown, network: EscrowNetwork, where: string): EscrowCatalogEntry {
  if (!raw || typeof raw !== 'object') throw new EscrowCatalogError(`${where}: no es un objeto`);
  const r = raw as Record<string, unknown>;
  const { contract, asset, issuer, sac, create } = r;
  if (typeof contract !== 'string' || !StrKey.isValidContract(contract)) {
    throw new EscrowCatalogError(`${where}: contrato invalido`);
  }
  if (typeof asset !== 'string' || !/^[A-Z0-9]{1,12}$/.test(asset)) {
    throw new EscrowCatalogError(`${where}: activo invalido`);
  }
  if (asset === 'XLM' ? issuer !== null : typeof issuer !== 'string' || !StrKey.isValidEd25519PublicKey(issuer)) {
    throw new EscrowCatalogError(`${where}: emisor invalido para ${asset}`);
  }
  if (typeof sac !== 'string' || !StrKey.isValidContract(sac)) {
    throw new EscrowCatalogError(`${where}: SAC invalido`);
  }
  if (sac !== expectedSac(asset, issuer as string | null, network)) {
    throw new EscrowCatalogError(`${where}: el SAC no corresponde a ${asset} en ${network}`);
  }
  if (typeof create !== 'boolean') throw new EscrowCatalogError(`${where}: falta create`);
  return { contract, asset, issuer: issuer as string | null, sac, create };
}

/**
 * Lee la lista de una red y la valida entera: una entrada mala tumba el
 * arranque o el build, no se ignora. `extra` son los agregados de testnet (L2);
 * en PUBLIC no se aceptan y quien llama decide como avisarlo.
 */
export function parseEscrowCatalog(
  file: unknown,
  network: EscrowNetwork,
  extra: readonly unknown[] = [],
): EscrowCatalogEntry[] {
  if (!file || typeof file !== 'object') throw new EscrowCatalogError('el archivo no es un objeto');
  const list = (file as Record<string, unknown>)[network];
  if (!Array.isArray(list)) throw new EscrowCatalogError(`falta la lista ${network}`);
  if (network === 'PUBLIC' && extra.length > 0) {
    throw new EscrowCatalogError('en PUBLIC no se agregan contratos fuera del archivo');
  }
  const base = list.map((raw, i) => parseEntry(raw, network, `${network}[${i}]`));
  const added = extra.map((raw, i) => parseEntry(raw, network, `${network}+extra[${i}]`));
  // Un ensayo en testnet agrega su contrato recien desplegado para crear
  // operaciones: el del archivo del mismo activo pasa a solo cerrar.
  const addedCreators = new Set(added.filter((e) => e.create).map((e) => e.asset));
  const entries = [
    ...base.map((e) => (e.create && addedCreators.has(e.asset) ? { ...e, create: false } : e)),
    ...added,
  ];
  if (entries.length === 0) throw new EscrowCatalogError(`la lista ${network} esta vacia`);

  const seen = new Set<string>();
  const creators = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.contract)) throw new EscrowCatalogError(`contrato repetido ${e.contract}`);
    seen.add(e.contract);
    if (e.create) {
      if (creators.has(e.asset)) throw new EscrowCatalogError(`dos contratos crean ${e.asset}`);
      creators.add(e.asset);
    }
  }
  return entries;
}
