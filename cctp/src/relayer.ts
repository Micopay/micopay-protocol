import type { Keypair } from '@stellar/stellar-sdk';
import type { Hash, Hex } from 'viem';
import { STELLAR, type Red } from './redes.js';
import { validarMensaje, type Mensaje } from './mensaje.js';
import { ErrorContrato, bytes, dormir, invocar, ledgerActual, leer } from './stellar.js';

export interface Atestado { mensaje: Hex; atestacion: Hex; datos: Mensaje }
interface FilaIris { message?: string; attestation?: string; status?: string; delayReason?: string | null }

/**
 * Una consulta a Iris. null = todavia no. Una transaccion puede traer varias
 * quemas: se devuelve la que valida contra lo esperado, no la primera.
 */
export async function consultarIris(red: Red, tx: Hash, esperado: { destino: string; id?: Hex }): Promise<Atestado | null> {
  const r = await fetch(`${STELLAR.iris}/v2/messages/${red.dominio}?transactionHash=${tx}`);
  if (r.status === 404) return null;
  if (r.status === 429) { await dormir(5 * 60_000); return null; }
  if (!r.ok) return null;
  const { messages = [] } = (await r.json().catch(() => ({}))) as { messages?: FilaIris[] };
  let rechazo: Error | null = null;
  let pendientes = messages.length === 0;
  for (const m of messages) {
    if (m.status !== 'complete' || !m.message?.startsWith('0x') || !m.attestation?.startsWith('0x')) { pendientes = true; continue; }
    try {
      const datos = validarMensaje(m.message as Hex, { dominioOrigen: red.dominio, ...esperado });
      return { mensaje: m.message as Hex, atestacion: m.attestation as Hex, datos };
    } catch (e) { rechazo = e as Error; }
  }
  if (!pendientes && rechazo) throw rechazo;
  return null;
}

export async function esperarAtestacion(red: Red, tx: Hash, esperado: { destino: string; id?: Hex }, limiteMs = 25 * 60_000): Promise<Atestado> {
  const fin = Date.now() + limiteMs;
  while (Date.now() < fin) {
    const a = await consultarIris(red, tx, esperado);
    if (a) return a;
    await dormir(5000);
  }
  throw new Error('Circle todavia no confirma el envio; se puede retomar con `completar`');
}

export const yaLlego = (fuente: string, nonce: Hex) =>
  leer<boolean>(fuente, STELLAR.messageTransmitter, 'is_nonce_used', [bytes(nonce)]);

/** Mensajes rapidos vencen (~24 h); Circle los renueva sin fecha limite. */
export async function vencido(a: Atestado): Promise<boolean> {
  return a.datos.expirationBlock !== 0n && a.datos.expirationBlock <= BigInt(await ledgerActual());
}
export async function renovar(nonce: Hex): Promise<void> {
  const r = await fetch(`${STELLAR.iris}/v2/reattest/${nonce}`, { method: 'POST' });
  if (!r.ok) throw new Error(`Circle no renovo el mensaje (${r.status})`);
}

/** Acuna en Stellar. hash null = ya lo habia completado otra cuenta; no es un error. */
export async function acunar(relayer: Keypair, a: Atestado): Promise<{ hash: string | null }> {
  if (await yaLlego(relayer.publicKey(), a.datos.nonce)) return { hash: null };
  try {
    const { hash } = await invocar(relayer, STELLAR.forwarder, 'mint_and_forward', [bytes(a.mensaje), bytes(a.atestacion)]);
    return { hash };
  } catch (e) {
    if (await yaLlego(relayer.publicKey(), a.datos.nonce)) return { hash: null };
    if (e instanceof ErrorContrato && /trustline|#13\b/i.test(e.message)) throw new Error('La cuenta de destino no puede recibir USDC');
    throw e;
  }
}
