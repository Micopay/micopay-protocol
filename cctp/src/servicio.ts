/**
 * Servicio de envios (solo testnet). La app registra el hash de la red de origen
 * y este servicio espera a Circle y entrega el USDC en Stellar, pagando la red.
 *
 * No custodia: solo puede entregar a la cuenta que ya viene en el mensaje
 * firmado por Circle. Si deja de funcionar, cualquiera termina el envio con
 * `npm run completar`.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { decodeFunctionData, type Hash, type Hex } from 'viem';
import { abrirAlmacen } from './almacen.js';
import { REDES, TOKEN_MESSENGER, type ClaveRed } from './redes.js';
import { cliente, messengerAbi } from './quema.js';
import { armarHook } from './mensaje.js';
import { acunar, consultarIris, renovar, vencido } from './relayer.js';
import { dormir, revisarDestino } from './stellar.js';

/** esperando → quemado → atestado → llego. `accion` y `espera` se reintentan; `fallo` es final. */
type Estado = 'esperando' | 'quemado' | 'atestado' | 'llego' | 'accion' | 'espera' | 'fallo';
interface Envio {
  id: Hex; red: ClaveRed; destino: string; tx: Hash; estado: Estado; creado: number;
  stellarTx?: string | null; neto7?: string; detalle?: string;
  /** Enlace de pago al que corresponde, si vino de uno. */
  cobro?: Hex;
}
/** Un enlace de pago: a que cuenta va y cuanto se pidio (6 decimales). */
interface Cobro { id: Hex; destino: string; neto6: string; usuario: string; creado: number }

const PUERTO = Number(process.env.PORT ?? 3010);
const ORIGENES = (process.env.ORIGENES ?? 'http://localhost:5181').split(',').map((o) => o.trim());
const LLAVES = process.env.CCTP_LLAVES ?? join(homedir(), '.micopay-cctp', 'testnet.json');
const DIR = process.env.CCTP_DATOS ?? join(import.meta.dirname, '..', 'data');
const MINIMO = 500_000n; // 0.5 USDC: cada entrega le cuesta XLM al servicio
const MAX_DIA = 200;
const MAX_IP_HORA = 20;
const LIMITE_SIN_RECIBO_MS = 30 * 60_000;

const relayer = Keypair.fromSecret(
  process.env.CCTP_RELAYER_SECRET?.trim() || (JSON.parse(readFileSync(LLAVES, 'utf8')) as { relayer: string }).relayer);
const almacen = abrirAlmacen(DIR);
const envios = await almacen.cargar<Envio>('envios');
const cobros = await almacen.cargar<Cobro>('cobros');
async function cambiar(e: Envio, estado: Estado, extra: Partial<Envio> = {}): Promise<void> {
  if (e.estado !== estado) console.log(`${new Date().toISOString().slice(11, 19)} ${e.id.slice(0, 10)} ${e.red}: ${estado}`);
  Object.assign(e, { detalle: undefined }, extra, { estado });
  await almacen.guardar('envios', e);
}

/** Un recibo exitoso con nuestra quema, antes de gastar consultas a Circle. */
async function revisarRecibo(e: Envio): Promise<void> {
  const red = REDES[e.red];
  const pub = cliente(red);
  const recibo = await pub.getTransactionReceipt({ hash: e.tx }).catch(() => null);
  if (!recibo) {
    if (Date.now() - e.creado > LIMITE_SIN_RECIBO_MS) await cambiar(e, 'fallo', { detalle: 'sin-recibo' });
    return;
  }
  if (recibo.status !== 'success') return cambiar(e, 'fallo', { detalle: 'revertida' });
  const tx = await pub.getTransaction({ hash: e.tx });
  try {
    if (tx.to?.toLowerCase() !== TOKEN_MESSENGER.toLowerCase()) throw new Error('otro contrato');
    const { functionName, args } = decodeFunctionData({ abi: messengerAbi, data: tx.input });
    if (functionName !== 'depositForBurnWithHook') throw new Error('otra funcion');
    if (args[7].toLowerCase() !== armarHook(e.destino, e.id)) throw new Error('otro envio');
    if (args[0] < MINIMO) throw new Error('monto minimo');
  } catch {
    return cambiar(e, 'fallo', { detalle: 'no-corresponde' });
  }
  await cambiar(e, 'quemado');
}

async function avanzar(e: Envio): Promise<void> {
  if (e.estado === 'esperando') await revisarRecibo(e);
  if (e.estado === 'esperando' || e.estado === 'fallo') return;
  const a = await consultarIris(REDES[e.red], e.tx, { destino: e.destino, id: e.id });
  if (!a) return;
  if (e.estado === 'quemado') await cambiar(e, 'atestado', { neto7: a.datos.neto7.toString() });
  if (await vencido(a)) { await renovar(a.datos.nonce); return; }
  try {
    await revisarDestino(e.destino, a.datos.neto7);
  } catch {
    return cambiar(e, 'accion', { detalle: 'destino' });
  }
  const { hash } = await acunar(relayer, a);
  await cambiar(e, 'llego', { stellarTx: hash, neto7: a.datos.neto7.toString() });
}

