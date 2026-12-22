/**
 * B6 (micopay-admin#16): veredicto de preparacion de un agente para la consola.
 *
 * El veredicto se da por red, activo (codigo + emisor) y flujo:
 * - cashout (retiro): el cliente bloquea y el agente RECIBE del escrow.
 * - deposit (deposito): el agente BLOQUEA el activo en el escrow.
 *
 * Reglas (issue #16):
 * - Nada dice «Listo» si la cuenta esta borrada, suspendida o bloqueada, o si
 *   `provider_status` no es `active`.
 * - Ni si ya no cumple el alta (T14): nivel de KYC vigente, zona y terminos,
 *   con la misma regla que el alta (providerRequirements.ts). Un agente activo
 *   cuya verificacion vencio no puede operar aunque su wallet este lista.
 * - Horizon caido → «No verificable», nunca «Listo».
 * - Activo que no es XLM sin emisor → «No verificable»: el codigo solo no
 *   distingue la trustline correcta de la de otro emisor.
 * - Se devuelven las cifras: XLM total, gastable y requerido; saldo del activo.
 * - Trustline del emisor exacto y `is_authorized`.
 * - Para bloquear: saldo gastable contra importe + comision. XLM nativo no
 *   necesita trustline.
 * - `action`: lo que el agente debe hacer en SU wallet. Lo que resuelve soporte
 *   (cuenta bloqueada, alta pendiente) no es una accion del agente.
 *
 * La forma de la respuesta es `AgentReadiness` de micopay-admin (src/api/types.ts).
 */
import { RELEASE_FEE_BUFFER_XLM, type HorizonAccount } from './receiverReadiness.service.js';
import { REQUIRED_PROVIDER_KYC_LEVEL, providerChecklist, type ProviderFacts } from './providerRequirements.js';

const BASE_RESERVE_XLM = 0.5;
/** Comision de red de `lock` (mismo tope que `release`). */
const LOCK_FEE_BUFFER_XLM = RELEASE_FEE_BUFFER_XLM;

export type Network = 'public' | 'testnet';
export type Flow = 'deposit' | 'cashout';
export type Verdict = 'ready' | 'blocked' | 'unverifiable';

export interface ReadinessCheck {
  key: string;
  label: string;
  ok: boolean | null;
  detail: string | null;
}

export interface AgentReadiness {
  network: Network;
  verdict: Verdict;
  headline: string;
  perFlow: Record<Flow, { verdict: Verdict; reason: string | null }>;
  checks: ReadinessCheck[];
  action: string | null;
  xlm: { balance: string | null; spendable: string | null; required: string | null };
  /** Saldo gastable del activo (para XLM, el mismo gastable de XLM). */
  asset: { code: string; issuer: string | null; spendable: string | null };
  checkedAt: string | null;
}

export interface AgentAccountState {
  deleted: boolean;
  suspended: boolean;
  banned: boolean;
  /** `users.provider_status`. */
  providerStatus: string;
  /** Lo que exige el alta, leido de la base: nivel vigente, zona y terminos. */
  enrollment: ProviderFacts;
}

interface HorizonBalanceExt {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  selling_liabilities?: string;
  is_authorized?: boolean;
}

export interface EvaluateInput {
  network: Network;
  asset: { code: string; issuer: string | null };
  account: AgentAccountState;
  /** Cuenta leida de Horizon; `null` = no existe (404); `'error'` = no se pudo leer. */
  horizon: HorizonAccount | null | 'error';
  /**
   * Importe + comision que el agente tendria que bloquear en un deposito, en
   * unidades del activo. Sin el, el deposito exige saldo > 0 y lo dice.
   */
  lockAmount?: number;
  checkedAt: Date;
}

const fmt = (n: number) => Math.max(0, n).toFixed(7);

function statusBlock(a: AgentAccountState): string | null {
  if (a.deleted) return 'Cuenta borrada';
  if (a.banned) return 'Cuenta bloqueada';
  if (a.suspended) return 'Cuenta suspendida';
  if (a.providerStatus !== 'active') return 'No es agente activo';
  return null;
}

/** Lo que falta del alta, en palabras de soporte (la lista del alta le habla al agente). */
function enrollmentGaps(a: AgentAccountState): { kyc: string | null; profile: string | null } {
  const missing = new Set(providerChecklist(a.enrollment).filter((i) => !i.done).map((i) => i.key));
  const level = a.enrollment.effectiveKycLevel;
  const kyc = !missing.has('kyc') ? null
    : level > 0 ? `Nivel vigente ${level}; se exige ${REQUIRED_PROVIDER_KYC_LEVEL}`
    : `Sin verificación de identidad vigente; se exige nivel ${REQUIRED_PROVIDER_KYC_LEVEL}`;
  const parts = [missing.has('location') ? 'Falta la zona' : null, missing.has('limits') ? 'Faltan los términos' : null]
    .filter((x): x is string => x !== null);
  return { kyc, profile: parts.length ? parts.join('; ') : null };
}

