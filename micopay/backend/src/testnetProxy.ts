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
 * que la ve mainnet (`trustProxy: 1` en los dos). Sin upgrades (WebSocket) ni
 * trailers: la API no los usa.
 *
 * Mainnet no espera a testnet (revisión de Codex, fase 2): hay un tope de
 * peticiones en curso y un plazo total por petición, por debajo de los 60 s
 * del ALB. Lo que pase de ahí recibe 503 de inmediato.
 */
import http from 'node:http';

export interface TestnetProxyOptions {
  /** Host público de testnet, sin puerto. */
  host: string;
  /** Backend de testnet en loopback, p. ej. `http://127.0.0.1:3001`. */
  upstream: string;
  /** Puerto de este proceso: el destino nunca puede ser él mismo. */
  selfPort?: number;
  /** Peticiones a testnet en curso a la vez; la siguiente recibe 503. */
  maxInFlight?: number;
  /** Plazo total de una petición, desde que llega hasta que termina la respuesta. */
  deadlineMs?: number;
}

// Encabezados de un solo salto (RFC 9110 §7.6.1). `expect` también: el 100
// Continue ya lo contestó este servidor.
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
  'expect',
]);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function requestHost(req: http.IncomingMessage): string {
  return (req.headers.host ?? '').split(':')[0].trim().toLowerCase();
}

/** Quita los de un salto y los que el propio mensaje nombra en `Connection`. */
export function forwardable(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const named = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (value !== undefined && !HOP_BY_HOP.has(key) && !named.has(key)) out[name] = value;
  }
  return out;
}

function unavailable(res: http.ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  // Habla en nombre de testnet: la app de testnet lo lee como "no disponible",
  // no como un servidor de otra red.
  res.writeHead(503, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-micopay-network': 'TESTNET',
  });
  res.end(JSON.stringify({ code: 'TESTNET_UNAVAILABLE', message: 'Testnet no está disponible en este momento.' }));
}

/**
 * Devuelve una función que atiende la petición si es del host de testnet
 * (y regresa `true`), o la deja pasar a mainnet (y regresa `false`).
 */
export function createTestnetProxy(opts: TestnetProxyOptions) {
  const host = opts.host.trim().toLowerCase();
  const target = new URL(opts.upstream);
  // Solo HTTP en loopback y nunca este mismo proceso: un error de
  // configuración no puede mandar el tráfico de testnet a otro lado.
  if (target.protocol !== 'http:' || !LOOPBACK.has(target.hostname) || !target.port) {
    throw new Error(`TESTNET_PROXY_UPSTREAM must be http://127.0.0.1:<port>, got ${opts.upstream}`);
  }
  if (opts.selfPort !== undefined && Number(target.port) === opts.selfPort) {
    throw new Error('TESTNET_PROXY_UPSTREAM points to this same process');
  }
  const maxInFlight = opts.maxInFlight ?? 64;
  const deadlineMs = opts.deadlineMs ?? 55_000;
  const agent = new http.Agent({ keepAlive: true, maxSockets: maxInFlight });
  let inFlight = 0;

  return function handleTestnet(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!host || requestHost(req) !== host) return false;

    if (inFlight >= maxInFlight) {
      // Sin cola: esperar aquí sería memoria y sockets de mainnet.
      req.resume();
      unavailable(res);
      return true;
    }
    inFlight++;
    let done = false;

    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: req.url,
      headers: forwardable(req.headers),
      agent,
    });

    const deadline = setTimeout(() => {
      upstream.destroy(new Error('testnet deadline'));
      unavailable(res);
    }, deadlineMs);

    upstream.on('response', (answer) => {
      res.writeHead(answer.statusCode ?? 502, forwardable(answer.headers));
      // Una respuesta cortada a la mitad no se completa: el cliente ve el corte.
      answer.on('close', () => {
        if (!answer.complete) res.destroy();
      });
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    upstream.on('error', () => unavailable(res));
    req.on('error', () => upstream.destroy());
    // Cualquier cierre, completo o no, libera el lugar. Si el cliente se fue
    // antes de tiempo, testnet deja de trabajar para nadie.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
      if (done) return;
      done = true;
      inFlight--;
      clearTimeout(deadline);
    });

    req.pipe(upstream);
    return true;
  };
}
