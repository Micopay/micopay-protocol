import type { AxiosInstance } from 'axios';
import { ACTIVE_NETWORK, parseNetwork, type StellarNetwork } from './profile';

/**
 * El backend anuncia su red (§6.1): en `/health` (`network`) y en cada
 * respuesta (encabezado `X-Micopay-Network`). La app la compara con la red
 * elegida antes de firmar o escribir.
 *
 * EL HUECO: con dos servidores, un DNS, una URL o un proxy cruzados harian que
 * la app de testnet hablara con mainnet o al reves, y el servidor aceptaria
 * firmas y datos de la otra red sin que nadie lo notara.
 *
 * LO QUE ESTO ES, Y LO QUE NO: fuera de desarrollo, un servidor que no anuncia
 * su red cuenta como de otra red. En desarrollo se deja pasar, para poder usar
 * un backend local viejo.
 */
export const NETWORK_HEADER = 'x-micopay-network';

export class BackendNetworkMismatchError extends Error {
  readonly code = 'NETWORK_MISMATCH';
  constructor(readonly expected: StellarNetwork, readonly actual: string) {
    super(`El servidor es de ${actual}, pero la app esta en ${expected}`);
    this.name = 'BackendNetworkMismatchError';
  }
}

export function backendNetworkMismatch(
  announced: unknown,
  expected: StellarNetwork = ACTIVE_NETWORK,
  strict: boolean = !import.meta.env.DEV,
): { expected: StellarNetwork; actual: string } | null {
  const actual = parseNetwork(announced);
  if (actual === expected) return null;
  if (actual === null && !strict) return null;
  return { expected, actual: actual ?? 'desconocida' };
}

export function assertBackendNetwork(announced: unknown, expected?: StellarNetwork, strict?: boolean): void {
  const mismatch = backendNetworkMismatch(announced, expected, strict);
  if (mismatch) throw new BackendNetworkMismatchError(mismatch.expected, mismatch.actual);
}

interface HeaderBag {
  get?(name: string): unknown;
  [name: string]: unknown;
}

function headerValue(headers: HeaderBag | Headers | undefined | null): unknown {
  if (!headers) return undefined;
  if ((headers as Headers).get instanceof Function) return (headers as Headers).get(NETWORK_HEADER) ?? undefined;
  return (headers as HeaderBag)[NETWORK_HEADER];
}

/** Para `fetch`: lanza si la respuesta viene de un servidor de otra red. */
export function assertResponseNetwork(res: { headers: Headers }): void {
  assertBackendNetwork(headerValue(res.headers));
}

/**
 * Para axios: cada respuesta, buena o de error, se revisa antes de que alguien
 * la use. Se instala antes que cualquier otro interceptor de respuesta.
 */
export function installNetworkCheck(client: AxiosInstance): void {
  client.interceptors.response.use(
    (response) => {
      assertBackendNetwork(headerValue(response.headers as unknown as HeaderBag));
      return response;
    },
    (error) => {
      if (error?.response) assertBackendNetwork(headerValue(error.response.headers as unknown as HeaderBag));
      return Promise.reject(error);
    },
  );
}
