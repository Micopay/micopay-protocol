/**
 * B5 (micopay-admin#15): operaciones de la consola. Logica pura.
 * Estado conciliado vs. en vivo, causa del reembolso, montos y cursor.
 */
import { deepStrictEqual, strictEqual, throws } from 'assert';
import {
  chainViewFromLive,
  chainViewFromRow,
  decodeCursor,
  encodeCursor,
  formatStroops,
  mergeTxs,
  refundCauseFrom,
} from '../services/adminTrades.service.js';

const AT = new Date('2026-12-06T12:00:00Z');
const SELLER = 'GSELLER';
const BUYER = 'GBUYER';
const expected = { seller: SELLER, buyer: BUYER, amountStroops: 250_000_000n };
const onChain = (status: 'Locked' | 'Released' | 'Refunded', over: Record<string, unknown> = {}) =>
  ({ seller: SELLER, buyer: BUYER, amount: 250_000_000n, platformFee: 0n, timeoutLedger: 900, status, ...over }) as any;

function testRowNeverChecked() {
  deepStrictEqual(chainViewFromRow({ status: 'locked' }), { state: null, source: 'unknown', checkedAt: null, matches: null });
}

function testRowCheckedMatches() {
  const v = chainViewFromRow({ status: 'completed', chain_checked_at: AT });
  deepStrictEqual(v, { state: 'Released', source: 'rpc', checkedAt: AT.toISOString(), matches: true });
  strictEqual(chainViewFromRow({ status: 'revealing', chain_checked_at: AT }).state, 'Locked');
}

function testRowCheckedNoEscrowState() {
  // pending/cancelled/expired: la fila no implica estado del contrato.
  const v = chainViewFromRow({ status: 'cancelled', chain_checked_at: AT });
  strictEqual(v.state, null);
  strictEqual(v.matches, null);
}

function testRowStaleCheck() {
  // Leida cuando estaba locked; luego se completo por HTTP: lo leido ya no vale.
  const v = chainViewFromRow({ status: 'completed', chain_checked_at: '2026-12-01T00:00:00Z', status_changed_at: '2026-12-01T05:00:00Z' });
  deepStrictEqual(v, { state: null, source: 'rpc', checkedAt: '2026-12-01T00:00:00.000Z', matches: null });
  // Leida despues del cambio: vale.
  strictEqual(chainViewFromRow({ status: 'completed', chain_checked_at: '2026-12-01T06:00:00Z', status_changed_at: '2026-12-01T05:00:00Z' }).matches, true);
}

function testRowUnderReview() {
  const v = chainViewFromRow({ status: 'completed', chain_review_reason: 'settlement_conflict', chain_review_at: AT, chain_checked_at: new Date(0) });
  deepStrictEqual(v, { state: null, source: 'rpc', checkedAt: AT.toISOString(), matches: false });
}

function testLiveMatches() {
  const v = chainViewFromLive({ status: 'locked', lock_tx_hash: 'h', funds_timeout_ledger: 900 }, onChain('Locked'), expected, AT);
  deepStrictEqual(v, { state: 'Locked', source: 'rpc', checkedAt: AT.toISOString(), matches: true });
}

function testLiveChainSettledRowOpen() {
  // La cadena ya libero y la fila sigue abierta: no coincide (la conciliacion la corregira).
  const v = chainViewFromLive({ status: 'locked', lock_tx_hash: 'h' }, onChain('Released'), expected, AT);
  strictEqual(v.state, 'Released');
  strictEqual(v.matches, false);
}

function testLiveWrongParties() {
  const v = chainViewFromLive({ status: 'locked', lock_tx_hash: 'h' }, onChain('Locked', { buyer: 'GOTHER' }), expected, AT);
  strictEqual(v.matches, false);
}

function testLiveNothingToCompare() {
  // pending sin lock y sin escrow: no coincide ni deja de coincidir.
  const v = chainViewFromLive({ status: 'pending' }, null, expected, AT);
  strictEqual(v.matches, null);
}

