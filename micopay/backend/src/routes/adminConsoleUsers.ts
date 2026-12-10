/**
 * A5 · Rutas de personas de la consola (Micopay/micopay-admin#6):
 * `/search`, `/users`, `/users/:id`, `/users/:id/trades`.
 *
 * Se registran DENTRO de `adminConsoleRoutes` (routes/adminConsole.ts): heredan
 * la autenticación de Access, `no-store` y el manejador de errores. `/me` vive
 * en ese mismo archivo desde A4.
 *
 * Solo lectura, con el login de la consola (db/consoleDb.ts), que después del
 * corte 1C ve las dos redes. El registro de consultas (`user.viewed`, `search.performed`)
 * es A7.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { consoleDb as db } from '../db/consoleDb.js';
import { decodeCursor, listTrades, type AdminNetwork, type TradeFilter } from '../services/adminTrades.service.js';
import { getUserDetail, listUsers, search, userExists } from '../services/adminUsers.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILTERS: readonly TradeFilter[] = ['all', 'open', 'attention'];
/** Lo más largo que se busca es una dirección Stellar (56) o un UUID (36). */
const QUERY_MAX = 100;

function badRequest(reply: FastifyReply, message: string) {
  return reply.status(400).send({ message });
}

function notFound(reply: FastifyReply) {
  return reply.status(404).send({ message: 'Usuario no encontrado.' });
}

function validCursor(cursor: string | undefined): boolean {
  try {
    decodeCursor(cursor);
    return true;
  } catch {
    return false;
  }
}

export async function adminUsersRoutes(app: FastifyInstance) {
  app.get('/search', async (request, reply) => {
    const q = ((request.query as Record<string, string | undefined>).q ?? '').trim();
    if (!q) return badRequest(reply, 'Escribe qué buscar.');
    if (q.length > QUERY_MAX) return badRequest(reply, 'La búsqueda es demasiado larga.');
    return search(db, q);
  });

  app.get('/users', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const q = (query.q ?? '').trim();
    if (q.length > QUERY_MAX) return badRequest(reply, 'La búsqueda es demasiado larga.');
    if (!validCursor(query.cursor)) return badRequest(reply, 'Página no válida.');
    return listUsers(db, { q: q || null, cursor: query.cursor ?? null });
  });

  app.get('/users/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID.test(id)) return notFound(reply);
    const user = await getUserDetail(db, id);
    return user ?? notFound(reply);
  });

  app.get('/users/:id/trades', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, string | undefined>;
    if (!UUID.test(id)) return notFound(reply);

    // Una persona puede operar en las dos redes: la lista siempre es de una sola.
    const network: AdminNetwork | null =
      query.network === undefined || query.network === '' ? 'public'
        : query.network === 'public' || query.network === 'testnet' ? query.network : null;
    if (!network) return badRequest(reply, 'Red no válida.');
    const filter = (query.filter ?? 'all') as TradeFilter;
    if (!FILTERS.includes(filter)) return badRequest(reply, 'Filtro no válido.');
    if (!validCursor(query.cursor)) return badRequest(reply, 'Página no válida.');
    if (!(await userExists(db, id))) return notFound(reply);

    return listTrades(db, { network, filter, cursor: query.cursor ?? null, userId: id });
  });
}
