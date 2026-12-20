/**
 * A10 · Reglas compartidas de los casos de la consola (Micopay/micopay-admin#11).
 *
 * Un solo lugar para `canClose`: B5 (`GET /cases`) lo usa para mostrar si el
 * caso se puede cerrar, y A10 (`POST /cases/:id/close`) para responder 409.
 * Si cada lado tuviera su propia regla, la consola podría ofrecer un «Cerrar»
 * que el servidor rechaza, o al revés.
 */

export type CaseKind = 'discrepancy' | 'dispute' | 'claim' | 'cash_report';

export const CASE_KINDS: readonly CaseKind[] = ['discrepancy', 'dispute', 'claim', 'cash_report'];

/** Lo que la regla necesita saber de la operación del caso. */
export interface CaseCloseFacts {
  /** `trades.chain_review_reason`: no null = MicoPay y Stellar siguen sin coincidir. */
  chainReviewReason: string | null;
}

/**
 * Un caso se puede cerrar salvo una discrepancia que sigue abierta: mientras
 * MicoPay y Stellar no coincidan, cerrarla sería esconder el problema, no
 * resolverlo.
 */
export function canCloseCase(kind: CaseKind, facts: CaseCloseFacts): boolean {
  if (kind === 'discrepancy') return facts.chainReviewReason === null;
  return true;
}

/** Id público del caso: `<kind>:<source_id>`, como lo arma B5. */
export function caseId(kind: CaseKind, sourceId: string): string {
  return `${kind}:${sourceId}`;
}

/** Separa un id público. `null` si no tiene la forma `<kind>:<source_id>`. */
export function parseCaseId(id: string): { kind: CaseKind; sourceId: string } | null {
  const i = id.indexOf(':');
  if (i <= 0) return null;
  const kind = id.slice(0, i) as CaseKind;
  const sourceId = id.slice(i + 1);
  if (!CASE_KINDS.includes(kind) || !sourceId) return null;
  return { kind, sourceId };
}
