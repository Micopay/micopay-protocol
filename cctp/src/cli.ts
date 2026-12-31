import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Keypair } from '@stellar/stellar-sdk';
import { bytesToHex, createWalletClient, http, parseUnits, type Hash, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { EN_MAINNET, REDES, STELLAR, type ClaveRed, type Red } from './redes.js';
import { cadena, calcularQuema, comisionBps, quemar } from './quema.js';
import { acunar, consultarIris, esperarAtestacion, renovar, vencido } from './relayer.js';
import { activarUsdc, bytes, direccion, dormir, i128, invocar, revisarDestino, saldoUsdc } from './stellar.js';
import { xdr } from '@stellar/stellar-sdk';

/** Llaves siempre fuera del repo. Las de testnet son desechables; la de mainnet solo paga la entrega. */
const ARCHIVO = process.env.CCTP_LLAVES ?? join(homedir(), '.micopay-cctp', EN_MAINNET ? 'mainnet.json' : 'testnet.json');
const EVIDENCIA = join(import.meta.dirname, '..', 'evidencia');
/** Escrow de MicoPay en testnet con el USDC de Circle (mismo WASM que mainnet). */
export const ESCROW = 'CC3E43HJSIEE2ZLYRVARAK7FNEEV22QWD6ORNPPVDYZCQWJA2RWZFBT7';

interface Llaves { evm: Hex; usuario: string; agente: string; relayer: string }
function llaves(): Llaves {
  if (!existsSync(ARCHIVO)) throw new Error(`Faltan llaves en ${ARCHIVO} (ver README).`);
  return JSON.parse(readFileSync(ARCHIVO, 'utf8')) as Llaves;
}
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
function guardar(nombre: string, datos: unknown) {
  mkdirSync(EVIDENCIA, { recursive: true });
  writeFileSync(join(EVIDENCIA, `${nombre}.json`), `${JSON.stringify(datos, null, 2)}\n`);
}
function red(clave?: string): Red {
  const r = REDES[clave as ClaveRed];
  if (!r) throw new Error(`--red debe ser una de: ${Object.keys(REDES).join(', ')}`);
  return r;
}

async function terminar(r: Red, tx: Hash, destino: string, id: Hex | undefined, relayer: Keypair) {
  const t0 = Date.now();
  log('Esperando la confirmacion de Circle…');
  let a = await esperarAtestacion(r, tx, { destino, id });
  const segundos = Math.round((Date.now() - t0) / 1000);
  if (await vencido(a)) {
    log('El mensaje vencio; se pide uno nuevo…');
    await renovar(a.datos.nonce);
    do { await dormir(5000); a = (await consultarIris(r, tx, { destino, id })) ?? a; } while (await vencido(a));
  }
  log(`Confirmado en ${segundos} s. Entregando en Stellar…`);
  const { hash } = await acunar(relayer, a);
  log(hash ? `Stellar: ${STELLAR.explorador}/tx/${hash}` : 'Ya lo habia entregado otra cuenta.');
  return { a, hash, segundos };
}

async function bridge(clave: string | undefined, monto: string) {
  const r = red(clave);
  const k = llaves();
  const usuario = Keypair.fromSecret(k.usuario);
  const destino = usuario.publicKey();
  const { amount, maxFee } = calcularQuema(parseUnits(monto, 6), await comisionBps(r));
  await activarUsdc(usuario);
  await revisarDestino(destino, amount * 10n);
  const antes = await saldoUsdc(destino);
  const id = bytesToHex(randomBytes(16));
  const cuenta = privateKeyToAccount(k.evm);
  const wallet = createWalletClient({ account: cuenta, chain: cadena(r), transport: http(r.rpc) });
  log(`${r.nombre} -> Stellar: ${Number(amount) / 1e6} USDC (comision maxima ${Number(maxFee) / 1e6})`);
  const tx = await quemar(r, wallet, { amount, maxFee, destino, id }, (paso, h) => { if (h) log(`${paso}: ${r.explorador}/tx/${h}`); });
  const { a, hash, segundos } = await terminar(r, tx, destino, id, Keypair.fromSecret(k.relayer));
  log(`Saldo en Stellar: ${antes} -> ${await saldoUsdc(destino)}`);
  guardar(r.clave, {
    red: r.clave, origenTx: tx, stellarTx: hash, destino, id, segundosAtestacion: segundos,
    fecha: new Date().toISOString(), mensaje: a.mensaje, atestacion: a.atestacion,
  });
}

/** Cualquiera puede terminar un envio con su propia cuenta de Stellar. */
async function completar(clave: string | undefined, tx: string | undefined, destino: string | undefined) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx ?? '') || !destino) throw new Error('Uso: completar --red base --tx 0x… --destino G…');
  await terminar(red(clave), tx as Hash, destino, undefined, Keypair.fromSecret(process.env.CCTP_RELAYER_SECRET?.trim() || llaves().relayer));
}

