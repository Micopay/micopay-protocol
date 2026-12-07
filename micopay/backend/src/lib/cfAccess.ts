/**
 * A4 · Verificación del JWT de Cloudflare Access (Micopay/micopay-admin#5).
 *
 * EL HUECO
 * Access pone `Cf-Access-Jwt-Assertion` delante de la consola, pero la cabecera
 * la puede escribir cualquiera que llegue al backend sin pasar por Access (otra
 * ruta, otro dominio, un túnel mal configurado). Confiar en que "si trae la
 * cabecera, pasó por Access" es dejar la puerta abierta. Por eso se verifica
 * todo, en cada petición, como pide la guía de Cloudflare:
 * https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - Es: firma RS256 con las llaves públicas del equipo (`/cdn-cgi/access/certs`),
 *   con rotación: si llega un `kid` desconocido se vuelven a pedir las llaves.
 *   Emisor exacto, audiencia de ESTA aplicación, vigencia (`exp`, `nbf`).
 * - Solo RS256. `none`, HS256 y cualquier otro algoritmo se rechazan: un token
 *   de la app (HS256 con nuestro secreto) nunca vale aquí.
 * - No es: autorización. Que el token sea válido solo dice quién es; si esa
 *   persona es un operador activo lo decide `staff_members` (adminConsole.ts).
 */
import { createPublicKey, verify as cryptoVerify, type KeyObject, type JsonWebKey } from 'node:crypto';

export interface AccessIdentity {
  issuer: string;
  subject: string;
  email: string | null;
}

export interface AccessVerifierOptions {
  /** https://<equipo>.cloudflareaccess.com, sin diagonal final. */
  teamDomain: string;
  /** AUD tag de la aplicación en Access. */
  audience: string;
  /** Para pruebas: de dónde salen las llaves. Por defecto, `${teamDomain}/cdn-cgi/access/certs`. */
  fetchJwks?: () => Promise<{ keys: JsonWebKey[] }>;
  /** Para pruebas: reloj en segundos. */
  now?: () => number;
  /** Para pruebas: mínimo entre dos intentos de recarga (con éxito o no). */
  minRefreshMs?: number;
  /** Para pruebas: cuánto duran las llaves antes de refrescarlas. */
  jwksTtlMs?: number;
}

/** El token no sirve: se responde 401. */
export class AccessTokenError extends Error {
  constructor(public readonly reason: string) {
    super(`cf-access: ${reason}`);
  }
}

/** No se pudieron conseguir las llaves: se niega, pero no es culpa del token. */
export class AccessKeysUnavailableError extends Error {}

// Holgura para relojes desfasados entre Cloudflare y este servidor.
const CLOCK_SKEW_S = 30;
// Las llaves se refrescan solas cada 10 min; un `kid` nuevo las refresca antes,
// pero no más de una vez cada 30 s, para que tokens basura no nos hagan
// golpear a Cloudflare en cada petición.
const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 30 * 1000;

function b64urlJson(part: string, what: string): any {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf-8'));
  } catch {
    throw new AccessTokenError(`${what} ilegible`);
  }
}