/** Una sola cola: una cuenta de Stellar no puede enviar dos transacciones a la vez. */
async function cola() {
  for (;;) {
    for (const e of envios.values()) {
      if (e.estado === 'llego' || e.estado === 'fallo') continue;
      try { await avanzar(e); } catch (x) {
        console.error(`${e.id.slice(0, 10)}: ${(x as Error).message}`);
        if (e.estado === 'atestado') await cambiar(e, 'espera', { detalle: 'reintentando' }).catch(() => {});
      }
    }
    await dormir(4000);
  }
}

const porIp = new Map<string, number[]>();
function permitido(ip: string): boolean {
  const ahora = Date.now();
  const recientes = (porIp.get(ip) ?? []).filter((t) => ahora - t < 3_600_000);
  if (recientes.length >= MAX_IP_HORA) return false;
  porIp.set(ip, [...recientes, ahora]);
  return [...envios.values()].filter((e) => ahora - e.creado < 86_400_000).length < MAX_DIA;
}
/** Detras del backend llega siempre de 127.0.0.1; la IP real la pone el (`x-real-ip`). */
const ipDe = (req: IncomingMessage) => (process.env.DETRAS_DE_BACKEND === '1' && String(req.headers['x-real-ip'] ?? '')) || (req.socket.remoteAddress ?? '');
async function cuerpo(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 2000) throw new Error('grande'); }
  return JSON.parse(s) as Record<string, unknown>;
}

async function atender(req: IncomingMessage, res: ServerResponse) {
  const origen = req.headers.origin;
  if (origen && ORIGENES.includes(origen)) {
    res.setHeader('Access-Control-Allow-Origin', origen);
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    res.setHeader('Vary', 'Origin');
  }
  const responder = (codigo: number, datos: unknown) => {
    res.writeHead(codigo, { 'content-type': 'application/json' });
    res.end(JSON.stringify(datos));
  };
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.method === 'GET' && req.url === '/health') return responder(200, { ok: true, red: 'TESTNET', relayer: relayer.publicKey() });

  const [, tipo, id] = /^\/(envios|cobros)\/(0x[0-9a-f]{32})$/.exec(req.url ?? '') ?? [];
  if (req.method === 'GET' && tipo === 'cobros') {
    const c = cobros.get(id!);
    if (!c) return responder(404, { error: 'no-existe' });
    return responder(200, { ...c, pagos: [...envios.values()].filter((e) => e.cobro === c.id && e.estado !== 'fallo') });
  }
  if (req.method === 'POST' && req.url === '/cobros') {
    const b = await cuerpo(req).catch(() => null);
    const valido = b && /^0x[0-9a-f]{32}$/.test(String(b.id)) && StrKey.isValidEd25519PublicKey(String(b.destino))
      && /^\d{1,12}$/.test(String(b.neto6)) && BigInt(String(b.neto6)) >= MINIMO && /^\w{1,40}$/.test(String(b.usuario));
    if (!valido) return responder(400, { error: 'datos-invalidos' });
    // Un enlace no se puede cambiar despues de creado: el id ya se compartio.
    if (cobros.has(String(b.id))) return responder(409, { error: 'id-en-uso' });
    if (!permitido(ipDe(req))) return responder(429, { error: 'limite' });
    const c: Cobro = { id: b.id as Hex, destino: String(b.destino), neto6: String(b.neto6), usuario: String(b.usuario), creado: Date.now() };
    // Se responde cuando ya quedo guardado: el enlace se va a compartir.
    await almacen.guardar('cobros', c);
    cobros.set(c.id, c);
    return responder(201, { ...c, pagos: [] });
  }
  if (req.method === 'GET' && tipo === 'envios') {
    const e = envios.get(id!);
    return e ? responder(200, e) : responder(404, { error: 'no-existe' });
  }
  if (req.method === 'POST' && req.url === '/envios') {
    const b = await cuerpo(req).catch(() => null);
    const valido = b && /^0x[0-9a-f]{32}$/.test(String(b.id)) && /^0x[0-9a-f]{64}$/.test(String(b.tx))
      && Object.hasOwn(REDES, String(b.red)) && StrKey.isValidEd25519PublicKey(String(b.destino));
    const cobro = b?.cobro === undefined ? undefined : cobros.get(String(b.cobro));
    if (!valido || (b.cobro !== undefined && cobro?.destino !== b.destino)) return responder(400, { error: 'datos-invalidos' });
    const previo = envios.get(String(b.id));
    if (previo) {
      if (previo.red !== b.red || previo.destino !== b.destino) return responder(409, { error: 'id-en-uso' });
      // La billetera pudo reemplazar la transaccion (acelerar): vale el ultimo hash.
      if (previo.estado === 'esperando' && previo.tx !== b.tx) await cambiar(previo, 'esperando', { tx: b.tx as Hash });
      return responder(200, previo);
    }
    if (!permitido(ipDe(req))) return responder(429, { error: 'limite' });
    const e: Envio = { id: b.id as Hex, red: b.red as ClaveRed, destino: String(b.destino), tx: b.tx as Hash, estado: 'esperando', creado: Date.now(), cobro: cobro?.id };
    await almacen.guardar('envios', e);
    envios.set(e.id, e);
    return responder(201, e);
  }
  return responder(404, { error: 'no-existe' });
}

createServer((req, res) => {
  atender(req, res).catch((e: Error) => {
    console.error(e.message);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"interno"}');
  });
}).listen(PUERTO, '127.0.0.1', () => {
  console.log(`Envios en http://localhost:${PUERTO} · relayer ${relayer.publicKey()}`);
  void cola();
});
