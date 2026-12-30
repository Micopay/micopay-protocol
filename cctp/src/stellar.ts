import {
  Address, Asset, BASE_FEE, Contract, Horizon, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { hexToBytes, type Hex } from 'viem';
import { STELLAR } from './redes.js';

const servidor = new rpc.Server(STELLAR.rpc);
const horizon = new Horizon.Server(STELLAR.horizon);
export const USDC = new Asset('USDC', STELLAR.usdcEmisor);
export const bytes = (h: Hex): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hexToBytes(h)));
export const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exige que la cuenta exista y pueda recibir `monto7` del USDC de Circle. */
export async function revisarDestino(g: string, monto7: bigint): Promise<void> {
  const cuenta = await horizon.loadAccount(g).catch((e) => {
    if (e?.response?.status === 404) throw new Error('La cuenta de Stellar no existe todavia');
    throw e;
  });
  const linea = cuenta.balances.find((b) => 'asset_issuer' in b && b.asset_code === 'USDC' && b.asset_issuer === STELLAR.usdcEmisor);
  if (!linea || !('limit' in linea)) throw new Error('La cuenta de Stellar no tiene activado el USDC de Circle');
  if ('is_authorized' in linea && linea.is_authorized === false) throw new Error('La cuenta no esta autorizada para USDC');
  const u = (s: string) => BigInt(s.replace('.', ''));
  if (u(linea.limit) - u(linea.balance) < monto7) throw new Error('La cuenta no tiene espacio para ese monto de USDC');
}

export async function saldoUsdc(g: string): Promise<string> {
  const c = await horizon.loadAccount(g);
  return c.balances.find((b) => 'asset_issuer' in b && b.asset_issuer === STELLAR.usdcEmisor)?.balance ?? '0';
}

export async function activarUsdc(kp: Keypair): Promise<void> {
  const c = await horizon.loadAccount(kp.publicKey());
  if (c.balances.some((b) => 'asset_issuer' in b && b.asset_issuer === STELLAR.usdcEmisor)) return;
  const tx = new TransactionBuilder(c, { fee: '10000', networkPassphrase: STELLAR.passphrase })
    .addOperation(Operation.changeTrust({ asset: USDC })).setTimeout(60).build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
}

async function armar(fuente: string, contrato: string, fn: string, args: xdr.ScVal[]) {
  const cuenta = await servidor.getAccount(fuente);
  return new TransactionBuilder(cuenta, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: STELLAR.passphrase })
    .addOperation(new Contract(contrato).call(fn, ...args)).setTimeout(120).build();
}

export class ErrorContrato extends Error {}

export async function leer<T>(fuente: string, contrato: string, fn: string, args: xdr.ScVal[]): Promise<T> {
  const sim = await servidor.simulateTransaction(await armar(fuente, contrato, fn, args));
  if (rpc.Api.isSimulationError(sim)) throw new ErrorContrato(sim.error);
  return scValToNative(sim.result!.retval) as T;
}

/** Simula, firma, envia y espera. Devuelve el hash y el valor de retorno. */
export async function invocar(kp: Keypair, contrato: string, fn: string, args: xdr.ScVal[]): Promise<{ hash: string; valor: unknown }> {
  const tx = await armar(kp.publicKey(), contrato, fn, args);
  const sim = await servidor.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new ErrorContrato(sim.error);
  const listo = rpc.assembleTransaction(tx, sim).build();
  listo.sign(kp);
  const env = await servidor.sendTransaction(listo);
  if (env.status === 'ERROR') throw new Error(`Stellar rechazo la transaccion ${env.hash}`);
  for (let i = 0; i < 30; i++) {
    await dormir(2000);
    const r = await servidor.getTransaction(env.hash);
    if (r.status === 'SUCCESS') return { hash: env.hash, valor: r.returnValue ? scValToNative(r.returnValue) : null };
    if (r.status === 'FAILED') throw new Error(`La transaccion ${env.hash} fallo en Stellar`);
  }
  throw new Error(`Sin confirmacion de ${env.hash}`);
}

export const ledgerActual = async (): Promise<number> => (await servidor.getLatestLedger()).sequence;
export const direccion = (a: string) => new Address(a).toScVal();
export const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
