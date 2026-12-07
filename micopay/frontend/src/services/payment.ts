import { noKeyMessage } from '../lib/signer/mode';
import { Keypair, Transaction, TransactionBuilder, Operation, Memo, Networks, Asset, Horizon } from '@stellar/stellar-sdk';
import { getPublicKey, signTransactionXdr } from '../lib/keystore';
import { getAsset } from '../constants/assets';
import { buildTxUrl } from '../utils/stellarExplorer';
import i18n from '../i18n';

const tr = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

const HORIZON_URL = import.meta.env.VITE_HORIZON_URL || 'https://horizon-testnet.stellar.org';
const NETWORK_PASSPHRASE = import.meta.env.VITE_NETWORK_PASSPHRASE || Networks.TESTNET;

const server = new Horizon.Server(HORIZON_URL);

export interface SendResult {
  hash: string;
  explorerUrl: string;
}

/** Typed payment failure with a user-facing Spanish message. */
export class PaymentError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'PaymentError';
  }
}

export function isValidStellarAddress(addr: string): boolean {
  try {
    Keypair.fromPublicKey(addr.trim());
    return true;
  } catch {
    return false;
  }
}

/** Busqueda de una transaccion enviada sin respuesta clara. Mutable solo para pruebas. */
export const submitConfirmation = { polls: 30, intervalMs: 1000 };

/**
 * Envia la transaccion y devuelve su hash.
 *
 * Si Stellar la rechaza con codigos (sin fondos, sin trustline...), se relanza
 * ese error tal cual. Si no hay codigos (tiempo de espera de Horizon, red), la
 * transaccion pudo entrar igual: el 2026-12-07 un pago de la web con Lobstr
 * entro en cadena mientras la app decia "Revisa tu conexion", y volver a
 * enviarlo habria pagado dos veces. Por eso se busca por su hash antes de
 * decir nada; si no aparece, el error es PENDING, no un fallo.
 */
async function submitAndConfirm(signedTx: Transaction, pendingMessage: string): Promise<string> {
  try {
    return (await server.submitTransaction(signedTx)).hash;
  } catch (e: any) {
    if (e?.response?.data?.extras?.result_codes) throw e;
    const hash = signedTx.hash().toString('hex');
    for (let i = 0; i < submitConfirmation.polls; i++) {
      await new Promise((r) => setTimeout(r, submitConfirmation.intervalMs));
      let found: { successful: boolean } | null = null;
      try {
        found = await server.transactions().transaction(hash).call();
      } catch {
        continue; // 404 = todavia no entra; error de red = seguir buscando
      }
      if (found.successful) return hash;
      throw e;
    }
    throw new PaymentError('PENDING', pendingMessage);
  }
}

function toAsset(code: string): Asset {
  const def = getAsset(code);
  if (!def) throw new PaymentError('ASSET_UNKNOWN', tr('paymentErrors.assetUnknown', { code }));
  if (def.native) return Asset.native();
  if (!def.issuer) throw new PaymentError('ASSET_NO_ISSUER', tr('paymentErrors.assetNoIssuer', { code }));
  return new Asset(def.code, def.issuer);
}

/**
 * Returns true if the device's account already holds a trustline (and is
 * funded on-chain) for the given asset code. Native XLM is always trusted.
 */
export async function hasTrustline(assetCode: string): Promise<boolean> {
  if (assetCode.toUpperCase() === 'XLM') return true;
  // Consulta de solo lectura: basta la clave PUBLICA. Antes sacaba la secreta
  // solo para derivarla, lo que ademas obligaria a pedir huella para mirar un
  // saldo si la compuerta estuviera aqui.
  const publicKey = await getPublicKey();
  if (!publicKey) throw new PaymentError('NO_KEY', noKeyMessage());

  let account;
  try {
    account = await server.loadAccount(publicKey);
  } catch {
    return false; // account not yet funded on-chain
  }
  const asset = toAsset(assetCode);
  return account.balances.some(
    (b: any) => b.asset_code === asset.code && b.asset_issuer === asset.issuer,
  );
}

/**
 * Build, sign (with the device key) and submit a ChangeTrust operation so
 * the device's account can hold the given asset. Required once per asset
 * before it can send/receive it (e.g. before participating in a USDC escrow).
 * The private key never leaves the device.
 */