export function createAccessVerifier(opts: AccessVerifierOptions) {
  const teamDomain = opts.teamDomain.replace(/\/+$/, '');
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const fetchJwks =
    opts.fetchJwks ??
    (async () => {
      const res = await fetch(`${teamDomain}/cdn-cgi/access/certs`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`certs HTTP ${res.status}`);
      return (await res.json()) as { keys: JsonWebKey[] };
    });

  const ttlMs = opts.jwksTtlMs ?? JWKS_TTL_MS;
  const minRefreshMs = opts.minRefreshMs ?? JWKS_MIN_REFRESH_MS;
  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;
  // Cuándo se intentó la última recarga y si falló. Se cuenta el intento,
  // no solo el éxito: si Cloudflare está caído no se le vuelve a preguntar
  // en cada petición.
  let lastAttemptAt = 0;
  let lastAttemptFailed = false;
  let inflight: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    if (!inflight) {
      lastAttemptAt = Date.now();
      inflight = (async () => {
        try {
          const jwks = await fetchJwks();
          const next = new Map<string, KeyObject>();
          for (const jwk of jwks.keys ?? []) {
            const kid = (jwk as any).kid;
            if (typeof kid !== 'string' || jwk.kty !== 'RSA') continue;
            try {
              next.set(kid, createPublicKey({ key: jwk, format: 'jwk' }));
            } catch {
              // Una llave rota no tumba a las demás.
            }
          }
          if (next.size === 0) throw new Error('sin llaves RSA');
          keys = next;
          fetchedAt = Date.now();
          lastAttemptFailed = false;
        } catch (err: any) {
          lastAttemptFailed = true;
          throw new AccessKeysUnavailableError(`cf-access: no hay llaves (${err?.message ?? err})`);
        } finally {
          inflight = null;
        }
      })();
    }
    return inflight;
  }

  async function keyFor(kid: string): Promise<KeyObject> {
    const stale = Date.now() - fetchedAt > ttlMs;
    const mayRetry = Date.now() - lastAttemptAt > minRefreshMs;
    // Rotación: un `kid` que no conocemos puede ser una llave nueva de Cloudflare.
    if ((keys.size === 0 || stale || !keys.has(kid)) && mayRetry) {
      try {
        await refresh();
      } catch (err) {
        // Si Cloudflare no responde, las llaves que ya teníamos siguen
        // valiendo: una caída de ellos no debe sacar al equipo de la consola.
        // Pero si la llave del token no está entre ellas, no se sabe si el
        // token es bueno: eso es "no se pudo verificar" (503), no un 401.
        if (!keys.has(kid)) throw err;
      }
    }
    const key = keys.get(kid);
    if (key) return key;
    // Solo con llaves al día y recién confirmadas se puede decir que el `kid`
    // no existe (401). Si están vencidas o el último intento falló, el token
    // podría ser bueno: "no se pudo verificar" (503).
    if (keys.size === 0 || lastAttemptFailed || Date.now() - fetchedAt > ttlMs) {
      throw new AccessKeysUnavailableError('cf-access: sin llaves para verificar este token');
    }
    throw new AccessTokenError('kid desconocido');
  }

  return async function verifyAccessJwt(token: string | undefined): Promise<AccessIdentity> {
    if (!opts.teamDomain || !opts.audience) {
      throw new AccessKeysUnavailableError('cf-access: falta CF_ACCESS_TEAM_DOMAIN o CF_ACCESS_AUD');
    }
    if (!token) throw new AccessTokenError('sin token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new AccessTokenError('formato');
    const [h, p, s] = parts;

    const header = b64urlJson(h, 'cabecera');
    if (header?.alg !== 'RS256') throw new AccessTokenError(`alg ${header?.alg}`);
    if (typeof header.kid !== 'string' || !header.kid) throw new AccessTokenError('sin kid');

    const key = await keyFor(header.kid);
    const ok = cryptoVerify(
      'sha256',
      Buffer.from(`${h}.${p}`),
      key,
      Buffer.from(s, 'base64url'),
    );
    if (!ok) throw new AccessTokenError('firma inválida');

    // Las claims se leen DESPUÉS de verificar la firma.
    const claims = b64urlJson(p, 'payload');
    if (claims.iss !== teamDomain) throw new AccessTokenError('emisor');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(opts.audience)) throw new AccessTokenError('audiencia de otra aplicación');
    const t = now();
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S <= t) {
      throw new AccessTokenError('vencido');
    }
    if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > t) {
      throw new AccessTokenError('todavía no vale');
    }
    if (typeof claims.sub !== 'string' || !claims.sub) throw new AccessTokenError('sin sub');

    return {
      issuer: claims.iss,
      subject: claims.sub,
      email: typeof claims.email === 'string' ? claims.email : null,
    };
  };
}

export type AccessVerifier = ReturnType<typeof createAccessVerifier>;
