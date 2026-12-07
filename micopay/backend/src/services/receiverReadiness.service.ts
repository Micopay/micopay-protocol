import { config } from '../config.js';
import { AppError, UpstreamError } from '../utils/errors.js';

/**
 * Quien recibe del escrow tiene que poder recibir ANTES de que exista la operacion.
 *
 * Hallazgo del 2026-10-09 (pruebas de Raul, cuenta `Macuin`): una cuenta que no
 * existia en la red, sin XLM y sin trustline pudo crear depositos. En un
 * deposito el agente bloquea el cripto y el cliente es quien libera: si el
 * cliente no puede firmar `release` (cuenta inexistente o sin XLM para la
 * comision de red) ni recibir el activo, la operacion vence y el contrato le
 * devuelve el cripto al agente, que ya tiene el efectivo. El cliente pierde sus
 * billetes. En cash-out pasa lo mismo al reves con el agente.
 *
 * En el contrato, quien recibe y quien firma `release` es el mismo: el buyer del
 * escrow (`trade.buyer.require_auth()`). Por eso basta revisar al buyer.
 *
 * La app crea la trustline sola antes de liberar (`ensureTrustline` en
 * `frontend/src/services/api.ts`), asi que una trustline faltante no bloquea si
 * la cuenta tiene XLM para su reserva. La cuenta inexistente si bloquea: crearla
 * exige que alguien mas la fondee.
 *
 * Ensayo F2 (2026-12-06, testnet): una trustline que YA existe tambien puede
 * impedir el `release`. El `lock` pasa (solo mueve fondos del vendedor) y el
 * `release` falla en el token si la trustline del buyer esta congelada por el
 * emisor (el USDC de Circle es `auth_revocable`) o si su limite no deja
 * espacio para el monto. La app no la recrea porque ya existe.
 */

/** Reserva base de la red, en XLM (protocolo actual). */
const BASE_RESERVE_XLM = 0.5;
/**
 * Margen para la comision de `release`. Las invocaciones de Soroban cobran
 * recursos ademas de la base; el reembolso administrativo ofrece hasta 0.1 XLM
 * (`callRefundOnChain`), y aqui se usa el mismo tope.
 */
export const RELEASE_FEE_BUFFER_XLM = 0.1;

export type ReceiverReadiness =
  | { ready: true }
  | { ready: false; reason: 'account_not_found' | 'insufficient_xlm'; requiredXlm?: number; spendableXlm?: number }
  | { ready: false; reason: 'trustline_frozen' | 'trustline_limit'; assetCode: string };

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
  limit?: string;
  is_authorized?: boolean;
}

/** Monto de Horizon ("12.3456789") a stroops, sin pasar por punto flotante. */
function toStroops(amount: string | undefined): bigint {
  const [whole, frac = ''] = String(amount ?? '0').split('.');
  return BigInt(whole || '0') * 10_000_000n + BigInt((frac + '0000000').slice(0, 7));
}

/**
 * Una trustline existente puede recibir `receiveStroops` si esta autorizada y
 * su limite deja espacio. Sin monto solo se revisa la autorizacion.
 */
function trustlineProblem(b: HorizonBalance, receiveStroops?: bigint): 'trustline_frozen' | 'trustline_limit' | null {
  if (b.is_authorized === false) return 'trustline_frozen';
  if (receiveStroops !== undefined && b.limit !== undefined) {
    const room = toStroops(b.limit) - toStroops(b.balance) - toStroops(b.buying_liabilities);
    if (room < receiveStroops) return 'trustline_limit';
  }
  return null;
}

export interface HorizonAccount {
  balances: HorizonBalance[];
  subentry_count: number;
  num_sponsoring?: number;
  num_sponsored?: number;
}

/**
 * Decide con la cuenta ya leida de Horizon. Sin red, para poder probarla sola.
 *
 * La trustline se busca por codigo: el backend no conoce el emisor del activo
 * del escrow (vive en la configuracion del APK). Si hay una trustline con ese
 * codigo y es de otro emisor, la app la detecta al liberar; aqui solo se evita
 * crear operaciones que no pueden terminar por falta de cuenta o de XLM.
 */
