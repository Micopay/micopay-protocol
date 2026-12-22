/**
 * A5 · Rutas de personas de la consola (Micopay/micopay-admin#6):
 * `/search`, `/users`, `/users/:id`, `/users/:id/trades`.
 *
 * Se registran DENTRO de `adminConsoleRoutes` (routes/adminConsole.ts): heredan
 * la autenticación de Access, `no-store` y el manejador de errores. `/me` vive
 * en ese mismo archivo desde A4.
 *
 * Lee con el login de la consola (db/consoleDb.ts), que después del corte 1C
 * ve las dos redes. Abrir una ficha y buscar dejan su evento de actividad (A7)
 * antes de entregar el resultado. Las notas (A6) son la única escritura.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { consoleDb as db, consoleWrite } from '../db/consoleDb.js';
import { decodeCursor, listTrades, type AdminNetwork, type TradeFilter } from '../services/adminTrades.service.js';
import { getUserDetail, listUsers, search, searchKind, userExists } from '../services/adminUsers.service.js';
import { resolveOwnNetwork, servesRow } from './consoleNetwork.js';
import type { StaffMember } from '../services/staff.service.js';
import { addNote, listActivity, listNotes, NOTE_MAX, recordActivity } from '../services/consoleActivity.service.js';

const SEARCH_LABEL = { id: 'ID', address: 'Wallet', phone: 'Teléfono', username: 'Usuario' } as const;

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

/** Se guarda qué tipo de búsqueda fue y cuántos resultados dio; nunca el texto. */
function logSearch(staff: StaffMember, q: string, results: number) {
  const detail = `${SEARCH_LABEL[searchKind(q)]} · ${results} resultado${results === 1 ? '' : 's'}`;
  return consoleWrite((tx) => recordActivity(tx, staff, { action: 'search.performed', detail }));
}

export async function adminUsersRoutes(app: FastifyInstance) {
  app.get('/search', async (request, reply) => {
    const q = ((request.query as Record<string, string | undefined>).q ?? '').trim();
    if (!q) return badRequest(reply, 'Escribe qué buscar.');
    if (q.length > QUERY_MAX) return badRequest(reply, 'La búsqueda es demasiado larga.');
    const found = await search(db, q);
    // Una operación de otra red no existe para esta consola (T7).
    const result = { ...found, trades: found.trades.filter((t) => servesRow(t.network)) };
    await logSearch(request.staff!, q, result.users.length + result.trades.length);
    return result;
  });

  app.get('/users', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const q = (query.q ?? '').trim();
    if (q.length > QUERY_MAX) return badRequest(reply, 'La búsqueda es demasiado larga.');
    if (!validCursor(query.cursor)) return badRequest(reply, 'Página no válida.');
    const page = await listUsers(db, { q: q || null, cursor: query.cursor ?? null });
    if (q && !query.cursor) await logSearch(request.staff!, q, page.items.length);
    return page;
  });

  app.get('/users/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID.test(id)) return notFound(reply);
    const user = await getUserDetail(db, id);
    if (!user) return notFound(reply);
    await consoleWrite((tx) =>
      recordActivity(tx, request.staff!, { action: 'user.viewed', entity: { type: 'user', id }, userId: id }),
    );
    return user;
  });

  app.get('/users/:id/notes', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID.test(id) || !(await userExists(db, id))) return notFound(reply);
    return listNotes(db, id);
  });

  app.post('/users/:id/notes', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!UUID.test(id) || !(await userExists(db, id))) return notFound(reply);
    const raw = (request.body as { text?: unknown } | null)?.text;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return badRequest(reply, 'Escribe la nota.');
    if (text.length > NOTE_MAX) return badRequest(reply, `La nota no puede pasar de ${NOTE_MAX} caracteres.`);
    const note = await consoleWrite((tx) => addNote(tx, request.staff!, id, text));
    return reply.status(201).send(note);
  });

  app.get('/activity', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    if (query.userId && !UUID.test(query.userId)) return badRequest(reply, 'Persona no válida.');
    if (!validCursor(query.cursor)) return badRequest(reply, 'Página no válida.');
    return listActivity(db, { userId: query.userId ?? null, cursor: query.cursor ?? null });
  });

  app.get('/users/:id/trades', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, string | undefined>;
    if (!UUID.test(id)) return notFound(reply);

    // Una persona puede operar en las dos redes; esta consola ve la de su proceso.
    const network: AdminNetwork | null = resolveOwnNetwork(query.network);
    if (!network) return badRequest(reply, 'Red no válida.');
    const filter = (query.filter ?? 'all') as TradeFilter;
    if (!FILTERS.includes(filter)) return badRequest(reply, 'Filtro no válido.');
    if (!validCursor(query.cursor)) return badRequest(reply, 'Página no válida.');
    if (!(await userExists(db, id))) return notFound(reply);

    return listTrades(db, { network, filter, cursor: query.cursor ?? null, userId: id });
  });
}