export async function ensureTrustline(assetCode: string): Promise<SendResult | null> {
  if (await hasTrustline(assetCode)) return null;

  const publicKey = await getPublicKey();
  if (!publicKey) throw new PaymentError('NO_KEY', noKeyMessage());
  const asset = toAsset(assetCode);

  let account;
  try {
    account = await server.loadAccount(publicKey);
  } catch {
    throw new PaymentError('ACCOUNT_NOT_FOUND', tr('paymentErrors.accountNotActivatedXlm'));
  }

  const unsignedTx = new TransactionBuilder(account, {
    fee: '10000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(120)
    .build();
  const signedTx = TransactionBuilder.fromXDR(
    await signTransactionXdr(unsignedTx.toXDR(), NETWORK_PASSPHRASE, 'payment'),
    NETWORK_PASSPHRASE,
  );
  if (!(signedTx instanceof Transaction)) throw new PaymentError('INVALID_TX', tr('paymentErrors.invalidTx'));

  try {
    const hash = await submitAndConfirm(signedTx, tr('paymentErrors.trustlinePending', { code: assetCode }));
    return { hash, explorerUrl: buildTxUrl(hash) };
  } catch (e: any) {
    if (e instanceof PaymentError) throw e;
    const codes = e?.response?.data?.extras?.result_codes;
    if (codes?.transaction === 'tx_insufficient_balance') {
      throw new PaymentError('UNDERFUNDED', tr('paymentErrors.trustlineReserve'));
    }
    throw new PaymentError('TRUSTLINE_FAILED', tr('paymentErrors.trustlineFailed', { code: assetCode }));
  }
}

/**
 * Build, sign (with the device key) and submit a classic Stellar payment.
 * The private key never leaves the device.
 */
export async function sendPayment(params: {
  destination: string;
  assetCode: string;
  amount: string;
  memo?: string;
}): Promise<SendResult> {
  const destination = params.destination.trim();
  if (!isValidStellarAddress(destination)) {
    throw new PaymentError('BAD_DESTINATION', tr('paymentErrors.badDestination'));
  }

  const amountNum = parseFloat(params.amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    throw new PaymentError('BAD_AMOUNT', tr('paymentErrors.badAmount'));
  }

  const publicKey = await getPublicKey();
  if (!publicKey) throw new PaymentError('NO_KEY', noKeyMessage());

  if (destination === publicKey) {
    throw new PaymentError('SELF', tr('paymentErrors.self'));
  }

  const asset = toAsset(params.assetCode);

  let account;
  try {
    account = await server.loadAccount(publicKey);
  } catch {
    throw new PaymentError('ACCOUNT_NOT_FOUND', tr('paymentErrors.accountNotActivated'));
  }

  const builder = new TransactionBuilder(account, {
    fee: '10000',
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.payment({ destination, asset, amount: amountNum.toFixed(7) }),
    )
    .setTimeout(120);

  if (params.memo && params.memo.trim()) {
    builder.addMemo(Memo.text(params.memo.trim().slice(0, 28)));
  }

  const unsignedTx = builder.build();
  const signedTx = TransactionBuilder.fromXDR(
    await signTransactionXdr(unsignedTx.toXDR(), NETWORK_PASSPHRASE, 'payment'),
    NETWORK_PASSPHRASE,
  );
  if (!(signedTx instanceof Transaction)) throw new PaymentError('INVALID_TX', tr('paymentErrors.invalidTx'));

  try {
    const hash = await submitAndConfirm(signedTx, tr('paymentErrors.pending'));
    return {
      hash,
      explorerUrl: buildTxUrl(hash),
    };
  } catch (e: any) {
    if (e instanceof PaymentError) throw e;
    const codes = e?.response?.data?.extras?.result_codes;
    const op = codes?.operations?.[0];
    if (op === 'op_no_trust') {
      throw new PaymentError('NO_TRUST', tr('paymentErrors.noTrust', { code: params.assetCode }));
    }
    if (op === 'op_no_destination') {
      throw new PaymentError('NO_DEST', tr('paymentErrors.noDest'));
    }
    if (op === 'op_underfunded' || codes?.transaction === 'tx_insufficient_balance') {
      throw new PaymentError('UNDERFUNDED', tr('paymentErrors.underfunded'));
    }
    throw new PaymentError('SUBMIT_FAILED', tr('paymentErrors.submitFailed'));
  }
}