export function evaluateReceiverAccount(
  account: HorizonAccount | null,
  assetCode: string,
  /** WP6: emisor del token del escrow. Sin el, se compara solo el codigo. */
  assetIssuer?: string,
  /** Lo que el buyer recibe en el `release`, en stroops del activo. */
  receiveStroops?: bigint,
): ReceiverReadiness {
  if (!account) return { ready: false, reason: 'account_not_found' };

  const native = account.balances.find((b) => b.asset_type === 'native');
  const balance = Number(native?.balance ?? 0);
  const sellingLiabilities = Number(native?.selling_liabilities ?? 0);
  const entries = 2 + account.subentry_count + (account.num_sponsoring ?? 0) - (account.num_sponsored ?? 0);
  const spendableXlm = balance - entries * BASE_RESERVE_XLM - sellingLiabilities;

  const code = assetCode.trim().toUpperCase();
  // Una trustline del mismo codigo pero de otro emisor no sirve: hay que crear
  // la correcta, y con ella su reserva.
  const trustlines = code === 'XLM'
    ? []
    : account.balances.filter((b) =>
      b.asset_type !== 'native'
      && b.asset_code?.toUpperCase() === code
      && (!assetIssuer || b.asset_issuer === assetIssuer));
  const needsTrustline = code !== 'XLM' && trustlines.length === 0;

  // Sin emisor configurado puede haber varias con el mismo codigo: basta con
  // que una pueda recibir. Con emisor, hay a lo mas una.
  if (trustlines.length > 0) {
    const problems = trustlines.map((b) => trustlineProblem(b, receiveStroops));
    if (problems.every((p) => p !== null)) {
      return { ready: false, reason: problems[0]!, assetCode: code };
    }
  }

  const requiredXlm = RELEASE_FEE_BUFFER_XLM + (needsTrustline ? BASE_RESERVE_XLM : 0);
  if (spendableXlm < requiredXlm) {
    return {
      ready: false,
      reason: 'insufficient_xlm',
      requiredXlm,
      spendableXlm: Math.max(0, Number(spendableXlm.toFixed(7))),
    };
  }
  return { ready: true };
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

let fetchImpl: FetchLike = (url, init) => fetch(url, init);

/** Solo para pruebas. */
export function setReceiverReadinessFetchForTests(next: FetchLike | null): void {
  fetchImpl = next ?? ((url, init) => fetch(url, init));
}

function horizonUrl(): string {
  return config.stellarNetwork === 'TESTNET'
    ? 'https://horizon-testnet.stellar.org'
    : 'https://horizon.stellar.org';
}

export class ReceiverNotReadyError extends AppError {
  constructor(public readonly readiness: Exclude<ReceiverReadiness, { ready: true }>, receiverIsCaller: boolean) {
    const asset = 'assetCode' in readiness ? readiness.assetCode : '';
    const requiredXlm = 'requiredXlm' in readiness ? readiness.requiredXlm : undefined;
    const userMessage =
      readiness.reason === 'trustline_frozen'
        ? receiverIsCaller
          ? `Tu cuenta de ${asset} esta congelada por el emisor y no puede recibir. Elige otro activo.`
          : `Este agente no puede recibir ${asset} en este momento. Elige otro agente.`
      : readiness.reason === 'trustline_limit'
        ? receiverIsCaller
          ? `El limite de ${asset} de tu billetera no alcanza para este monto. Sube el limite o elige un monto menor.`
          : `Este agente no puede recibir este monto en ${asset}. Elige otro agente.`
      : readiness.reason === 'account_not_found'
        ? receiverIsCaller
          ? 'Tu cuenta todavia no esta activa en la red. Agrega XLM a tu billetera para poder recibir.'
          : 'Este agente todavia no puede recibir pagos. Elige otro agente.'
        : receiverIsCaller
          ? `Necesitas al menos ${requiredXlm} XLM disponibles para recibir y pagar la comision de red.`
          : 'Este agente no tiene XLM suficiente para recibir el pago. Elige otro agente.';
    super(
      'RECEIVER_NOT_READY',
      userMessage,
      `Escrow buyer cannot receive: ${readiness.reason}` +
        ('requiredXlm' in readiness && readiness.requiredXlm !== undefined ? ` (spendable ${readiness.spendableXlm} XLM, required ${readiness.requiredXlm})` : ''),
      422,
    );
  }
}

/**
 * Lee la cuenta en Horizon y lanza si quien recibe no puede recibir.
 *
 * Si Horizon falla se rechaza la operacion (502): crearla sin saber si quien
 * recibe puede cobrar es justo el riesgo que esto cierra.
 */
export async function assertReceiverCanReceive(params: {
  stellarAddress: string;
  assetCode: string;
  receiverIsCaller: boolean;
  /** Lo que el buyer recibe en el `release`, en stroops del activo. */
  receiveStroops?: bigint;
}): Promise<void> {
  if (config.mockStellar) return;

  let account: HorizonAccount | null;
  try {
    const res = await fetchImpl(`${horizonUrl()}/accounts/${params.stellarAddress}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) {
      account = null;
    } else if (!res.ok) {
      throw new Error(`Horizon respondio ${res.status}`);
    } else {
      account = (await res.json()) as HorizonAccount;
    }
  } catch (err: any) {
    throw new UpstreamError(
      'RECEIVER_CHECK_FAILED',
      'No pudimos revisar la cuenta en la red. Intenta de nuevo en un momento.',
      `Horizon account lookup failed: ${err?.message ?? err}`,
    );
  }

  const issuer = config.escrowAssetIssuers[params.assetCode.trim().toUpperCase()];
  const readiness = evaluateReceiverAccount(account, params.assetCode, issuer, params.receiveStroops);
  if (!readiness.ready) throw new ReceiverNotReadyError(readiness, params.receiverIsCaller);
}
