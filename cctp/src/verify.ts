/**
 * Comprueba la evidencia guardada contra las redes publicas. Sin llaves ni
 * fondos. Horizon guarda las transacciones de testnet hasta que la red se reinicia.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TransactionBuilder, scValToNative, type Transaction } from '@stellar/stellar-sdk';
import { bytesToHex, decodeFunctionData, type Hash, type Hex } from 'viem';
import { REDES, STELLAR, TOKEN_MESSENGER, type ClaveRed } from './redes.js';
import { cliente, messengerAbi } from './quema.js';
import { armarHook, contratoABytes32, validarMensaje } from './mensaje.js';

const DIR = join(import.meta.dirname, '..', 'evidencia');
let fallas = 0;
const revisar = (ok: boolean, que: string) => { if (!ok) fallas++; console.log(`  ${ok ? 'PASA ' : 'FALLA'} ${que}`); };
const igual = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hex = (b: unknown): Hex => bytesToHex(new Uint8Array(b as Buffer));

async function llamada(hash: string) {
  const r = await fetch(`${STELLAR.horizon}/transactions/${hash}`);
  if (!r.ok) throw new Error(`Horizon no tiene ${hash} (${r.status})`);
  const t = (await r.json()) as { successful: boolean; ledger: number; envelope_xdr: string };
  const tx = TransactionBuilder.fromXDR(t.envelope_xdr, STELLAR.passphrase) as Transaction;
  const op = tx.operations[0];
  if (op?.type !== 'invokeHostFunction') throw new Error(`${hash} no llama a un contrato`);
  const inv = op.func.invokeContract();
  const { Address } = await import('@stellar/stellar-sdk');
  return {
    exito: t.successful, ledger: t.ledger, fuente: tx.source, contrato: Address.fromScAddress(inv.contractAddress()).toString(),
    fn: inv.functionName().toString(), args: inv.args().map((a) => scValToNative(a) as unknown),
  };
}

interface Cruce { red: ClaveRed; origenTx: Hash; stellarTx: string | null; destino: string; id: Hex; mensaje: Hex; atestacion: Hex }

async function verificarCruce(e: Cruce) {
  const red = REDES[e.red];
  console.log(`\n${red.nombre} -> Stellar\n  ${red.explorador}/tx/${e.origenTx}\n  https://stellar.expert/explorer/testnet/tx/${e.stellarTx}`);
  const m = validarMensaje(e.mensaje, { dominioOrigen: red.dominio, destino: e.destino, id: e.id });
  const pub = cliente(red);
  const [recibo, tx] = await Promise.all([pub.getTransactionReceipt({ hash: e.origenTx }), pub.getTransaction({ hash: e.origenTx })]);
  revisar(recibo.status === 'success' && igual(tx.to ?? '', TOKEN_MESSENGER), 'el USDC salio por el contrato oficial de Circle');
  const { args } = decodeFunctionData({ abi: messengerAbi, data: tx.input });
  const [amount, dominio, receptor, token, llamador, , , hook] = args as readonly [bigint, number, Hex, string, Hex, bigint, number, Hex];
  const fw = contratoABytes32(STELLAR.forwarder);
  revisar(amount === m.amount && igual(token, red.usdc), `monto y token coinciden: ${Number(m.amount) / 1e6} USDC`);
  revisar(dominio === 27 && receptor === fw && llamador === fw, 'destino: el reenviador de Circle en Stellar');
  revisar(igual(hook, armarHook(e.destino, e.id)), `cuenta de destino ${e.destino.slice(0, 6)}…${e.destino.slice(-4)}`);
  if (!e.stellarTx) { revisar(false, 'sin transaccion de Stellar'); return null; }
  const s = await llamada(e.stellarTx);
  revisar(s.exito && s.contrato === STELLAR.forwarder && s.fn === 'mint_and_forward', 'entregado en Stellar con mint_and_forward');
  revisar(hex(s.args[0]) === e.mensaje && hex(s.args[1]) === e.atestacion, `es el mismo mensaje; llegaron ${Number(m.neto7) / 1e7} USDC`);
  return { ledger: s.ledger, neto7: m.neto7, destino: e.destino };
}

const leer = <T>(n: string): T | null => {
  const f = join(DIR, `${n}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as T) : null;
};

const llegadas = new Map<string, { ledger: number; neto7: bigint; destino: string }>();
const sinProbar: string[] = [];
for (const clave of Object.keys(REDES) as ClaveRed[]) {
  const e = leer<Cruce>(clave);
  if (!e) { sinProbar.push(REDES[clave].nombre); continue; }
  try { const l = await verificarCruce(e); if (l) llegadas.set(clave, l); } catch (x) { revisar(false, (x as Error).message); }
}

const c = leer<{ red: string; contrato: string; usuario: string; agente: string; tradeId: Hex; lockTx: string; releaseTx: string }>('escrow');
if (c) {
  console.log(`\nSalida a efectivo (escrow ${c.contrato})\n  https://stellar.expert/explorer/testnet/tx/${c.lockTx}\n  https://stellar.expert/explorer/testnet/tx/${c.releaseTx}`);
  try {
    const [l, r] = await Promise.all([llamada(c.lockTx), llamada(c.releaseTx)]);
    const llegada = llegadas.get(c.red);
    const [vendedor, comprador, monto, fee, hashSecreto] = l.args as [string, string, bigint, bigint, Buffer];
    revisar(l.exito && l.contrato === c.contrato && l.fn === 'lock', 'el USDC se bloqueo en el escrow');
    revisar(!!llegada && vendedor === llegada.destino && l.ledger > llegada.ledger, 'lo bloqueo la misma cuenta que lo recibio, despues de recibirlo');
    revisar(!!llegada && monto + fee <= llegada.neto7, `monto bloqueado ${Number(monto + fee) / 1e7} USDC, cubierto por lo que llego`);
    revisar(r.exito && r.contrato === c.contrato && r.fn === 'release' && r.fuente === comprador, 'el agente lo cobro');
    revisar(hex(r.args[0]) === c.tradeId && createHash('sha256').update(r.args[1] as Buffer).digest().equals(hashSecreto), 'con el secreto que corresponde a ese bloqueo');
  } catch (x) { revisar(false, (x as Error).message); }
} else { revisar(false, 'falta la evidencia del escrow'); }

if (llegadas.size === 0) revisar(false, 'no hay ningun cruce verificado');
if (sinProbar.length) console.log(`\nConfiguradas, sin transferencia de prueba: ${sinProbar.join(', ')}`);
console.log(fallas === 0 ? '\nTODO PASA' : `\n${fallas} comprobacion(es) FALLAN`);
process.exit(fallas === 0 ? 0 : 1);