/** El mismo USDC que llego: el usuario lo bloquea y el agente lo cobra al entregar el efectivo (simulado). */
async function escrow(clave: string | undefined) {
  const r = red(clave);
  const ev = JSON.parse(readFileSync(join(EVIDENCIA, `${r.clave}.json`), 'utf8')) as { stellarTx: string; destino: string; mensaje: Hex };
  const k = llaves();
  const usuario = Keypair.fromSecret(k.usuario);
  const agente = Keypair.fromSecret(k.agente);
  if (usuario.publicKey() !== ev.destino) throw new Error('La evidencia es de otra cuenta');
  await activarUsdc(agente);
  const { validarMensaje } = await import('./mensaje.js');
  const { neto7 } = validarMensaje(ev.mensaje);
  const fee = neto7 * 8n / 1000n;
  const monto = neto7 - fee;
  const secreto = randomBytes(32);
  const hashSecreto = createHash('sha256').update(secreto).digest();
  log(`El usuario bloquea ${Number(monto) / 1e7} USDC + ${Number(fee) / 1e7} de comision…`);
  const lock = await invocar(usuario, ESCROW, 'lock', [
    direccion(usuario.publicKey()), direccion(agente.publicKey()), i128(monto), i128(fee), xdr.ScVal.scvBytes(hashSecreto), xdr.ScVal.scvU32(120),
  ]);
  log(`bloqueo: ${STELLAR.explorador}/tx/${lock.hash}`);
  const tradeId = bytesToHex(new Uint8Array(lock.valor as Buffer));
  log('El agente entrega el efectivo (simulado) y cobra con el secreto del QR…');
  const rel = await invocar(agente, ESCROW, 'release', [bytes(tradeId), xdr.ScVal.scvBytes(secreto)]);
  log(`liberacion: ${STELLAR.explorador}/tx/${rel.hash}`);
  guardar('escrow', { red: r.clave, contrato: ESCROW, usuario: ev.destino, agente: agente.publicKey(), tradeId, lockTx: lock.hash, releaseTx: rel.hash, forwarder: STELLAR.forwarder });
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { red: { type: 'string' }, monto: { type: 'string', default: '5' }, tx: { type: 'string' }, destino: { type: 'string' } },
});
const cmd = positionals[0];
/** Mueven dinero propio: solo con llaves desechables. En mainnet la consola unicamente termina envios. */
const soloPruebas = () => { if (EN_MAINNET) throw new Error('bridge y escrow solo existen en testnet'); };
const tarea = cmd === 'bridge' ? Promise.resolve().then(soloPruebas).then(() => bridge(values.red, values.monto))
  : cmd === 'completar' ? completar(values.red, values.tx, values.destino)
  : cmd === 'escrow' ? Promise.resolve().then(soloPruebas).then(() => escrow(values.red))
  : Promise.reject(new Error('Uso: bridge --red base [--monto 5] | escrow --red base | completar --red base --tx 0x… --destino G…'));
tarea.catch((e: Error) => { console.error(`ERROR: ${e.message}`); process.exit(1); });