function testLiveNotFoundOpen() {
  const v = chainViewFromLive({ status: 'locked', lock_tx_hash: 'h' }, null, expected, AT);
  strictEqual(v.state, null);
  strictEqual(v.matches, false);
}

function testRefundCause() {
  strictEqual(refundCauseFrom('completed', [{ refund_tx_hash: 'x' }]), null);
  strictEqual(refundCauseFrom('refunded', [{ settlement: 'decline', refund_tx_hash: 'x' }]), 'decline');
  strictEqual(refundCauseFrom('refunded', [{ refund_kind: 'decline' }]), 'decline');
  strictEqual(refundCauseFrom('refunded', [{ refund_tx_hash: 'x' }]), 'timeout');
  // Solo la conciliacion vio Refunded: no se sabe por que.
  strictEqual(refundCauseFrom('refunded', [{ source: 'reconciliation', evidence: 'reconciled' }]), 'unknown');
  strictEqual(refundCauseFrom('refunded', []), 'unknown');
}

function testFormatStroops() {
  strictEqual(formatStroops(250_000_000n), '25.00');
  strictEqual(formatStroops('12345678'), '1.2345678');
  strictEqual(formatStroops(5_000_000), '0.50');
  strictEqual(formatStroops(0), '0.00');
}

function testCursor() {
  const id = '3f2a1b4c-0000-4000-8000-000000000001';
  const TS = '2026-12-06T12:00:00.123456Z';
  deepStrictEqual(decodeCursor(encodeCursor(TS, id)), { createdAt: TS, id });
  // Sin microsegundos no se acepta: con milisegundos se perdian filas.
  throws(() => decodeCursor(encodeCursor(AT.toISOString(), id)), /INVALID_CURSOR/);
  strictEqual(decodeCursor(null), null);
  throws(() => decodeCursor('basura'), /INVALID_CURSOR/);
  throws(() => decodeCursor(encodeCursor(TS, '-'.repeat(36))), /INVALID_CURSOR/);
  throws(() => decodeCursor(Buffer.from(`${AT.toISOString()}|1; DROP TABLE trades`).toString('base64url')), /INVALID_CURSOR/);
}

// T15: el contrato emite la negativa y el reembolso en la misma transaccion; no es un reembolso.
function testMergeDeclineIsNotRefund() {
  const H = 'b'.repeat(64);
  const r = mergeTxs({
    tradeId: 't1', status: 'refunded', refundCause: 'unknown',
    db: [{ kind: 'refund', hash: H, at: '2026-12-06T12:00:00.000Z' }],
    events: [
      { type: 'refunded', tx_hash: H, ledger: 10, trade_id: 't1' },
      { type: 'declined', tx_hash: H, ledger: 10, trade_id: 't1' },
    ],
  });
  deepStrictEqual(r.txs, [{ kind: 'decline', hash: H, at: '2026-12-06T12:00:00.000Z', ledger: 10, source: 'both' }]);
  deepStrictEqual(r.gaps, [{ kind: 'lock', reason: 'missing' }]);
  // Sin eventos buscables (sin red o sin contrato): lo de la base, y lo que falta.
  const noEvents = mergeTxs({ tradeId: 't1', status: 'refunded', refundCause: 'decline', db: [], events: null });
  deepStrictEqual(noEvents.gaps, [{ kind: 'lock', reason: 'missing' }, { kind: 'decline', reason: 'missing' }]);
}

const tests = [
  testRowNeverChecked, testRowCheckedMatches, testRowCheckedNoEscrowState, testRowStaleCheck, testRowUnderReview,
  testLiveMatches, testLiveChainSettledRowOpen, testLiveWrongParties, testLiveNothingToCompare, testLiveNotFoundOpen,
  testRefundCause, testFormatStroops, testCursor, testMergeDeclineIsNotRefund,
];
for (const t of tests) {
  t();
  console.log(`✅ ${t.name}`);
}
console.log(`\n${tests.length} pruebas de operaciones de la consola OK`);
