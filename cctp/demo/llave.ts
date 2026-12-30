/**
 * Llaves desechables de testnet en ~/.micopay-cctp/testnet.json, fuera del repo.
 *   npm run llaves                crea las que falten y muestra solo las direcciones
 *   tsx demo/llave.ts plataforma  imprime esa llave para arrancar.sh
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const ARCHIVO = process.env.CCTP_LLAVES ?? join(homedir(), '.micopay-cctp', 'testnet.json');
const llaves = (existsSync(ARCHIVO) ? JSON.parse(readFileSync(ARCHIVO, 'utf8')) : {}) as Record<string, string>;
const nuevas: string[] = [];
llaves.evm ??= generatePrivateKey();
for (const n of ['usuario', 'agente', 'relayer', 'plataforma']) {
  if (!llaves[n]) { const k = Keypair.random(); llaves[n] = k.secret(); nuevas.push(k.publicKey()); }
}
mkdirSync(dirname(ARCHIVO), { recursive: true });
writeFileSync(ARCHIVO, JSON.stringify(llaves, null, 2), { mode: 0o600 });
for (const g of nuevas) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${g}`);
  if (!r.ok) throw new Error(`Friendbot no activo ${g} (${r.status})`);
}
if (process.argv[2] === 'plataforma') console.log(llaves.plataforma);
else {
  console.log(`Archivo: ${ARCHIVO}`);
  console.log(`EVM (pidele USDC y gas de prueba): ${privateKeyToAccount(llaves.evm as `0x${string}`).address}`);
  for (const n of ['usuario', 'agente', 'relayer']) console.log(`${n}: ${Keypair.fromSecret(llaves[n]!).publicKey()}`);
}
