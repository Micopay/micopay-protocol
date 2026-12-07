/**
 * B5 (micopay-admin#15): consultas de operaciones de la consola contra
 * PostgreSQL real con todas las migraciones.
 *
 * - Ninguna lista ni detalle cruza redes; `unverified` = sin red acreditada.
 * - `open` y `attention` (revision de la conciliacion o reclamo abierto).
 * - Paginacion por cursor sin huecos ni repetidos.
 * - Detalle: transacciones, causa del reembolso, RPC caido = no verificable.
 *
 *   docker run -d --name mp-pg -e POSTGRES_PASSWORD=x -p 55432:5432 postgres:16-alpine
 *   ADMIN_DATABASE_URL=postgres://postgres:x@localhost:55432/postgres npm run test:admin-trades-pg
 */

import { deepStrictEqual, ok, strictEqual } from 'assert';
import pg from 'pg';
import { runMigrations } from '../db/migrate.js';
import { getTradeDetail, listTrades, type Reader } from '../services/adminTrades.service.js';

const admin = process.env.ADMIN_DATABASE_URL;
if (!admin) {
  console.error('ADMIN_DATABASE_URL es obligatorio (PostgreSQL real).');
  process.exit(1);
}

const RUN = Math.random().toString(36).slice(2, 8);
const DB = `admin_trades_${RUN}`;
const url = (() => {
  const u = new URL(admin);
  u.pathname = `/${DB}`;
  return u.toString();
})();

async function withClient<T>(conn: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: conn });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const reader = (c: pg.Client): Reader => ({
  getOne: async (t, p) => (await c.query(t, p)).rows[0] ?? null,
  getMany: async (t, p) => (await c.query(t, p)).rows,
});

