import http from 'node:http';
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { strictEqual, ok } from 'assert';
import db from '../db/schema.js';
import { config } from '../config.js';
import { authRoutes } from '../routes/auth.js';
import { tradeRoutes } from '../routes/trades.js';
import { tradeSafetyRoutes } from '../routes/trade-safety.js';
import { adminRoutes } from '../routes/admin.js';
import { AppError } from '../utils/errors.js';

async function buildTestApp() {
  const app = Fastify({ logger: false });

  app.register(fastifyJwt, { secret: config.jwtSecret });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.httpStatus).send({ code: error.code, message: error.userMessage });
      return;
    }
    reply.status(500).send({ code: 'INTERNAL_ERROR', message: error.message });
  });

  app.register(authRoutes);
  app.register(tradeRoutes);
  app.register(tradeSafetyRoutes);
  app.register(adminRoutes);

  await app.ready();
  return app;
}

async function runDisputeTests() {
  console.log('🧪 Starting Dispute Resolution Tests...');
  const app = await buildTestApp();

  // 1. Seed test users
  const buyer = await db.getOne<{ id: string }>(
    `INSERT INTO users (username, stellar_address, is_admin) VALUES ('dispute_buyer', 'GBUYERDISPUTETESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', false) RETURNING id`,
  );
  const seller = await db.getOne<{ id: string }>(
    `INSERT INTO users (username, stellar_address, is_admin) VALUES ('dispute_seller', 'GSELLERDISPUTETESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', false) RETURNING id`,
  );
  const thirdParty = await db.getOne<{ id: string }>(
    `INSERT INTO users (username, stellar_address, is_admin) VALUES ('dispute_other', 'GOTHERDISPUTETESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', false) RETURNING id`,
  );
  const admin = await db.getOne<{ id: string }>(
    `INSERT INTO users (username, stellar_address, is_admin) VALUES ('dispute_admin', 'GADMINDISPUTETESTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', true) RETURNING id`,
  );

  ok(buyer && seller && thirdParty && admin, 'Users created');

  const buyerToken = app.jwt.sign({ id: buyer.id, stellar_address: 'GBUYER...' });
  const sellerToken = app.jwt.sign({ id: seller.id, stellar_address: 'GSELLER...' });
  const thirdPartyToken = app.jwt.sign({ id: thirdParty.id, stellar_address: 'GOTHER...' });
  const adminToken = app.jwt.sign({ id: admin.id, stellar_address: 'GADMIN...', is_admin: true });

  // 2. Create test trades
  const trade1 = await db.getOne<{ id: string }>(
    `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, platform_fee_mxn, secret_hash, status, expires_at)
     VALUES ($1, $2, 'deposit', $3, 1000, 10000000000, 8, 'aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11aa11', 'locked', NOW() + INTERVAL '1 hour')
     RETURNING id`,
    [seller.id, buyer.id, seller.id],
  );

  const trade2 = await db.getOne<{ id: string }>(
    `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, platform_fee_mxn, secret_hash, status, expires_at)
     VALUES ($1, $2, 'deposit', $3, 500, 5000000000, 4, 'hash_test_2', 'revealing', NOW() + INTERVAL '1 hour')
     RETURNING id`,
    [seller.id, buyer.id, seller.id],
  );

  const trade3 = await db.getOne<{ id: string }>(
    `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, platform_fee_mxn, secret_hash, status, expires_at)
     VALUES ($1, $2, 'deposit', $3, 2000, 20000000000, 16, 'hash_test_3', 'locked', NOW() + INTERVAL '1 hour')
     RETURNING id`,
    [seller.id, buyer.id, seller.id],
  );

  ok(trade1 && trade2 && trade3, 'Test trades created');

  // --- TEST A: Open Dispute (POST /trades/:id/dispute) ---
  console.log('Testing dispute creation...');

  // Third party cannot dispute
  const resForbidden = await app.inject({
    method: 'POST',
    url: `/trades/${trade1.id}/dispute`,
    headers: { authorization: `Bearer ${thirdPartyToken}` },
    payload: { reason: 'I want to dispute' },
  });
  strictEqual(resForbidden.statusCode, 403, 'Non-participant forbidden from disputing');

  // Buyer disputes trade1
  const resDispute1 = await app.inject({
    method: 'POST',
    url: `/trades/${trade1.id}/dispute`,
    headers: { authorization: `Bearer ${buyerToken}` },
    payload: {
      reason: 'Merchant did not provide cash',
      evidence_urls: ['https://storage.micopay.app/evidence/pic1.png'],
    },
  });
  strictEqual(resDispute1.statusCode, 201, 'Dispute created successfully');
  const dispute1Data = resDispute1.json();
  ok(dispute1Data.dispute, 'Dispute returned');
  strictEqual(dispute1Data.dispute.status, 'open');
  strictEqual(dispute1Data.dispute.reported_by, buyer.id);

  // Check trade1 status updated to 'disputed'
  const updatedTrade1 = await db.getOne<{ status: string }>('SELECT status FROM trades WHERE id = $1', [trade1.id]);
  strictEqual(updatedTrade1?.status, 'disputed', 'Trade status updated to disputed');

  // Seller disputes trade2
  const resDispute2 = await app.inject({
    method: 'POST',
    url: `/trades/${trade2.id}/dispute`,
    headers: { authorization: `Bearer ${sellerToken}` },
    payload: {
      reason: 'Buyer gave fake money',
      evidence_urls: ['https://storage.micopay.app/evidence/pic2.png'],
    },
  });
  strictEqual(resDispute2.statusCode, 201, 'Dispute 2 created');
  const dispute2Data = resDispute2.json();

  // Buyer disputes trade3
  const resDispute3 = await app.inject({
    method: 'POST',
    url: `/trades/${trade3.id}/dispute`,
    headers: { authorization: `Bearer ${buyerToken}` },
    payload: { reason: 'Unresponsive merchant' },
  });
  strictEqual(resDispute3.statusCode, 201, 'Dispute 3 created');
  const dispute3Data = resDispute3.json();

  console.log('✅ Dispute creation tests passed.');

  // --- TEST B: List Admin Disputes (GET /admin/disputes) ---
  console.log('Testing GET /admin/disputes...');

  // Non-admin forbidden
  const resAdminForbidden = await app.inject({
    method: 'GET',
    url: '/admin/disputes',
    headers: { authorization: `Bearer ${buyerToken}` },
  });
  ok([401, 403].includes(resAdminForbidden.statusCode), 'Non-admin blocked from GET /admin/disputes');

  // Admin lists open disputes
  const resAdminList = await app.inject({
    method: 'GET',
    url: '/admin/disputes?status=open',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  strictEqual(resAdminList.statusCode, 200, 'Admin can list disputes');
  const listData = resAdminList.json();
  ok(Array.isArray(listData.disputes), 'Disputes array returned');
  ok(listData.disputes.length >= 3, 'Open disputes returned');

  const item1 = listData.disputes.find((d: any) => d.id === dispute1Data.dispute.id);
  ok(item1, 'Dispute 1 present in admin list');
  ok(item1.trade, 'Trade context included');
  strictEqual(item1.trade.amount_mxn, 1000);
  ok(item1.parties.buyer && item1.parties.seller, 'Buyer and seller parties included');
  strictEqual(item1.parties.buyer.id, buyer.id);
  strictEqual(item1.parties.seller.id, seller.id);
  ok(Array.isArray(item1.evidence_and_messages.audit_trail), 'Audit trail included');
  ok(item1.evidence_urls.includes('https://storage.micopay.app/evidence/pic1.png'), 'Evidence URLs present');

  console.log('✅ GET /admin/disputes tests passed.');

  // --- TEST C: La resolución desde el panel está desactivada ---
  // Soporte no mueve fondos ni cambia el estado de una operación. La ruta
  // responde 503 para cualquier resolución y no toca trades, disputas, usuarios
  // ni la cadena (MOCK_STELLAR=false y el RPC apunta a un doble que cuenta las
  // peticiones).
  console.log('Testing POST /admin/disputes/:id/resolve is disabled...');

  const resolveNonAdmin = await app.inject({
    method: 'POST',
    url: `/admin/disputes/${dispute1Data.dispute.id}/resolve`,
    headers: { authorization: `Bearer ${buyerToken}` },
    payload: { resolution: 'refund_buyer' },
  });
  ok([401, 403].includes(resolveNonAdmin.statusCode), 'Non-admin still blocked');

  const snapshot = async () => ({
    trades: await db.getMany<any>(
      'SELECT id, status, release_tx_hash, completed_at, secret_enc, secret_nonce FROM trades WHERE id IN ($1, $2, $3) ORDER BY id',
      [trade1.id, trade2.id, trade3.id],
    ),
    disputes: await db.getMany<any>(
      'SELECT id, status, resolution, resolved_by, resolved_at FROM trade_disputes WHERE trade_id IN ($1, $2, $3) ORDER BY id',
      [trade1.id, trade2.id, trade3.id],
    ),
    users: await db.getMany<any>(
      'SELECT id, COALESCE(is_banned, false) AS is_banned FROM users WHERE id IN ($1, $2) ORDER BY id',
      [buyer.id, seller.id],
    ),
  });

  const before = JSON.stringify(await snapshot());

  // Doble del RPC de Soroban: cuenta cada petición que llegue. Resolver una
  // disputa movía fondos por aquí; desactivada, no debe llegar ninguna.
  let rpcCalls = 0;
  const rpcDouble = http.createServer((_req, res) => {
    rpcCalls += 1;
    res.writeHead(503).end();
  });
  const rpcPort = Number(new URL(config.stellarRpcUrl).port);
  await new Promise<void>((resolve) => rpcDouble.listen(rpcPort, '127.0.0.1', resolve));

  const attempts: Array<{ disputeId: string; payload: Record<string, string> }> = [
    { disputeId: dispute1Data.dispute.id, payload: { resolution: 'refund_buyer', note: 'n' } },
    { disputeId: dispute1Data.dispute.id, payload: { resolution: 'buyer_wins' } },
    { disputeId: dispute2Data.dispute.id, payload: { resolution: 'release_seller' } },
    { disputeId: dispute2Data.dispute.id, payload: { resolution: 'seller_wins' } },
    { disputeId: dispute3Data.dispute.id, payload: { resolution: 'ban_party', ban_target: 'seller' } },
    { disputeId: dispute3Data.dispute.id, payload: { resolution: 'ban_seller', outcome: 'release_seller' } },
    { disputeId: dispute3Data.dispute.id, payload: { resolution: 'ban_buyer', outcome: 'refund_buyer' } },
    // Por ID de operación y sin cuerpo válido: también 503
    { disputeId: trade1.id, payload: { resolution: 'release_seller' } },
    { disputeId: dispute1Data.dispute.id, payload: {} },
  ];

  for (const { disputeId, payload } of attempts) {
    const res = await app.inject({
      method: 'POST',
      url: `/admin/disputes/${disputeId}/resolve`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload,
    });
    strictEqual(res.statusCode, 503, `resolve ${JSON.stringify(payload)} → 503`);
    strictEqual(res.json().code, 'DISPUTE_RESOLUTION_DISABLED');
  }

  await new Promise<void>((resolve) => rpcDouble.close(() => resolve()));
  strictEqual(rpcCalls, 0, 'ninguna llamada a la cadena');
  strictEqual(JSON.stringify(await snapshot()), before, 'Trades, disputes and users unchanged');

  const stillOpen = await db.getOne<{ status: string }>('SELECT status FROM trade_disputes WHERE id = $1', [dispute1Data.dispute.id]);
  strictEqual(stillOpen?.status, 'open', 'Dispute stays open');

  console.log('✅ Resolution route disabled; nothing changed.');

  console.log('🎉 All Dispute Resolution Tests Passed Successfully!');
}

runDisputeTests().catch((err) => {
  console.error('❌ Dispute tests failed:', err);
  process.exit(1);
});
