import type { FastifyInstance } from 'fastify';
import { config } from './config.js';

/**
 * Fase 3 de testnet (§6.1): una sola app habla con dos backends, uno por red.
 * Cada respuesta dice de que red es el servidor, y la app la compara con la
 * red elegida antes de usarla.
 *
 * EL HUECO: un DNS, una URL o un proxy cruzados harian que la app de testnet
 * escribiera en mainnet o al reves, y nadie lo notaria. La app trata una
 * respuesta sin este encabezado como de otra red, asi que va en TODAS: las
 * buenas, los errores, los 404 y los rechazos por limite de peticiones.
 */
export const NETWORK_HEADER = 'X-Micopay-Network';

export function announcedNetwork(): 'PUBLIC' | 'TESTNET' {
  return config.stellarNetwork === 'TESTNET' ? 'TESTNET' : 'PUBLIC';
}

export function registerNetworkAnnounce(app: FastifyInstance): void {
  const network = announcedNetwork();
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header(NETWORK_HEADER, network);
    return payload;
  });
}
