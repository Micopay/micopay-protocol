/**
 * El agente de la demo local. Es una persona simulada: su identidad se aprueba
 * a mano en la base local y el efectivo no existe. Lo que hace en la cadena
 * (cobrar del escrow) si es real, en testnet.
 *   npm run agente -- alta [lat lng]   lo registra y lo pone en linea
 *   npm run agente -- cobrar "micopay://release?…"   escanea el QR y cobra
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { activarUsdc } from '../src/stellar.js';

const API = process.env.MICOPAY_API ?? 'http://localhost:3002';
const llaves = JSON.parse(readFileSync(process.env.CCTP_LLAVES ?? join(homedir(), '.micopay-cctp', 'testnet.json'), 'utf8')) as { agente: string };
const kp = Keypair.fromSecret(llaves.agente);

async function api<T = Record<string, never>>(metodo: string, ruta: string, cuerpo?: unknown, token?: string): Promise<T> {
  const r = await fetch(`${API}${ruta}`, {
    method: metodo,
    headers: { ...(cuerpo !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
  });
  const d = await r.json().catch(() => ({})) as { message?: string };
  if (!r.ok) throw new Error(`${metodo} ${ruta}: ${r.status} ${d.message ?? ''}`);
  return d as T;
}
const reto = async () => {
  const { challenge } = await api<{ challenge: string }>('POST', '/auth/challenge', { stellar_address: kp.publicKey() });
  return { stellar_address: kp.publicKey(), challenge, signature: kp.sign(Buffer.from(challenge)).toString('base64') };
};
async function entrar(): Promise<string> {
  await api('POST', '/users/register', { username: 'dona_lupe', ...(await reto()) }).catch((e: Error) => { if (!e.message.includes('409')) throw e; });
  return (await api<{ token: string }>('POST', '/auth/token', await reto())).token;
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === 'alta') {
  await activarUsdc(kp);
  const token = await entrar();
  await api('PATCH', '/merchants/me/location', { latitude: Number(a ?? 19.4326), longitude: Number(b ?? -99.1332), area_label: 'Centro', meeting_point: 'Abarrotes Lupe' }, token);
  await api('PUT', '/merchants/me/config', { rate_percent: 1, min_trade_mxn: 100, max_trade_mxn: 5000, daily_cap_mxn: 50000 }, token);
  await api('POST', '/merchants/me/enroll', {}, token);
  // Identidad simulada, solo en la base local.
  const g = kp.publicKey();
  execFileSync('docker', ['exec', 'micopay-cctp-pg', 'psql', '-q', '-U', 'postgres', '-d', 'micopay_cctp', '-c',
    `UPDATE users SET kyc_provider = 'didit', kyc_level = 1 WHERE stellar_address = '${g}';
     INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, approved_at)
     SELECT 'demo-' || id, id, 1, 'approved', 'sandbox', now() FROM users WHERE stellar_address = '${g}' ON CONFLICT (session_id) DO NOTHING;`]);
  await api('POST', '/merchants/me/activate', {}, token);
  await api('PATCH', '/users/me/availability', { availability: 'online' }, token);
  console.log('Agente dona_lupe en linea.');
} else if (cmd === 'cobrar' && a) {
  const qr = new URL(a).searchParams;
  const id = qr.get('trade_id');
  const token = await entrar();
  await api('POST', `/trades/${id}/merchant-confirm`, { claim_token: qr.get('claim_token') }, token);
  console.log('QR valido. El agente entrega el efectivo (simulado) y cobra…');
  const p = await api<{ xdr: string; network_passphrase: string }>('POST', `/trades/${id}/complete/prepare`, {}, token);
  const tx = TransactionBuilder.fromXDR(p.xdr, p.network_passphrase);
  tx.sign(kp);
  const r = await api<{ release_tx_hash: string; status: string }>('POST', `/trades/${id}/complete`, { signed_xdr: tx.toXDR() }, token);
  console.log(`${r.status}: https://stellar.expert/explorer/testnet/tx/${r.release_tx_hash}`);
} else {
  console.error('Uso: agente alta [lat lng] | agente cobrar "<contenido del QR>"');
  process.exit(1);
}
