/**
 * WP1a del plan de correcciones del escrow (2026-10-29): al arrancar, cada
 * contrato configurado debe existir en la red de `STELLAR_NETWORK`.
 *
 * Un contrato de otra red (por ejemplo, un ID de mainnet con
 * STELLAR_NETWORK=TESTNET) no falla al configurarse: falla en la primera
 * operacion, con fondos de por medio. El ID de un contrato depende de la red,
 * asi que un ID de otra red no existe en esta.
 *
 * Solo una respuesta definitiva detiene el arranque (RPC de otra red o
 * instancia inexistente). Si el RPC no responde, se registra y se sigue: una
 * caida del RPC no debe dejar al backend en un ciclo de reinicios.
 *
 * Fase 2 de testnet: con `ESCROW_NETWORK_CHECK_STRICT=true` (el backend de
 * testnet) el RPC caído se reintenta y, si sigue sin responder, el arranque
 * se detiene. Ese proceso corre al lado de mainnet y no tiene que servir a
 * cualquier precio; sin acreditar su red no debe escribir ni firmar.
 */
import { config } from '../config.js';
import { rpcRead } from '../lib/stellarRpc.js';

class WrongNetworkError extends Error {}

interface CheckLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/** Contratos que el backend puede llamar: por activo, legacy y los de decline. */
export function configuredEscrowContracts(): string[] {
  const ids = [
    ...Object.values(config.escrowContracts),
    config.escrowLegacyContractId,
    ...config.escrowDeclineContractIds,
    ...config.escrowPaidReportContractIds,
  ].filter((id): id is string => Boolean(id));
  return [...new Set(ids)];
}

export async function assertEscrowContractsOnNetwork(
  log: CheckLog,
  opts: { strict?: boolean; retryDelaysMs?: number[] } = {},
): Promise<void> {
  if (config.mockStellar) return;
  const strict = opts.strict ?? config.escrowNetworkCheckStrict;
  const delays = strict ? (opts.retryDelaysMs ?? [2000, 5000, 10000]) : [];

  const { Contract, Networks, xdr } = await import('@stellar/stellar-sdk');
  const expectedPassphrase = config.stellarNetwork === 'TESTNET' ? Networks.TESTNET : Networks.PUBLIC;
  const contracts = configuredEscrowContracts();
  const keys = contracts.map((id) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Contract(id).address().toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
  })));

  let found: Set<string> | null = null;
  for (let attempt = 0; found === null; attempt++) {
    try {
      // La passphrase se compara apenas llega, aunque después falle la otra lectura.
      const passphrase = (await rpcRead(config.stellarRpcUrl, (s) => s.getNetwork())).passphrase;
      if (passphrase !== expectedPassphrase) {
        throw new WrongNetworkError(
          `STELLAR_RPC_URL serves "${passphrase}", but STELLAR_NETWORK=${config.stellarNetwork} expects "${expectedPassphrase}".`,
        );
      }
      const res = await rpcRead(config.stellarRpcUrl, (s) => s.getLedgerEntries(...keys));
      found = new Set(res.entries.map((e) => e.key.toXDR('base64')));
    } catch (err) {
      if (err instanceof WrongNetworkError) throw err;
      if (attempt < delays.length) {
        log.warn({ err, category: 'escrow-network-check', attempt: attempt + 1 }, '[escrow] RPC did not answer; retrying');
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      if (strict) {
        throw new Error(`Could not verify ${config.stellarNetwork} escrow contracts: RPC did not answer. Refusing to start.`);
      }
      log.warn(
        { err, category: 'escrow-network-check' },
        '[escrow] Could not verify escrow contracts against the network; continuing',
      );
      return;
    }
  }

  const missing = contracts.filter((_, i) => !found.has(keys[i].toXDR('base64')));
  if (missing.length > 0) {
    throw new Error(
      `Escrow contracts not found on ${config.stellarNetwork}: ${missing.join(', ')}. ` +
      'Check ESCROW_CONTRACTS, ESCROW_LEGACY_CONTRACT_ID and ESCROW_DECLINE_CONTRACT_IDS.',
    );
  }

  log.info(
    { category: 'escrow-network-check', network: config.stellarNetwork, contracts },
    '[escrow] Escrow contracts verified on network',
  );
}
