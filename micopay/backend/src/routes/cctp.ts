import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import db from '../db/schema.js';
import { authMiddleware } from '../middleware/auth.middleware.js';

/**
 * Pasa `/cctp/*` al servicio de envios que corre al lado (ver `cctp/`): un
 * contenedor aparte por red, sin puerto publico. Si no contesta, el resto de la
 * API sigue igual.
 *
 * Crear un enlace de pago exige sesion, y el nombre y la cuenta salen de la base:
 * nadie puede pedir dinero con el nombre de otro. `/avisos` no se expone.
 */
const RUTA = /^\/(health|condiciones\/G[A-Z2-7]{55}|envios(\/0x[0-9a-f]{32})?|anuncios(\/0x[0-9a-f]{32})?|cobros\/0x[0-9a-f]{32})$/;

export interface OpcionesCctp {
  /** `STELLAR_NETWORK` de este backend: el servicio rechaza si es de otra red. */
  red: string;
  auth?: preHandlerHookHandler;
  usuario?: (id: string) => Promise<{ username: string; stellar_address: string } | null>;
}

const enLaBase = async (id: string) =>
  (await db.getOne<{ username: string; stellar_address: string }>(
    'SELECT username, stellar_address FROM users WHERE id = $1 AND deleted_at IS NULL', [id])) ?? null;

export function cctpRoutes(upstream: string, { red, auth = authMiddleware as preHandlerHookHandler, usuario = enLaBase }: OpcionesCctp) {
  async function pasar(ruta: string, metodo: string, ip: string, cuerpo?: unknown): Promise<{ codigo: number; datos: unknown }> {
    try {
      const r = await fetch(`${upstream}${ruta}`, {
        method: metodo,
        // La IP que ya resolvio `trustProxy`, no el encabezado del cliente.
        headers: { 'content-type': 'application/json', 'x-real-ip': ip, 'x-cctp-red': red },
        body: metodo === 'POST' ? JSON.stringify(cuerpo ?? {}) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      if (r.status === 421) {
        console.error(`[cctp] ${upstream} es de otra red; este backend es ${red}`);
        return { codigo: 503, datos: { error: 'no-disponible' } };
      }
      return { codigo: r.status, datos: await r.json() };
    } catch {
      return { codigo: 503, datos: { error: 'no-disponible' } };
    }
  }

  return async function (app: FastifyInstance) {
    app.post('/cctp/cobros', { preHandler: auth, bodyLimit: 4096 }, async (request, reply) => {
      const dueno = await usuario((request.user as { id: string }).id);
      if (!dueno) return reply.status(401).send({ error: 'sin-cuenta' });
      const { codigo, datos } = await pasar('/cobros', 'POST', request.ip, {
        neto6: String((request.body as { neto6?: unknown } | null)?.neto6 ?? ''), destino: dueno.stellar_address, usuario: dueno.username,
      });
      return reply.status(codigo).header('cache-control', 'no-store').send(datos);
    });
    app.route({
      method: ['GET', 'POST'],
      url: '/cctp/*',
      bodyLimit: 4096,
      handler: async (request, reply) => {
        const ruta = `/${(request.params as { '*': string })['*']}`;
        if (!RUTA.test(ruta) || (request.method === 'POST') !== (ruta === '/envios' || ruta.startsWith('/anuncios'))) return reply.status(404).send({ error: 'no-existe' });
        const { codigo, datos } = await pasar(ruta, request.method, request.ip, request.body);
        return reply.status(codigo).header('cache-control', 'no-store').send(datos);
      },
    });
  };
}
