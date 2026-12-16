/**
 * Plan de testnet §2.2, punto 6: antes de servir, el login y la base tienen
 * que ser los de la red de este backend.
 *
 * Testnet tiene su propia base (`micopay_testnet`) en el mismo servidor que la
 * de mainnet (`micopay`), y cada login solo puede conectarse a la suya.
 *
 * EL HUECO: un backend de testnet que arrancara con la URL de mainnet (o al
 * revés) leería y escribiría los datos de la otra red. Un secreto cruzado en
 * la task definition bastaría. El login no alcanza para saberlo: las columnas
 * `network` toman su valor por defecto del login, así que también se exige la
 * base.
 *
 * LO QUE ESTO ES, Y LO QUE NO: solo se exige en producción. En desarrollo y en
 * CI la base usa otros usuarios y otros nombres.
 */
export type BackendNetwork = 'public' | 'testnet';

export function expectedDbLogin(network: BackendNetwork): string {
  return network === 'public' ? 'micopay_public' : 'micopay_testnet';
}

export function expectedDbName(network: BackendNetwork): string {
  return network === 'public' ? 'micopay' : 'micopay_testnet';
}

export interface DbIdentity {
  user: string | null | undefined;
  database: string | null | undefined;
}

export async function assertDbForNetwork(
  identity: () => Promise<DbIdentity | null | undefined>,
  network: BackendNetwork,
  nodeEnv: string,
): Promise<void> {
  if (nodeEnv !== 'production') return;
  const login = expectedDbLogin(network);
  const name = expectedDbName(network);
  const actual = await identity();
  if (actual?.user !== login || actual?.database !== name) {
    throw new Error(
      `Database is "${actual?.database ?? 'unknown'}" as "${actual?.user ?? 'unknown'}" but a ${network} backend must use "${name}" as "${login}". Check DATABASE_URL.`,
    );
  }
}
