import i18n from '../../i18n';

const mostrar = (n: number, decimales = 2) =>
  n.toLocaleString(i18n.language === 'en' ? 'en-US' : 'es-MX', { minimumFractionDigits: 2, maximumFractionDigits: decimales });
/** Lo que se tiene se redondea hacia abajo y lo que se paga hacia arriba: nunca se promete de mas. */
export const tengo6 = (n: bigint) => mostrar(Math.floor(Number(n) / 1e4) / 100);
export const tengo7 = (n: bigint) => tengo6(n / 10n);
export const pago6 = (n: bigint) => mostrar(Math.ceil(Number(n) / 1e4) / 100);
export const pago7 = (n: bigint) => pago6((n + 9n) / 10n);
export const comision6 = (n: bigint) => mostrar(Number(n) / 1e6, 4);
/** Exacto, como lo muestra la billetera: si no coinciden, la persona desconfia. */
export const exacto6 = (n: bigint) => mostrar(Number(n) / 1e6, 6);
export const corta = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
