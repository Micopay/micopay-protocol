import db from '../db/schema.js';
import { sendPaymentReceivedNotification } from './push.service.js';

/**
 * "Recibiste dinero" cuando se paga un enlace desde otra red. El servicio de
 * envios sabe que llego y el backend sabe a que telefono avisar: se le pregunta
 * por loopback. Primero se confirma y despues se avisa: si algo falla en medio
 * se pierde un aviso, pero nunca llega dos veces. Los pagos anteriores a esto no
 * traen la marca y no avisan.
 */
interface Pendiente { id: string; destino: string; neto7?: string; tx: string }
type Avisar = typeof sendPaymentReceivedNotification;

const enLaBase = async (cuenta: string) =>
  (await db.getOne<{ id: string }>('SELECT id FROM users WHERE stellar_address = $1 AND deleted_at IS NULL', [cuenta]))?.id ?? null;

/** 25000000 (7 decimales) -> "2.50": hacia abajo, para no prometer de mas. */
export function montoDe7(neto7: string): string {
  const centavos = BigInt(neto7) / 100_000n;
  return `${centavos / 100n}.${(centavos % 100n).toString().padStart(2, '0')}`;
}

export async function revisarAvisosCctp(upstream: string, red: string, avisar: Avisar = sendPaymentReceivedNotification, usuarioDe = enLaBase): Promise<number> {
  const pedir = (ruta: string, method = 'GET') =>
    fetch(`${upstream}${ruta}`, { method, headers: { 'x-cctp-red': red }, signal: AbortSignal.timeout(10_000) });
  const r = await pedir('/avisos');
  if (!r.ok) throw new Error(`avisos: ${r.status}`);
  let enviados = 0;
  for (const p of (await r.json()) as Pendiente[]) {
    if (!(await pedir(`/avisos/${p.id}`, 'POST')).ok) continue;
    try {
      const id = await usuarioDe(p.destino);
      if (id && p.neto7 && (await avisar(id, { amount: montoDe7(p.neto7), asset: 'USDC', txHash: p.tx, senderUsername: null }))) enviados++;
    } catch (e) { console.error(`[cctp] aviso ${p.id.slice(0, 10)}: ${(e as Error).message}`); }
  }
  return enviados;
}

/** Cada 15 s, sin encimarse. Si el servicio no contesta, se escribe una sola vez. */
export function iniciarAvisosCctp(upstream: string, red: string): NodeJS.Timeout {
  let ocupado = false;
  let caido = false;
  const reloj = setInterval(async () => {
    if (ocupado) return;
    ocupado = true;
    try { await revisarAvisosCctp(upstream, red); caido = false; } catch (e) {
      if (!caido) console.error(`[cctp] sin avisos: ${(e as Error).message}`);
      caido = true;
    } finally { ocupado = false; }
  }, 15_000);
  reloj.unref();
  return reloj;
}
