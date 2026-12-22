/**
 * B5 y A10 · Rutas de casos de la consola: `GET /cases`, `POST /cases/:id/take`
 * y `POST /cases/:id/close` (Micopay/micopay-admin#15 y #11).
 *
 * Se registran DENTRO de `adminConsoleRoutes`: heredan la autenticación de
 * Access, el `Origin` exigido en las escrituras, `no-store` y el manejador de
 * errores. La lista lee con el login de la consola; tomar y cerrar escriben
 * con `consoleWrite`, solo en `support_cases` y su evento de actividad.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { consoleDb as db, consoleWrite } from '../db/consoleDb.js';
import type { TxClient } from '../db/schema.js';
import {
  CASE_STATUSES,
  CLOSE_NOTE_MAX,
  CLOSE_REASONS,
  CaseConflict,
  closeCase,
  getCase,
  listCases,
  takeCase,
  type CaseItem,
  type CaseStatus,
  type CloseReason,
} from '../services/supportCases.service.js';
import { CASE_KINDS, type CaseKind } from '../services/supportCases.rules.js';
import { processNetwork, resolveOwnNetwork } from './consoleNetwork.js';

function badRequest(reply: FastifyReply, message: string) {
  return reply.status(400).send({ message });
}

export async function adminCasesRoutes(app: FastifyInstance) {
  app.get('/cases', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const network = resolveOwnNetwork(q.network);
    if (!network) return badRequest(reply, 'Red no válida.');
    if (q.kind && !CASE_KINDS.includes(q.kind as CaseKind)) return badRequest(reply, 'Tipo no válido.');
    if (q.status && !CASE_STATUSES.includes(q.status as CaseStatus)) return badRequest(reply, 'Estado no válido.');
    return listCases(db, {
      network,
      kind: (q.kind as CaseKind) || null,
      status: (q.status as CaseStatus) || null,
    });
  });

  // Lee el caso con el login de la consola (el de escritura no ve operaciones),
  // escribe con `consoleWrite` y devuelve el caso como queda. Las condiciones
  // del UPDATE cubren lo que cambie entre la lectura y la escritura: 409.
  async function act(
    reply: FastifyReply,
    id: string,
    write: (tx: TxClient, current: CaseItem) => Promise<void>,
  ) {
    const current = await getCase(db, id);
    // Un caso de otra red no existe para este backend (T7).
    if (!current || current.network !== processNetwork()) return reply.status(404).send({ message: 'No existe.' });
    try {
      await consoleWrite((tx) => write(tx, current));
    } catch (err) {
      if (err instanceof CaseConflict) return reply.status(409).send({ message: err.userMessage });
      throw err;
    }
    return getCase(db, id);
  }

  app.post('/cases/:id/take', async (request, reply) => {
    const { id } = request.params as { id: string };
    return act(reply, id, (tx, current) => takeCase(tx, request.staff!, current));
  });

  app.post('/cases/:id/close', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: unknown; note?: unknown };
    if (!CLOSE_REASONS.includes(body.reason as CloseReason)) return badRequest(reply, 'Elige un motivo de cierre.');
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (!note) return badRequest(reply, 'Escribe una nota de cierre.');
    if (note.length > CLOSE_NOTE_MAX) return badRequest(reply, `La nota no puede pasar de ${CLOSE_NOTE_MAX} caracteres.`);
    return act(reply, id, (tx, current) => closeCase(tx, request.staff!, current, body.reason as CloseReason, note));
  });
}
