import { PROFILE } from '../../network/profile';

/** "12.3400000" de Horizon a unidades de 7 decimales, sin pasar por coma flotante. */
export function a7(decimal: string): bigint {
  const [entero = '0', fraccion = ''] = decimal.split('.');
  return BigInt(entero) * 10_000_000n + BigInt(fraccion.slice(0, 7).padEnd(7, '0'));
}

export interface CuentaStellar { existe: boolean; usdcActivo: boolean; usdc7: bigint; xlmLibre: number }

interface Linea { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string; selling_liabilities?: string; is_authorized?: boolean }

/** Lo que hay que saber de la cuenta MicoPay antes de traer dinero. */
export async function leerCuenta(g: string): Promise<CuentaStellar> {
  const r = await fetch(`${PROFILE.horizonUrl}/accounts/${g}`, { cache: 'no-store' });
  if (r.status === 404) return { existe: false, usdcActivo: false, usdc7: 0n, xlmLibre: 0 };
  if (!r.ok) throw new Error(`Horizon: ${r.status}`);
  const d = (await r.json()) as { subentry_count: number; num_sponsoring?: number; num_sponsored?: number; balances: Linea[] };
  const usdc = d.balances.find((b) => b.asset_code === 'USDC' && b.asset_issuer === PROFILE.usdcIssuer);
  const xlm = Number(d.balances.find((b) => b.asset_type === 'native')?.balance ?? 0);
  const reserva = 0.5 * (2 + d.subentry_count + (d.num_sponsoring ?? 0) - (d.num_sponsored ?? 0));
  return { existe: true, usdcActivo: usdc !== undefined && usdc.is_authorized !== false, usdc7: a7(usdc?.balance ?? '0'), xlmLibre: xlm - reserva };
}
