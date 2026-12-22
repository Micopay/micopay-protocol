/**
 * T7 · ¿Este proceso sirve la consola? Falla cerrada.
 *
 * - Mainnet: sí, como hasta ahora. Sin Access configurado, cada petición se
 *   niega (503) en adminConsole.ts.
 * - Testnet: solo con `TESTNET_CONSOLE_ENABLED=true` y con TODO explícito. Los
 *   valores por omisión de mainnet (CONSOLE_ORIGIN) y la conexión del runtime
 *   (consoleDb.ts sin URL propia) no valen aquí: si falta algo, no se registra
 *   ninguna ruta de consola y el problema se informa por nombre, sin valores.
 */
export type ConsoleState = 'on' | 'off' | 'misconfigured';

export interface ConsoleBoot {
  state: ConsoleState;
  /** Qué falta o choca; nombres de variables, nunca sus valores. */
  problems: string[];
}

/** El origen de la consola de mainnet: la de testnet no puede ser la misma. */
export const MAINNET_CONSOLE_ORIGIN = 'https://admin.micopay.com.mx';

const userOf = (url: string): string | null => {
  try {
    return decodeURIComponent(new URL(url).username) || null;
  } catch {
    return null;
  }
};

export function consoleBoot(network: 'public' | 'testnet', env: NodeJS.ProcessEnv = process.env): ConsoleBoot {
  if (network === 'public') return { state: 'on', problems: [] };
  if (env.TESTNET_CONSOLE_ENABLED !== 'true') return { state: 'off', problems: [] };

  const val = (name: string) => (env[name] ?? '').trim();
  const problems: string[] = [];
  for (const name of ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'CONSOLE_ORIGIN', 'CONSOLE_DATABASE_URL', 'CONSOLE_WRITER_DATABASE_URL']) {
    if (!val(name)) problems.push(`${name} sin poner`);
  }
  if (val('CONSOLE_ORIGIN').replace(/\/+$/, '') === MAINNET_CONSOLE_ORIGIN) {
    problems.push('CONSOLE_ORIGIN es el de la consola de mainnet');
  }

  // Cada pool con su login: ni el del runtime ni el mismo para leer y escribir.
  const reader = val('CONSOLE_DATABASE_URL');
  const writer = val('CONSOLE_WRITER_DATABASE_URL');
  const runtimeUser = userOf(val('DATABASE_URL'));
  const readerUser = reader ? userOf(reader) : null;
  const writerUser = writer ? userOf(writer) : null;
  if (reader && !readerUser) problems.push('CONSOLE_DATABASE_URL sin usuario');
  if (writer && !writerUser) problems.push('CONSOLE_WRITER_DATABASE_URL sin usuario');
  if (readerUser && readerUser === runtimeUser) problems.push('CONSOLE_DATABASE_URL usa el login del runtime');
  if (writerUser && writerUser === runtimeUser) problems.push('CONSOLE_WRITER_DATABASE_URL usa el login del runtime');
  if (readerUser && readerUser === writerUser) problems.push('la consola usa el mismo login para leer y escribir');

  return problems.length ? { state: 'misconfigured', problems } : { state: 'on', problems: [] };
}