/** El primer motivo que impide operar por la cuenta o el alta; `null` si no hay. */
function accountBlock(a: AgentAccountState): string | null {
  const status = statusBlock(a);
  if (status) return status;
  const gaps = enrollmentGaps(a);
  if (gaps.kyc) return 'Identidad sin verificar o vencida';
  if (gaps.profile) return 'Alta incompleta';
  return null;
}

function micopayChecks(a: AgentAccountState): ReadinessCheck[] {
  const status = statusBlock(a);
  const gaps = enrollmentGaps(a);
  return [
    { key: 'micopay', label: 'Cuenta y alta en MicoPay', ok: status === null, detail: status },
    { key: 'kyc', label: `Identidad vigente (nivel ${REQUIRED_PROVIDER_KYC_LEVEL})`, ok: gaps.kyc === null, detail: gaps.kyc },
    { key: 'profile', label: 'Zona y términos de agente', ok: gaps.profile === null, detail: gaps.profile },
  ];
}

export function evaluateAgentReadiness(input: EvaluateInput): AgentReadiness {
  const code = input.asset.code.trim().toUpperCase();
  const isNative = code === 'XLM';
  const issuer = isNative ? null : input.asset.issuer;
  const assetLabel = isNative ? 'XLM' : code;
  const block = accountBlock(input.account);
  const accountChecks = micopayChecks(input.account);

  // ── Horizon no respondio, o falta el emisor del activo ──────────────────
  // Sin emisor no se puede saber si la trustline es la correcta: un activo con
  // el mismo codigo de otro emisor no sirve. Nunca «Listo» sin comprobarlo.
  const horizonDown = input.horizon === 'error';
  const issuerMissing = !isNative && !issuer;
  if (input.horizon === 'error' || issuerMissing) {
    const unknown = horizonDown ? 'Stellar no respondió' : `Falta el emisor de ${assetLabel}`;
    const v: Verdict = block ? 'blocked' : 'unverifiable';
    const reason = block ?? unknown;
    return {
      network: input.network,
      verdict: v,
      headline: block ?? 'No verificable',
      perFlow: { cashout: { verdict: v, reason }, deposit: { verdict: v, reason } },
      checks: [
        ...accountChecks,
        { key: 'account', label: 'Cuenta activa en la red', ok: null, detail: horizonDown ? 'Stellar no respondió' : null },
        { key: 'xlm', label: 'XLM para comisiones', ok: null, detail: null },
        ...(isNative ? [] : [
          { key: 'trustline', label: `${assetLabel} activado (emisor correcto)`, ok: null, detail: issuerMissing ? unknown : null },
          { key: 'authorized', label: 'Autorizado por el emisor', ok: null, detail: null },
        ]),
        { key: 'asset_balance', label: `Saldo de ${assetLabel} para depósitos`, ok: null, detail: null },
      ],
      action: null,
      xlm: { balance: null, spendable: null, required: null },
      asset: { code, issuer, spendable: null },
      checkedAt: null,
    };
  }

  // ── La cuenta no existe en la red ───────────────────────────────────────
  if (input.horizon === null) {
    const reason = block ?? 'La cuenta no existe en la red';
    return {
      network: input.network,
      verdict: 'blocked',
      headline: block ?? 'No puede operar',
      perFlow: { cashout: { verdict: 'blocked', reason }, deposit: { verdict: 'blocked', reason } },
      checks: [
        ...accountChecks,
        { key: 'account', label: 'Cuenta activa en la red', ok: false, detail: 'La cuenta no existe en la red' },
      ],
      action: block ? null : 'Fondear su wallet con XLM para activarla',
      xlm: { balance: '0.0000000', spendable: '0.0000000', required: fmt(BASE_RESERVE_XLM * 2 + RELEASE_FEE_BUFFER_XLM) },
      asset: { code, issuer, spendable: '0.0000000' },
      checkedAt: input.checkedAt.toISOString(),
    };
  }

  // ── Cuenta leida ────────────────────────────────────────────────────────
  const acc = input.horizon;
  const balances = acc.balances as HorizonBalanceExt[];
  const native = balances.find((b) => b.asset_type === 'native');
  const xlmBalance = Number(native?.balance ?? 0);
  const entries = 2 + acc.subentry_count + (acc.num_sponsoring ?? 0) - (acc.num_sponsored ?? 0);
  const xlmSpendable = xlmBalance - entries * BASE_RESERVE_XLM - Number(native?.selling_liabilities ?? 0);

  const line = isNative ? undefined : balances.find((b) =>
    b.asset_type !== 'native'
    && b.asset_code?.toUpperCase() === code
    && b.asset_issuer === issuer);
  const hasLine = isNative || !!line;
  // Sin trustline no hay autorizacion que revisar; al crearla, la da el emisor.
  const authorized = isNative ? true : line ? line.is_authorized !== false : null;
  const assetSpendable = isNative
    ? xlmSpendable - LOCK_FEE_BUFFER_XLM
    : line ? Number(line.balance) - Number(line.selling_liabilities ?? 0) : 0;

  // Retiro: recibe. Si falta la trustline, la app la crea al liberar y cuesta una reserva.
  const requiredCashout = RELEASE_FEE_BUFFER_XLM + (hasLine ? 0 : BASE_RESERVE_XLM);
  // Deposito: bloquea. La trustline tiene que existir (no se bloquea un activo que no se tiene).
  const requiredDeposit = LOCK_FEE_BUFFER_XLM;
  const lockNeed = input.lockAmount;

  const cashoutReason: string | null = block
    ?? (authorized === false ? `${assetLabel} no autorizado por el emisor`
      : xlmSpendable < requiredCashout ? 'Faltan XLM' : null);
  const depositReason: string | null = block
    ?? (!hasLine ? `Falta activar ${assetLabel}`
      : authorized === false ? `${assetLabel} no autorizado por el emisor`
      : xlmSpendable < requiredDeposit ? 'Faltan XLM'
      : lockNeed !== undefined ? (assetSpendable < lockNeed ? `Saldo de ${assetLabel} menor al importe más la comisión` : null)
      : assetSpendable <= 0 ? `Sin saldo de ${assetLabel}` : null);

  const cashout = { verdict: (cashoutReason ? 'blocked' : 'ready') as Verdict,
    reason: cashoutReason ?? (!hasLine ? `La app activa ${assetLabel} al liberar` : null) };
  const deposit = { verdict: (depositReason ? 'blocked' : 'ready') as Verdict, reason: depositReason };

  const verdict: Verdict = cashout.verdict === 'ready' && deposit.verdict === 'ready' ? 'ready' : 'blocked';
  const headline = block ? block
    : verdict === 'ready' ? 'Puede operar'
    : cashout.verdict === 'ready' ? 'Solo retiros'
    : deposit.verdict === 'ready' ? 'Solo depósitos'
    : 'No puede operar';

  // La accion es del agente en su wallet; lo que resuelve soporte no lleva accion.
  const action = block ? null
    : xlmSpendable < Math.max(requiredCashout, requiredDeposit) ? 'Agregar XLM a su wallet'
    : !hasLine ? `Activar ${assetLabel} en su wallet`
    : authorized === false ? `Pedir al emisor que autorice ${assetLabel}`
    : deposit.verdict === 'blocked' ? `Agregar ${assetLabel} a su wallet`
    : null;

  const required = Math.max(requiredCashout, requiredDeposit);
  const checks: ReadinessCheck[] = [
    ...accountChecks,
    { key: 'account', label: 'Cuenta activa en la red', ok: true, detail: null },
    {
      key: 'xlm', label: 'XLM para comisiones', ok: xlmSpendable >= required,
      detail: xlmSpendable >= required ? null : `Tiene ${fmt(xlmSpendable)} XLM gastables; necesita ${fmt(required)}`,
    },
  ];
  if (!isNative) {
    checks.push(
      { key: 'trustline', label: `${assetLabel} activado (emisor correcto)`, ok: hasLine,
        detail: hasLine ? null : `No tiene la línea de ${assetLabel}${issuer ? ' de ese emisor' : ''}` },
      { key: 'authorized', label: 'Autorizado por el emisor', ok: authorized,
        detail: authorized === false ? 'La trustline existe pero el emisor no la autoriza' : null },
    );
  }
  checks.push({
    key: 'asset_balance', label: `Saldo de ${assetLabel} para depósitos`,
    ok: hasLine && assetSpendable > 0 && (lockNeed === undefined || assetSpendable >= lockNeed),
    detail: lockNeed !== undefined ? `Gastable ${fmt(assetSpendable)}; necesita ${fmt(lockNeed)}` : `Gastable ${fmt(assetSpendable)}`,
  });

  return {
    network: input.network,
    verdict,
    headline,
    perFlow: { cashout, deposit },
    checks,
    action,
    xlm: { balance: fmt(xlmBalance), spendable: fmt(xlmSpendable), required: fmt(required) },
    asset: { code, issuer, spendable: fmt(assetSpendable) },
    checkedAt: input.checkedAt.toISOString(),
  };
}

// ── Lectura de Horizon (por red, no por la configuracion del proceso) ──────

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const HORIZON: Record<Network, string> = {
  public: 'https://horizon.stellar.org',
  testnet: 'https://horizon-testnet.stellar.org',
};

/** `null` si la cuenta no existe; `'error'` si Horizon no respondio bien. Nunca lanza. */
export async function readHorizonAccount(
  network: Network,
  address: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<HorizonAccount | null | 'error'> {
  try {
    const res = await fetchImpl(`${HORIZON[network]}/accounts/${address}`, { signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return null;
    if (!res.ok) return 'error';
    return (await res.json()) as HorizonAccount;
  } catch {
    return 'error';
  }
}
