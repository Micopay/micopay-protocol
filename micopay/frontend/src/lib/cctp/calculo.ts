import { calcularQuema } from './quema';

/** Menos de 0.5 USDC no lo entrega el servicio. */
const MINIMO6 = 500_000n;

/**
 * Cuanto USDC hay que traer para un retiro. Todo en enteros: 7 decimales en
 * Stellar, 6 en las redes de origen. El servidor vuelve a calcular el total al
 * crear la operacion, con la tasa de ese momento; por eso el margen.
 */
const E14 = 10n ** 14n;
const redondear = (a: bigint, b: bigint) => (a + b / 2n) / b;
const techo = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Total que bloquea el escrow (monto + comisiones), en unidades de 7 decimales. */
export function totalEscrow7(p: { amountMxn: number; providerFeeMxn: number; platformFeeMxn: number; rate: number }): bigint {
  const tasa7 = BigInt(Math.round(p.rate * 1e7));
  if (tasa7 <= 0n) throw new Error('Tasa invalida');
  return redondear(BigInt(p.amountMxn + p.providerFeeMxn) * E14, tasa7) + redondear(BigInt(p.platformFeeMxn) * E14, tasa7);
}

/** Lo que falta en la cuenta MicoPay, con 1 % por si cambia la tasa. En 6 decimales; 0 = ya alcanza, y nunca menos del minimo. */
export function faltante6(total7: bigint, saldo7: bigint): bigint {
  const conMargen = techo(total7 * 101n, 100n);
  if (conMargen <= saldo7) return 0n;
  const falta = techo(conMargen - saldo7, 10n);
  return falta > MINIMO6 ? falta : MINIMO6;
}

export function montoTraer(total7: bigint, saldo7: bigint, bps: number): { amount: bigint; maxFee: bigint } | null {
  const neto = faltante6(total7, saldo7);
  return neto === 0n ? null : calcularQuema(neto, bps);
}
