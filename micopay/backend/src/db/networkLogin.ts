/**
 * Plan de testnet §2.2, punto 6: antes de servir, el login de la base tiene
 * que ser el de la red de este backend.
 *
 * EL HUECO: tras el corte 1C, cada login solo ve las filas de su red. Un
 * backend de testnet que arrancara con la URL de mainnet (o al revés) vería y
 * escribiría las filas de la otra red, y la base no lo podría impedir porque el
 * login sí tiene permiso. Un secreto cruzado en la task definition bastaría.
 *
 * LO QUE ESTO ES, Y LO QUE NO: solo se exige en producción. En desarrollo y en
 * CI la base usa otros usuarios y no hay RLS.
 */
export type BackendNetwork = 'public' | 'testnet';

export function expectedDbLogin(network: BackendNetwork): string {
  return network === 'public' ? 'micopay_public' : 'micopay_testnet';
}

export async function assertDbLoginForNetwork(
  currentUser: () => Promise<string | null | undefined>,
  network: BackendNetwork,
  nodeEnv: string,
): Promise<void> {
  if (nodeEnv !== 'production') return;
  const expected = expectedDbLogin(network);
  const actual = await currentUser();
  if (actual !== expected) {
    throw new Error(`Database login is "${actual ?? 'unknown'}" but a ${network} backend must use "${expected}". Check DATABASE_URL.`);
  }
}
