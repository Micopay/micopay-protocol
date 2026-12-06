/**
 * B4 (micopay-admin#14): eventos del escrow guardados con su efecto.
 *
 * - Cada evento queda en `escrow_events` con su hash, aunque la operacion ya
 *   estuviera actualizada, en la misma transaccion que aplica su efecto.
 * - Reiniciar el listener no duplica ni pierde eventos.
 * - `escrow_coverage` distingue «no hubo eventos» de «no estabamos escuchando».
 *
 * Corre con PostgreSQL si hay `DATABASE_URL` (CI) y con el store en memoria si
 * no; la prueba de atomicidad necesita PostgreSQL y se salta sin el.
 */
import { deepStrictEqual, ok, strictEqual } from 'assert';
import { randomUUID } from 'crypto';
import db, { pool } from '../db/schema.js';
import { recordAndApplyEscrowEvent, type ParsedEscrowEvent, type RawContractEvent } from '../services/event-dispatcher.service.js';
import { EscrowEventListener, contractsNotListened, type EventListenerDeps } from '../services/event-listener.service.js';
import { extendEscrowCoverage, openEscrowCoverage } from '../db/event-cursor.model.js';

const NET = 'testnet' as const;
const CONTRACT = `C${randomUUID().replace(/-/g, '').toUpperCase()}`.padEnd(56, 'B').slice(0, 56);

async function makeUser(label: string): Promise<{ id: string; address: string }> {
  const suffix = randomUUID().replace(/-/g, '');
  const address = `G${suffix.toUpperCase()}${label}`.padEnd(56, 'A').slice(0, 56);
  const row = await db.getOne<{ id: string }>(
    'INSERT INTO users (stellar_address, username) VALUES ($1, $2) RETURNING id',
    [address, `b4_${label}_${suffix.slice(0, 20)}`],
  );
  if (!row?.id) throw new Error('Failed to seed user');
  return { id: row.id, address };
}