async function main(): Promise<void> {
  await withClient(admin!, (c) => c.query(`CREATE DATABASE ${DB}`));
  process.env.DATABASE_URL = url;
  delete process.env.MIGRATION_DATABASE_URL;
  try {
    await runMigrations();
    await withClient(url, async (c) => {
      const user = async (name: string) =>
        (await c.query(
          `INSERT INTO users (username, stellar_address) VALUES ($1, $2) RETURNING id`,
          [name, `G${name.toUpperCase().padEnd(55, 'A')}`],
        )).rows[0].id as string;
      const agent = await user('agente');
      const ana = await user('ana');
      const beto = await user('beto');

      let n = 0;
      const trade = async (o: { network: string | null; client: string; status: string; flow?: 'deposit' | 'cashout'; extra?: Record<string, unknown> }) => {
        n += 1;
        const flow = o.flow ?? 'deposit';
        const [seller, buyer] = flow === 'deposit' ? [agent, o.client] : [o.client, agent];
        const cols: Record<string, unknown> = {
          seller_id: seller, buyer_id: buyer, flow, provider_id: agent,
          amount_mxn: 500, amount_stroops: 250_000_000, secret_hash: n.toString(16).padStart(64, '0'),
          status: o.status, network: o.network,
          created_at: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
          ...o.extra,
        };
        const keys = Object.keys(cols);
        return (await c.query(
          `INSERT INTO trades (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
          keys.map((k) => cols[k]),
        )).rows[0].id as string;
      };

      // public: 6 de ana (2 abiertas, 1 en revision, 1 con reclamo, 1 reembolsada por decline, 1 completada)
      const pLocked = await trade({ network: 'public', client: ana, status: 'locked', extra: { lock_tx_hash: 'a'.repeat(64), locked_at: '2026-12-01T01:00:00Z', funds_timeout_ledger: 1000 } });
      await trade({ network: 'public', client: ana, status: 'pending' });
      const pReview = await trade({ network: 'public', client: ana, status: 'completed', extra: { chain_review_reason: 'settlement_conflict', chain_review_at: '2026-12-02T00:00:00Z' } });
      const pClaim = await trade({ network: 'public', client: ana, status: 'cancelled' });
      await c.query(`INSERT INTO trade_cash_claims (trade_id, claimant_id, status) VALUES ($1, $2, 'open')`, [pClaim, ana]);
      const pDecline = await trade({ network: 'public', client: ana, status: 'refunded', extra: { lock_tx_hash: 'b'.repeat(64), release_tx_hash: 'c'.repeat(64), refund_started_at: '2026-12-02T00:00:00Z' } });
      await c.query(
        `INSERT INTO audit_log (trade_id, from_state, to_state, actor, metadata) VALUES ($1, 'locked', 'refunded', 'system', $2)`,
        [pDecline, JSON.stringify({ source: 'soroban_event', settlement: 'decline', refund_tx_hash: 'c'.repeat(64) })],
      );
      const pDone = await trade({ network: 'public', client: ana, status: 'completed', flow: 'cashout', extra: { lock_tx_hash: 'd'.repeat(64), release_tx_hash: 'e'.repeat(64), completed_at: '2026-12-03T00:00:00Z', chain_checked_at: '2026-12-04T00:00:00Z' } });
      await c.query(`INSERT INTO trade_cash_handoffs (trade_id, provider_id, claim_token_hash) VALUES ($1, $2, $3)`, [pDone, agent, 'f'.repeat(64)]);
      // testnet: 2 de beto, una en revision; sin red: 1; reembolso solo conciliado
      const tReview = await trade({ network: 'testnet', client: beto, status: 'locked', extra: { chain_review_reason: 'escrow_not_found', lock_tx_hash: '1'.repeat(64) } });
      await trade({ network: 'testnet', client: beto, status: 'completed' });
      const noNet = await trade({ network: null, client: beto, status: 'completed' });
      const tReconciled = await trade({ network: 'testnet', client: beto, status: 'refunded' });
      await c.query(
        `INSERT INTO audit_log (trade_id, from_state, to_state, actor, metadata) VALUES ($1, 'locked', 'refunded', 'system:reconciliation', $2)`,
        [tReconciled, JSON.stringify({ source: 'reconciliation', evidence: 'reconciled' })],
      );

      const db = reader(c);
      const ids = (p: { items: Array<{ id: string }> }) => p.items.map((x) => x.id);

      // Redes separadas; sin parametro = public.
      const pub = await listTrades(db, {});
      strictEqual(pub.items.length, 6);
      ok(pub.items.every((x) => x.network === 'public'), 'public no trae otras redes');
      const tn = await listTrades(db, { network: 'testnet' });
      deepStrictEqual(new Set(ids(tn)), new Set([tReview, tReconciled, ids(tn).find((i) => i !== tReview && i !== tReconciled)]));
      ok(!ids(tn).includes(noNet));
      deepStrictEqual(ids(await listTrades(db, { network: 'unverified' })), [noNet]);
      strictEqual((await listTrades(db, { network: 'unverified' })).items[0].network, null);

      // Orden: mas reciente primero.
      strictEqual(pub.items[0].id, pDone);
      strictEqual(pub.items[0].amount, '25.00');
      strictEqual(pub.items[0].client.username, 'ana', 'cashout: el cliente es quien vende');
      strictEqual(pub.items[0].agent?.username, 'agente');
      deepStrictEqual(pub.items[0].chain, { state: 'Released', source: 'rpc', checkedAt: '2026-12-04T00:00:00.000Z', matches: true });

      // Filtros.
      deepStrictEqual(new Set(ids(await listTrades(db, { filter: 'open' }))), new Set([pLocked, ids(pub).find((i) => pub.items.find((x) => x.id === i)?.status === 'pending')]));
      deepStrictEqual(new Set(ids(await listTrades(db, { filter: 'attention' }))), new Set([pReview, pClaim]));
      deepStrictEqual(ids(await listTrades(db, { network: 'testnet', filter: 'attention' })), [tReview]);
      strictEqual((await listTrades(db, { userId: beto })).items.length, 0, 'beto no tiene operaciones en public');
      strictEqual((await listTrades(db, { userId: beto, network: 'testnet' })).items.length, 3);

      // Paginacion: 6 en paginas de 4, sin repetidos.
      const p1 = await listTrades(db, { limit: 4 });
      ok(p1.nextCursor);
      const p2 = await listTrades(db, { limit: 4, cursor: p1.nextCursor });
      strictEqual(p2.nextCursor, null);
      deepStrictEqual([...ids(p1), ...ids(p2)], ids(pub));

      // Detalle.
      strictEqual(await getTradeDetail(db, tReview, 'public'), null, 'una operacion de testnet no se abre como public');
      strictEqual(await getTradeDetail(db, 'no-es-uuid', 'public'), null);
      strictEqual(await getTradeDetail(db, '-'.repeat(36), 'public'), null, 'id malformado: 404, no error de Postgres');

      const dDecline = await getTradeDetail(db, pDecline, 'public');
      strictEqual(dDecline?.refundCause, 'decline');
      deepStrictEqual(dDecline?.txs.map((t) => t.kind), ['lock', 'decline'], 'el hash del refund en release_tx_hash no es un release');
      strictEqual(dDecline?.refundStartedAt, '2026-12-02T00:00:00.000Z');

      const dDone = await getTradeDetail(db, pDone, 'public', { capabilities: () => ({ decline: true, reportPaid: true }) });
      deepStrictEqual(dDone?.txs.map((t) => t.kind), ['lock', 'release']);
      strictEqual(dDone?.cashHandoff !== null, true);
      deepStrictEqual(dDone?.capabilities, { decline: true, reportPaid: true });
      strictEqual(dDone?.refundCause, null);

      strictEqual((await getTradeDetail(db, pClaim, 'public'))?.claim?.status, 'open');
      strictEqual((await getTradeDetail(db, tReconciled, 'testnet'))?.refundCause, 'unknown');

      // En vivo: coincide, y RPC caido no tumba el detalle.
      const live = await getTradeDetail(db, pLocked, 'public', {
        readChain: async (row) => ({
          seller: row.seller_address, buyer: row.buyer_address, amount: 250_000_000n,
          platformFee: 0n, timeoutLedger: 1234, status: 'Locked',
        }),
        now: () => new Date('2026-12-06T00:00:00Z'),
      });
      deepStrictEqual(live?.chain, { state: 'Locked', source: 'rpc', checkedAt: '2026-12-06T00:00:00.000Z', matches: true });
      strictEqual(live?.timeoutLedger, 1234);
      const down = await getTradeDetail(db, pLocked, 'public', { readChain: async () => { throw new Error('RPC caido'); } });
      deepStrictEqual(down?.chain, { state: null, source: 'unknown', checkedAt: null, matches: null });
      strictEqual(down?.timeoutLedger, 1000);
      strictEqual(down?.id, pLocked);

      // Sin red: se lista y se abre como unverified, nunca como public o testnet.
      strictEqual((await getTradeDetail(db, noNet, 'unverified'))?.id, noNet);
      strictEqual((await getTradeDetail(db, noNet, 'testnet')), null);
      strictEqual((await getTradeDetail(db, pLocked, 'unverified')), null);

      // Lectura de la conciliacion anterior al ultimo cambio de estado: no verificable.
      const stale = await trade({ network: 'testnet', client: beto, status: 'completed', extra: { chain_checked_at: '2026-12-01T00:00:00Z', completed_at: '2026-12-01T05:00:00Z' } });
      const sv = (await listTrades(db, { network: 'testnet' })).items.find((x) => x.id === stale)!;
      deepStrictEqual(sv.chain, { state: null, source: 'rpc', checkedAt: '2026-12-01T00:00:00.000Z', matches: null });
      // Cambio registrado solo en la auditoria (sin completed_at), despues de la lectura.
      const staleAudit = await trade({ network: 'testnet', client: beto, status: 'locked', extra: { chain_checked_at: '2026-12-01T00:00:00Z' } });
      await c.query(`INSERT INTO audit_log (trade_id, from_state, to_state, actor, occurred_at) VALUES ($1, 'pending', 'locked', 'u', '2026-12-01T01:00:00Z')`, [staleAudit]);
      strictEqual((await listTrades(db, { network: 'testnet' })).items.find((x) => x.id === staleAudit)!.chain.matches, null);

      // Limite invalido: pagina por defecto, no error de Postgres.
      strictEqual((await listTrades(db, { limit: Number('abc') })).items.length, 6);

      // Paginacion con 12 filas en el mismo milisegundo (microsegundos distintos), paginas de 5.
      const sameMs: string[] = [];
      for (let i = 0; i < 12; i++) {
        sameMs.push(await trade({ network: 'testnet', client: beto, status: 'pending', extra: { created_at: `2026-11-01T00:00:00.123${String(100 + i * 50).padStart(3, '0')}Z` } }));
      }
      const seenIds: string[] = [];
      let cur: string | null = null;
      do {
        const pg2 = await listTrades(db, { network: 'testnet', limit: 5, cursor: cur });
        seenIds.push(...ids(pg2));
        cur = pg2.nextCursor;
      } while (cur);
      strictEqual(new Set(seenIds).size, seenIds.length, 'sin repetidos');
      ok(sameMs.every((i) => seenIds.includes(i)), `todas las del mismo milisegundo: ${sameMs.filter((i) => seenIds.includes(i)).length}/12`);

      // Solo lectura: nada cambio.
      const after = await c.query(`SELECT count(*)::int AS n FROM trades WHERE chain_checked_at IS NOT NULL`);
      strictEqual(after.rows[0].n, 3);
    });
    console.log('✅ operaciones de la consola contra PostgreSQL real');
  } finally {
    await withClient(admin!, (c) => c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
