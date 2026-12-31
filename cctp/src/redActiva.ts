/**
 * Que red usa este proceso: `CCTP_RED=PUBLIC` o `TESTNET`. Sin decirlo es testnet,
 * para que la demo, `verify` y las pruebas funcionen sin configurar nada. El
 * servicio publicado si la exige (ver `servicio.ts`).
 */
const pedida = process.env.CCTP_RED?.trim() || 'TESTNET';
if (pedida !== 'PUBLIC' && pedida !== 'TESTNET') throw new Error(`CCTP_RED debe ser PUBLIC o TESTNET, no "${pedida}"`);
export const RED_ACTIVA: 'PUBLIC' | 'TESTNET' = pedida;
