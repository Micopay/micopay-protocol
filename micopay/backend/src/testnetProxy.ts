/**
 * Fase 2 del plan de testnet: `api-testnet.micopay.app` entra por el mismo ALB
 * y el mismo target group que mainnet. Este proceso, el de mainnet, lo pasa
 * al contenedor de testnet que corre al lado, en localhost.
 *
 * EL HUECO: si testnet tuviera su propio target group en el servicio, un
 * testnet caído dejaría ese target group insano y ECS reemplazaría la tarea
 * entera, con mainnet adentro (plan §2.1, H11). Así, la salud del target group
 * depende solo de mainnet.
 *
 * LO QUE ESTO ES, Y LO QUE NO: un pase de bytes por host, antes de Fastify, sin
 * leer ni cambiar el cuerpo. No es un balanceador: si testnet no responde, el
 * host de testnet recibe 503 y nunca cae a mainnet. Los encabezados de
 * reenvío del ALB pasan tal cual, para que testnet vea la IP del cliente igual
 * que la ve mainnet (`trustProxy: 1` en los dos).
 */
import http from 'node:http';

export interface TestnetProxyOptions {
  /** Host público de testnet, sin puerto. */
  host: string;
  /** Backend de testnet, p. ej. `http://127.0.0.1:3001`. */
  upstream: string;
  /** Tiempo sin actividad en el socket hacia testnet antes de rendirse. */
  timeoutMs?: number;
}

// Encabezados de un solo salto: no se reenvían (RFC 9110 §7.6.1).
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authenticate',
  'proxy-authorization',
]);

export function requestHost(req: http.IncomingMessage): string {
  return (req.headers.host ?? '').split(':')[0].trim().toLowerCase();
}

function forwardable(headers: http.IncomingHttpHeaders | http.OutgoingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

const UNAVAILABLE = JSON.stringify({
  code: 'TESTNET_UNAVAILABLE',
  message: 'Testnet no está disponible en este momento.',
});

/**
 * Devuelve una función que atiende la petición si es del host de testnet
 * (y regresa `true`), o la deja pasar a mainnet (y regresa `false`).
 */
export function createTestnetProxy(opts: TestnetProxyOptions) {
  const host = opts.host.trim().toLowerCase();
  const target = new URL(opts.upstream);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });

  return function handleTestnet(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!host || requestHost(req) !== host) return false;

    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: forwardable(req.headers),
        agent,
        timeout: timeoutMs,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, forwardable(answer.headers));
        answer.pipe(res);
      },
    );

    upstream.on('timeout', () => upstream.destroy(new Error('testnet timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(UNAVAILABLE);
      } else {
        res.destroy();
      }
    });
    // El cliente se fue antes de la respuesta: no dejar la petición colgada.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });

    req.pipe(upstream);
    return true;
  };
}
