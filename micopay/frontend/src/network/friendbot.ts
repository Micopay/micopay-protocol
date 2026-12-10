import { PROFILE, type NetworkProfile } from './profile';

/**
 * §6.2: la direccion G es la misma en las dos redes, pero en testnet la
 * cuenta no existe hasta que alguien la fondea. Quien llega de mainnet (o
 * estrena cuenta en testnet) se fondea con Friendbot, solo en el perfil que
 * tiene Friendbot: mainnet no tiene, asi que ahi esto no hace nada.
 *
 * Devuelve true si la cuenta ya existia o quedo fondeada.
 */
export async function ensureFundedOnTestnet(
  address: string,
  profile: NetworkProfile = PROFILE,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!profile.friendbotUrl) return false;
  const account = await fetchImpl(`${profile.horizonUrl}/accounts/${address}`);
  if (account.ok) return true;
  if (account.status !== 404) return false;
  const funded = await fetchImpl(`${profile.friendbotUrl}/?addr=${encodeURIComponent(address)}`);
  return funded.ok;
}
