import {
  Address, Asset, BASE_FEE, Contract, Horizon, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { hexToBytes, type Hex } from 'viem';
import { STELLAR } from './redes.js';

const servidores = (process.env.RPC_STELLAR?.split(',') ?? STELLAR.rpcs).map((u) => new rpc.Server(u.trim()));
/** Un servidor que acepta la conexion y no contesta cuenta como caido. */
export async function conLimite<T>(p: Promise<T>, ms = 10_000): Promise<T> {
  let reloj: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, no) => { reloj = setTimeout(() => no(new Error('Stellar no contesto a tiempo')), ms); })]);
  } finally { clearTimeout(reloj); }
}
/** Pregunta al primero y, si falla (los publicos limitan las rafagas), al de respaldo. */
async function pedir<T>(f: (s: rpc.Server) => Promise<T>): Promise<T> {
  let falla: unknown;
  for (const s of servidores) try { return await conLimite(f(s)); } catch (e) { falla = e; }
  throw falla;
}
const horizon = new Horizon.Server(STELLAR.horizon);
export const USDC = new Asset('USDC', STELLAR.usdcEmisor);
export const bytes = (h: Hex): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hexToBytes(h)));
export const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** La cuenta de destino no puede recibir. Aparte de "no se pudo comprobar", que solo se reintenta. */
export class ErrorDestino extends Error {}

/** Exige que la cuenta exista y pueda recibir `monto7` del USDC de Circle. */
export async function revisarDestino(g: string, monto7: bigint): Promise<void> {
  const cuenta = await conLimite(horizon.loadAccount(g)).catch((e) => {
    if (e?.response?.status === 404) throw new ErrorDestino('La cuenta de Stellar no existe todavia');
    throw e;
  });
  const linea = cuenta.balances.find((b) => 'asset_issuer' in b && b.asset_code === 'USDC' && b.asset_issuer === STELLAR.usdcEmisor);
  if (!linea || !('limit' in linea)) throw new ErrorDestino('La cuenta de Stellar no tiene activado el USDC de Circle');
  if ('is_authorized' in linea && linea.is_authorized === false) throw new ErrorDestino('La cuenta no esta autorizada para USDC');
  const u = (s: string) => BigInt(s.replace('.', ''));
  if (u(linea.limit) - u(linea.balance) < monto7) throw new ErrorDestino('La cuenta no tiene espacio para ese monto de USDC');
}

export async function saldoUsdc(g: string): Promise<string> {
  const c = await horizon.loadAccount(g);
  return c.balances.find((b) => 'asset_issuer' in b && b.asset_issuer === STELLAR.usdcEmisor)?.balance ?? '0';
}

/** XLM que la cuenta puede gastar: su saldo menos la reserva. */
export async function xlmLibre(g: string): Promise<number> {
  const c = await conLimite(horizon.loadAccount(g));
  const saldo = Number(c.balances.find((b) => b.asset_type === 'native')?.balance ?? 0);
  return saldo - 0.5 * (2 + c.subentry_count + c.num_sponsoring - c.num_sponsored);
}

export async function activarUsdc(kp: Keypair): Promise<void> {
  const c = await horizon.loadAccount(kp.publicKey());
  if (c.balances.some((b) => 'asset_issuer' in b && b.asset_issuer === STELLAR.usdcEmisor)) return;
  const tx = new TransactionBuilder(c, { fee: '10000', networkPassphrase: STELLAR.passphrase })
    .addOperation(Operation.changeTrust({ asset: USDC })).setTimeout(60).build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
}

/** Oferta por entrar al ledger, aparte del costo del contrato. Sube al doble en cada reintento, con tope. */
const TARIFA = Number(process.env.CCTP_TARIFA ?? Number(BASE_FEE) * 100);
const TARIFA_TOPE = Number(process.env.CCTP_TARIFA_TOPE ?? 500_000);
export const tarifa = (intento: number) => String(Math.min(TARIFA * 2 ** Math.min(intento, 20), Math.max(TARIFA, TARIFA_TOPE)));

const VIGENCIA_S = 60;
async function armar(fuente: string, contrato: string, fn: string, args: xdr.ScVal[], fee = tarifa(0)) {
  const cuenta = await pedir((s) => s.getAccount(fuente));
  return new TransactionBuilder(cuenta, { fee, networkPassphrase: STELLAR.passphrase })
    .addOperation(new Contract(contrato).call(fn, ...args)).setTimeout(VIGENCIA_S).build();
}

export class ErrorContrato extends Error {}

export async function leer<T>(fuente: string, contrato: string, fn: string, args: xdr.ScVal[]): Promise<T> {
  const tx = await armar(fuente, contrato, fn, args);
  const sim = await pedir((s) => s.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) throw new ErrorContrato(sim.error);
  return scValToNative(sim.result!.retval) as T;
}

/** Simula, firma, envia y espera. Devuelve el hash y el valor de retorno. */
export async function invocar(kp: Keypair, contrato: string, fn: string, args: xdr.ScVal[], intento = 0): Promise<{ hash: string; valor: unknown }> {
  const tx = await armar(kp.publicKey(), contrato, fn, args, tarifa(intento));
  const sim = await pedir((s) => s.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) throw new ErrorContrato(sim.error);
  const listo = rpc.assembleTransaction(tx, sim).build();
  listo.sign(kp);
  const hash = listo.hash().toString('hex');
  // Es siempre el MISMO sobre firmado: mandarlo otra vez, o a otro RPC, no lo duplica.
  const enviar = async () => {
    const env = await pedir((s) => s.sendTransaction(listo));
    if (env.status === 'ERROR') throw new Error(`Stellar rechazo la transaccion ${hash} (${env.errorResult?.result().switch().name ?? '?'})`);
    return env.status !== 'TRY_AGAIN_LATER';
  };
  let aceptada = await enviar();
  // Se espera hasta que venza: despues ya no puede entrar y es seguro armar otra.
  for (let i = 0; i < VIGENCIA_S / 2 + 5; i++) {
    await dormir(2000);
    if (!aceptada) aceptada = await enviar().catch(() => false);
    const r = await pedir((s) => s.getTransaction(hash)).catch(() => null);
    if (r?.status === 'SUCCESS') return { hash, valor: r.returnValue ? scValToNative(r.returnValue) : null };
    if (r?.status === 'FAILED') throw new Error(`La transaccion ${hash} fallo en Stellar`);
  }
  throw new Error(`Sin confirmacion de ${hash}`);
}

export const ledgerActual = async (): Promise<number> => (await pedir((s) => s.getLatestLedger())).sequence;
export const direccion = (a: string) => new Address(a).toScVal();
export const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