async function makeTrade(status: string, contractTradeId: string) {
  const seller = await makeUser('S');
  const buyer = await makeUser('B');
  const id = randomUUID();
  await db.execute(
    `INSERT INTO trades
       (id, status, contract_trade_id, seller_id, buyer_id, flow, provider_id,
        amount_mxn, amount_stroops, platform_fee_mxn, secret_hash, escrow_contract_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, status, contractTradeId, seller.id, buyer.id, 'deposit', seller.id, 100, '1000000000', 1, 'testhash', CONTRACT],
  );
  return { id, seller, buyer };
}

const hex = () => randomUUID().replace(/-/g, '').repeat(2);
const ev = (type: ParsedEscrowEvent['type'], contractTradeIdHex: string, extra: Partial<ParsedEscrowEvent> = {}): ParsedEscrowEvent => ({
  type, contractId: CONTRACT, contractTradeIdHex, eventId: `evt-${randomUUID()}`, txHash: hex(), ledger: 1000, ...extra,
});

const eventsFor = (eventId: string) => db.getMany<any>(
  'SELECT * FROM escrow_events WHERE network = $1 AND contract_id = $2 AND event_id = $3', [NET, CONTRACT, eventId]);
const statusOf = async (id: string) => (await db.getOne<{ status: string }>('SELECT status FROM trades WHERE id = $1', [id]))?.status;
const auditCount = async (id: string) => (await db.getMany('SELECT id FROM audit_log WHERE trade_id = $1', [id])).length;

async function testReleasedIsRecordedWithItsEffect() {
  const ctid = hex();
  const trade = await makeTrade('revealing', ctid);
  const e = ev('released', ctid);
  strictEqual(await recordAndApplyEscrowEvent(e, NET), 'applied');
  strictEqual(await statusOf(trade.id), 'completed');
  const rows = await eventsFor(e.eventId);
  strictEqual(rows.length, 1);
  strictEqual(rows[0].tx_hash, e.txHash, 'Keeps the hash');
  strictEqual(rows[0].trade_id, trade.id);
  strictEqual(rows[0].type, 'released');
  strictEqual(Number(rows[0].ledger), 1000);
  console.log('  ✓ released: operación liberada y evento guardado con su hash');
}

async function testRefundedIsRecorded() {
  const ctid = hex();
  const trade = await makeTrade('cancelled', ctid);
  const e = ev('refunded', ctid);
  await recordAndApplyEscrowEvent(e, NET);
  strictEqual(await statusOf(trade.id), 'refunded');
  strictEqual((await eventsFor(e.eventId))[0].tx_hash, e.txHash);
  console.log('  ✓ refunded: operación reembolsada y evento guardado con su hash');
}

async function testRecordedEvenIfTradeAlreadySettled() {
  const ctid = hex();
  const trade = await makeTrade('completed', ctid);
  const e = ev('released', ctid);
  strictEqual(await recordAndApplyEscrowEvent(e, NET), 'applied');
  strictEqual(await statusOf(trade.id), 'completed');
  strictEqual((await eventsFor(e.eventId)).length, 1, 'Recorded although nothing changed');
  strictEqual(await auditCount(trade.id), 0, 'No audit row for a no-op');
  console.log('  ✓ se guarda aunque la operación ya estuviera actualizada');
}

async function testUnknownTradeIsRecordedWithoutTrade() {
  const e = ev('released', hex());
  await recordAndApplyEscrowEvent(e, NET);
  const [row] = await eventsFor(e.eventId);
  strictEqual(row.trade_id, null, 'Event of another environment: kept, not linked');
  console.log('  ✓ evento sin operación de esta base: guardado sin vínculo');
}

async function testReportedKeepsPayloadAndTrade() {
  const ctid = hex();
  const trade = await makeTrade('locked', ctid);
  const e = ev('reported', ctid, { report: { buyer: trade.buyer.address, protectedUntilLedger: 5000 } });
  await recordAndApplyEscrowEvent(e, NET);
  strictEqual(await statusOf(trade.id), 'locked', 'A report settles nothing');
  const [row] = await eventsFor(e.eventId);
  const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  deepStrictEqual(payload, { buyer: trade.buyer.address, protected_until_ledger: 5000 });
  strictEqual(row.trade_id, trade.id);
  console.log('  ✓ reported: constancia guardada, operación sin cambios');
}

async function testLockedConfirmsInsideTheTransaction() {
  const ctid = hex();
  const trade = await makeTrade('pending', ctid);
  const e = ev('locked', ctid, { lock: { seller: trade.seller.address, buyer: trade.buyer.address, amount: 1000000000n, timeoutLedger: 9000 } });
  await recordAndApplyEscrowEvent(e, NET);
  strictEqual(await statusOf(trade.id), 'locked');
  const [row] = await eventsFor(e.eventId);
  const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  strictEqual(payload.amount, '1000000000');
  strictEqual(payload.timeout_ledger, 9000);
  console.log('  ✓ locked: confirma el lock y guarda lo bloqueado');
}

async function testLockedWithoutTimeoutDefersTheChainRead() {
  // Contrato viejo: `locked` sin timeout_ledger. El plazo se lee de la red
  // despues del COMMIT, no con la transaccion abierta.
  const ctid = hex();
  const trade = await makeTrade('pending', ctid);
  const e = ev('locked', ctid, { lock: { seller: trade.seller.address, buyer: trade.buyer.address, amount: 1000000000n } });
  strictEqual(await recordAndApplyEscrowEvent(e, NET), 'applied');
  strictEqual(await statusOf(trade.id), 'locked');
  strictEqual((await eventsFor(e.eventId)).length, 1);
  console.log('  ✓ locked sin plazo: confirma y deja la lectura de red para después');
}

async function testSameEventTwiceIsDuplicate() {
  const ctid = hex();
  const trade = await makeTrade('revealing', ctid);
  const e = ev('released', ctid);
  strictEqual(await recordAndApplyEscrowEvent(e, NET), 'applied');
  const audits = await auditCount(trade.id);
  strictEqual(await recordAndApplyEscrowEvent({ ...e, txHash: hex() }, NET), 'duplicate');
  strictEqual((await eventsFor(e.eventId)).length, 1);
  strictEqual(await auditCount(trade.id), audits, 'Not applied twice');
  // Otra red con el mismo id de evento es otro evento.
  strictEqual(await recordAndApplyEscrowEvent(e, 'public'), 'applied');
  console.log('  ✓ el mismo evento dos veces se guarda y aplica una sola');
}

async function testFailureRollsBackEffectAndEvent() {
  if (!pool) {
    console.log('  - atomicidad: se salta sin PostgreSQL');
    return;
  }
  const ctid = hex();
  const trade = await makeTrade('revealing', ctid);
  // El UPDATE de la operacion pasa; el INSERT del evento falla (ledger fuera de INTEGER).
  const e = ev('released', ctid, { ledger: 2 ** 31 });
  let failed = false;
  try { await recordAndApplyEscrowEvent(e, NET); } catch { failed = true; }
  ok(failed, 'The insert must fail');
  strictEqual(await statusOf(trade.id), 'revealing', 'The effect is rolled back with the event');
  strictEqual(await auditCount(trade.id), 0);
  strictEqual((await eventsFor(e.eventId)).length, 0);
  console.log('  ✓ si guardar el evento falla, el efecto se deshace');
}

async function testConcurrentSameEventIsDuplicate() {
  if (!pool) {
    console.log('  - mismo evento a la vez: se salta sin PostgreSQL');
    return;
  }
  const ctid = hex();
  const trade = await makeTrade('revealing', ctid);
  const e = ev('released', ctid);
  // Se bloquea la operacion para que las cuatro pasen el chequeo de duplicado
  // antes de que alguna guarde el evento: asi chocan de verdad en la llave unica.
  const holder = await pool.connect();
  let results: string[];
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM trades WHERE id = $1 FOR UPDATE', [trade.id]);
    const running = Promise.all(Array.from({ length: 4 }, () => recordAndApplyEscrowEvent(e, NET)));
    await new Promise((r) => setTimeout(r, 500));
    const waiting = await holder.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
    strictEqual(waiting.rows[0].n, 4, 'All four wait on the trade');
    await holder.query('COMMIT');
    results = await running;
  } finally {
    holder.release();
  }
  strictEqual(results.filter((r) => r === 'applied').length, 1, `One applies: ${results}`);
  strictEqual(results.filter((r) => r === 'duplicate').length, 3, 'The rest are duplicates, not errors');
  strictEqual((await eventsFor(e.eventId)).length, 1);
  strictEqual(await statusOf(trade.id), 'completed');
  strictEqual(await auditCount(trade.id), 1, 'Applied once');
  console.log('  ✓ el mismo evento a la vez: uno aplica, los demás son duplicado');
}

async function testEventsAreAppendOnly() {
  if (!pool) {
    console.log('  - solo inserción: se salta sin PostgreSQL');
    return;
  }
  const e = ev('released', hex());
  await recordAndApplyEscrowEvent(e, NET);
  for (const sql of [
    "UPDATE escrow_events SET tx_hash = 'x' WHERE event_id = $1",
    'DELETE FROM escrow_events WHERE event_id = $1',
  ]) {
    let blocked = false;
    try { await db.execute(sql, [e.eventId]); } catch { blocked = true; }
    ok(blocked, `Blocked: ${sql.split(' ')[0]}`);
  }
  strictEqual((await eventsFor(e.eventId))[0].tx_hash, e.txHash);
  console.log('  ✓ escrow_events es de solo inserción');
}

async function testListenerRestartNeitherDuplicatesNorLoses() {
  const trades = await Promise.all([0, 1, 2].map(async () => {
    const ctid = hex();
    return { ctid, trade: await makeTrade('revealing', ctid) };
  }));
  const parsed = new Map<string, ParsedEscrowEvent>();
  const raw: RawContractEvent[] = trades.map(({ ctid }, i) => {
    const p = ev('released', ctid, { ledger: 2000 + i });
    parsed.set(p.eventId, p);
    return { id: p.eventId, contractId: CONTRACT, topic: [], value: null, txHash: p.txHash, ledger: p.ledger };
  });

  let cursor = 1999;
  let failOnce = true;
  const run = async (dropMarks: boolean) => {
    const marks = new Set<string>();
    const deps: EventListenerDeps = {
      fetchEvents: async (start) => ({ events: raw.filter((r) => r.ledger >= start), latestLedger: 2010 }),
      currentLedger: async () => 2010,
      loadCursor: async () => cursor,
      saveCursor: async (l) => { cursor = l; },
      // Reinicio: las marcas del listener se perdieron; solo queda la base.
      isProcessed: async (k) => !dropMarks && marks.has(k),
      markProcessed: async (k) => { marks.add(k); },
      dispatch: async (r) => {
        if (failOnce && r.id === raw[1].id) { failOnce = false; throw new Error('crash before commit'); }
        await recordAndApplyEscrowEvent(parsed.get(r.id)!, NET);
      },
    };
    const listener = new EscrowEventListener(CONTRACT, deps, { pollIntervalMs: 10_000, backoffBaseMs: 1, backoffMaxMs: 2 });
    await listener.start();
    await new Promise((r) => setTimeout(r, 300));
    listener.stop();
  };

  await run(false); // falla en el 2º evento y reintenta
  await run(true);  // «reinicio» sin marcas: vuelve a leer todo
  for (const r of raw) strictEqual((await eventsFor(r.id)).length, 1, `Event ${r.id} once`);
  for (const { trade } of trades) {
    strictEqual(await statusOf(trade.id), 'completed', 'None lost');
    strictEqual(await auditCount(trade.id), 1, 'None applied twice');
  }
  strictEqual(cursor, 2010);
  console.log('  ✓ reiniciar el listener no duplica ni pierde eventos');
}

async function testCoverage() {
  const contract = `C${randomUUID().replace(/-/g, '').toUpperCase()}`.padEnd(56, 'C').slice(0, 56);
  const tramos = () => db.getMany<any>(
    'SELECT from_ledger, to_ledger, opened_by FROM escrow_coverage WHERE network = $1 AND contract_id = $2 ORDER BY from_ledger ASC',
    [NET, contract],
  ).then((rows) => rows.map((r) => [Number(r.from_ledger), Number(r.to_ledger), r.opened_by]));

  await extendEscrowCoverage(NET, contract, 100, 0);   // primer arranque: cursor al ledger actual
  deepStrictEqual(await tramos(), [[100, 100, 'bootstrap']]);
  await extendEscrowCoverage(NET, contract, 150, 100);
  await extendEscrowCoverage(NET, contract, 140, 150); // nunca retrocede
  deepStrictEqual(await tramos(), [[100, 150, 'bootstrap']]);
  await openEscrowCoverage(NET, contract, 400, 'gap'); // hueco 151..400 sin cubrir
  await openEscrowCoverage(NET, contract, 400, 'gap'); // reintento: no duplica
  await extendEscrowCoverage(NET, contract, 420, 150);
  deepStrictEqual(await tramos(), [[100, 150, 'bootstrap'], [400, 420, 'gap']]);

  const other = `C${randomUUID().replace(/-/g, '').toUpperCase()}`.padEnd(56, 'D').slice(0, 56);
  await extendEscrowCoverage(NET, other, 900, 800); // cursor de antes de B4
  const [row] = await db.getMany<any>('SELECT from_ledger, opened_by FROM escrow_coverage WHERE contract_id = $1', [other]);
  strictEqual(Number(row.from_ledger), 800);
  strictEqual(row.opened_by, 'resume');
  console.log('  ✓ cobertura: arranque, avance, hueco y cursor previo');
}

function testDeclineContractsNotListened() {
  deepStrictEqual(contractsNotListened(['CA', 'CB'], ['CB', 'CC']), ['CC']);
  deepStrictEqual(contractsNotListened(['CA'], []), []);
  console.log('  ✓ contratos configurados sin listener');
}

async function main() {
  console.log(`B4 escrow events (${pool ? 'PostgreSQL' : 'in-memory'})`);
  await testReleasedIsRecordedWithItsEffect();
  await testRefundedIsRecorded();
  await testRecordedEvenIfTradeAlreadySettled();
  await testUnknownTradeIsRecordedWithoutTrade();
  await testReportedKeepsPayloadAndTrade();
  await testLockedConfirmsInsideTheTransaction();
  await testLockedWithoutTimeoutDefersTheChainRead();
  await testSameEventTwiceIsDuplicate();
  await testFailureRollsBackEffectAndEvent();
  await testConcurrentSameEventIsDuplicate();
  await testEventsAreAppendOnly();
  await testListenerRestartNeitherDuplicatesNorLoses();
  await testCoverage();
  testDeclineContractsNotListened();
  console.log('\nAll escrow events tests passed.');
  process.exit(0);
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
