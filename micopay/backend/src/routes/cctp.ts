import type { FastifyInstance } from 'fastify';

/**
 * Pasa `/cctp/*` al servicio de envios que corre al lado (ver `cctp/`). Solo en
 * el backend de testnet: es un contenedor aparte, sin puerto publico, y si no
 * contesta el resto de la API sigue igual.
 */
const RUTA = /^\/(health|(envios|cobros)(\/0x[0-9a-f]{32})?)$/;

export function cctpRoutes(upstream: string) {
  return async function (app: FastifyInstance) {
    app.route({
      method: ['GET', 'POST'],
      url: '/cctp/*',
      bodyLimit: 4096,
      handler: async (request, reply) => {
        const ruta = `/${(request.params as { '*': string })['*']}`;
        if (!RUTA.test(ruta)) return reply.status(404).send({ error: 'no-existe' });
        try {
          const r = await fetch(`${upstream}${ruta}`, {
            method: request.method,
            // La IP que ya resolvio `trustProxy`, no el encabezado del cliente.
            headers: { 'content-type': 'application/json', 'x-real-ip': request.ip },
            body: request.method === 'POST' ? JSON.stringify(request.body ?? {}) : undefined,
            signal: AbortSignal.timeout(15_000),
          });
          return reply.status(r.status).header('cache-control', 'no-store').send(await r.json());
        } catch {
          return reply.status(503).send({ error: 'no-disponible' });
        }
      },
    });
  };
}
