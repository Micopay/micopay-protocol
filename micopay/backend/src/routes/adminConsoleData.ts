/**
 * Rutas de datos de la consola: operaciones (B5) y agentes (B6, B7).
 *
 * Se registran DENTRO de `adminConsoleRoutes` (routes/adminConsole.ts), así
 * heredan la autenticación de Access, `no-store` y el manejador de errores.
 * Cada línea tiene su propio plugin para no editar todos el mismo archivo.
 *
 * Solo lectura, con el login de la consola (db/consoleDb.ts). La cadena solo
 * se lee para la red de este backend: ninguna lectura cruza redes. Abrir una
 * operación deja su evento `trade.viewed` (A7) antes de entregarla; abrir la
 * lista de agentes o el mapa, `agents.viewed` y `agents.map_viewed` (T13).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { consoleDb as db, consoleWrite } from '../db/consoleDb.js';
import { recordActivity } from '../services/consoleActivity.service.js';
import { config } from '../config.js';
import {
  decodeCursor,
  getTradeDetail,
  listTrades,
  type AdminNetwork,
  type TradeFilter,
} from '../services/adminTrades.service.js';
import { listAgentMap, agentAccountState, agentMapParams, AGENT_MAP_SQL, type AgentMapRow } from '../services/agentMap.service.js';
import { evaluateAgentReadiness, readHorizonAccount } from '../services/agentReadiness.service.js';
import { readEscrowTrade } from '../services/stellar.service.js';
import { escrowContractForTrade } from '../services/escrowContract.js';
import { contractTradeIdFor } from '../services/lockAttempt.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILTERS: readonly TradeFilter[] = ['all', 'open', 'attention'];

/** Red de este backend, en el vocabulario de la consola. */
export function backendNetwork(): AdminNetwork {
  return config.stellarNetwork.toUpperCase() === 'PUBLIC' ? 'public' : 'testnet';
}

/** Activo con el que se juzga a un agente: el del escrow en la red del backend; XLM en la otra. */
function agentAsset(network: AdminNetwork): { code: string; issuer: string | null } {
  if (network !== backendNetwork()) return { code: 'XLM', issuer: null };
  const code = config.escrowAsset.trim().toUpperCase();
  return code === 'XLM' ? { code, issuer: null } : { code, issuer: config.escrowAssetIssuers[code] ?? null };
}

function badRequest(reply: FastifyReply, message: string) {
  return reply.status(400).send({ message });
}

function parseNetwork(raw: unknown): AdminNetwork | null {
  if (raw === undefined || raw === '') return 'public';
  return raw === 'public' || raw === 'testnet' ? raw : null;
}

export async function adminTradesRoutes(app: FastifyInstance) {
  app.get('/trades', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const network = q.network === 'unverified' ? 'unverified' : parseNetwork(q.network);
    if (!network) return badRequest(reply, 'Red no válida.');
    const filter = (q.filter ?? 'all') as TradeFilter;
    if (!FILTERS.includes(filter)) return badRequest(reply, 'Filtro no válido.');
    try {
      decodeCursor(q.cursor);
    } catch {
      return badRequest(reply, 'Página no válida.');
    }
    return listTrades(db, { network, filter, cursor: q.cursor ?? null });
  });

  app.get('/trades/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID.test(id)) return reply.status(404).send({ message: 'No existe.' });

    // La consola abre una operación sin saber su red: se toma la de la fila.
    const row = await db.getOne<{ network: string | null }>('SELECT network FROM trades WHERE id = $1', [id]);
    if (!row) return reply.status(404).send({ message: 'No existe.' });
    const network: AdminNetwork | 'unverified' =
      row.network === 'public' || row.network === 'testnet' ? row.network : 'unverified';
    const sameNetwork = network === backendNetwork();
    const own = sameNetwork && !config.mockStellar;
    // El contrato de una fila legacy sale de la configuración de esta red; de la otra no se sabe.
    const legacyContract = sameNetwork
      ? (t: { escrow_contract_id: string | null; asset_code: string | null }) => {
        try { return escrowContractForTrade(t); } catch { return null; }
      }
      : undefined;

    const detail = await getTradeDetail(db, id, network, own ? {
      legacyContract,
      capabilities: (t) => {
        const contract = escrowContractForTrade(t);
        return {
          decline: config.escrowDeclineContractIds.includes(contract),
          reportPaid: config.escrowPaidReportContractIds.includes(contract),
        };
      },
      readChain: async (t) => (await readEscrowTrade({
        contractId: escrowContractForTrade(t),
        tradeIdBytes: Buffer.from(contractTradeIdFor(t.secret_hash), 'hex'),
      })).trade,
    } : { legacyContract });
    if (!detail) return reply.status(404).send({ message: 'No existe.' });
    await consoleWrite((tx) =>
      recordActivity(tx, request.staff!, {
        action: 'trade.viewed',
        entity: { type: 'trade', id },
        network: network === 'unverified' ? null : network,
      }),
    );
    return detail;
  });
}

export async function adminAgentsRoutes(app: FastifyInstance) {
  const mapFor = (network: AdminNetwork) => listAgentMap({
    network,
    asset: agentAsset(network),
    query: (sql, params) => db.getMany<AgentMapRow>(sql, params),
  });

  app.get('/agents', async (request, reply) => {
    const network = parseNetwork((request.query as Record<string, string | undefined>).network);
    if (!network) return badRequest(reply, 'Red no válida.');
    const points = await mapFor(network);
    await consoleWrite((tx) => recordActivity(tx, request.staff!, { action: 'agents.viewed', network }));
    // Pocos agentes: una sola página. Sin coordenadas, que son del mapa.
    return { items: points.map(({ lat: _lat, lng: _lng, ...agent }) => agent), nextCursor: null };
  });

  app.get('/agents/map', async (request, reply) => {
    const network = parseNetwork((request.query as Record<string, string | undefined>).network);
    if (!network) return badRequest(reply, 'Red no válida.');
    const points = await mapFor(network);
    // Un evento por apertura, sin coordenadas ni zona.
    await consoleWrite((tx) => recordActivity(tx, request.staff!, { action: 'agents.map_viewed', network }));
    return points;
  });

  app.get('/agents/:id/readiness', async (request, reply) => {
    const { id } = request.params as { id: string };
    const network = parseNetwork((request.query as Record<string, string | undefined>).network);
    if (!network) return badRequest(reply, 'Red no válida.');
    if (!UUID.test(id)) return reply.status(404).send({ message: 'No existe.' });

    const sql = AGENT_MAP_SQL.replace('ORDER BY u.username ASC', 'AND u.id = $3');
    const agent = await db.getOne<AgentMapRow>(sql, [...agentMapParams(), id]);
    if (!agent) return reply.status(404).send({ message: 'No existe.' });

    const horizon = agent.stellar_address ? await readHorizonAccount(network, agent.stellar_address) : null;
    return evaluateAgentReadiness({
      network,
      asset: agentAsset(network),
      account: agentAccountState(agent),
      horizon,
      checkedAt: new Date(),
    });
  });
}
