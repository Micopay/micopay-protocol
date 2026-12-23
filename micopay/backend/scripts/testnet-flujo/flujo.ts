/**
 * Repite en TESTNET una operación completa contra el backend publicado, con los
 * mismos endpoints y la misma firma local que usa la app: una liberada y una
 * reembolsada por plazo. Así se rehízo la evidencia del Instaward (E2 y E3) el
 * 2026-12-22, y sirve para volver a hacerla si testnet se reinicia.
 *
 * Uso (desde micopay/backend):
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente alta <usuario>
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente crear <deposit|cashout> <XLM|USDC> <id del agente>
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente ver <id>
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente bloquear <id>      (cashout: el cliente es seller)
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente trustline          (habilita el USDC de testnet)
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente liberar <id>       (deposit: el cliente es buyer)
 *   npx tsx scripts/testnet-flujo/flujo.ts cliente reembolsar <id>    (quien bloqueó, tras el plazo)
 *   npx tsx scripts/testnet-flujo/flujo.ts agente <nombre> ver
 *   npx tsx scripts/testnet-flujo/flujo.ts agente <nombre> bloquear <id>   (deposit: el agente es seller)
 *   npx tsx scripts/testnet-flujo/flujo.ts agente <nombre> efectivo <id>   (reveal: recibió el efectivo)
 *
 * Las llaves son de testnet y viven fuera del repo; el script nunca las imprime:
 *   ~/.micopay/testnet-flujo.json    { "cliente": { "secret": "S…", "public": "G…" }, "tokens": {…} }
 *                                    (lo crea `cliente alta`)
 *   ~/.micopay/testnet-agentes.json  { "<nombre>": { "secret": "S…", "public": "G…" }, … }
 * Variables: MICOPAY_API (por omisión https://api-testnet.micopay.app),
 * FLUJO_ESTADO y FLUJO_AGENTES para cambiar las rutas de esos archivos.
 */
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder, BASE_FEE } from '@stellar/stellar-sdk';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const API = process.env.MICOPAY_API ?? 'https://api-testnet.micopay.app';
const HORIZON = 'https://horizon-testnet.stellar.org';
/** El USDC del escrow de testnet es de un emisor de pruebas, no el de Circle. */
const USDC = new Asset('USDC', 'GADK7SUS7NHIGERQBKF7R67A5DNIEFWG4YKNHLTQM5JN4KP2QISMJSHG');
const ESTADO = process.env.FLUJO_ESTADO ?? join(homedir(), '.micopay', 'testnet-flujo.json');
const AGENTES = process.env.FLUJO_AGENTES ?? join(homedir(), '.micopay', 'testnet-agentes.json');
const MONTO_MXN = 100;

type Llave = { secret: string; public: string };
type Estado = { cliente?: Llave; tokens?: Record<string, string> };
type Respuesta = { status: number; json: any; text: string };

const leerEstado = (): Estado => (existsSync(ESTADO) ? JSON.parse(readFileSync(ESTADO, 'utf-8')) : {});
function guardarEstado(e: Estado): void {
  mkdirSync(dirname(ESTADO), { recursive: true });
  writeFileSync(ESTADO, JSON.stringify(e, null, 2), { mode: 0o600 });
}

async function call(method: string, path: string, body?: unknown, token?: string): Promise<Respuesta> {
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* texto */ }
  return { status: res.status, json, text };
}

async function firmarReto(kp: Keypair): Promise<{ challenge: string; signature: string }> {
  const c = await call('POST', '/auth/challenge', { stellar_address: kp.publicKey() });
  if (c.status !== 200) throw new Error(`challenge ${c.status} ${c.text.slice(0, 200)}`);
  return { challenge: c.json.challenge, signature: kp.sign(Buffer.from(c.json.challenge, 'utf8')).toString('base64') };
}

/** Reutiliza la sesión: pedir una nueva en cada llamada dispara el límite de /auth para toda la IP. */
async function sesion(nombre: string, kp: Keypair): Promise<string> {
  const e = leerEstado();
  const guardado = e.tokens?.[nombre];
  if (guardado && (await call('GET', '/trades/active', undefined, guardado)).status !== 401) return guardado;
  const t = await call('POST', '/auth/token', { stellar_address: kp.publicKey(), ...(await firmarReto(kp)) });
  if (t.status !== 200) throw new Error(`token ${t.status} ${t.text.slice(0, 200)}`);
  guardarEstado({ ...leerEstado(), tokens: { ...leerEstado().tokens, [nombre]: t.json.token } });
  return t.json.token;
}

function llave(l: Llave | undefined, quien: string): Keypair {
  if (!l) throw new Error(`no hay llave de ${quien}`);
  const kp = Keypair.fromSecret(l.secret);
  if (kp.publicKey() !== l.public) throw new Error(`la llave de ${quien} no corresponde a su pública`);
  return kp;
}

const resumen = (t: any): string =>
  [t.id, t.status, t.flow, t.asset_code ?? 'XLM', `${t.amount_mxn} MXN`,
    t.lock_tx_hash ? `lock ${t.lock_tx_hash}` : 'sin lock',
    // El backend guarda el hash del desenlace en release_tx_hash también cuando es un reembolso.
    t.release_tx_hash ? `${t.status === 'refunded' ? 'refund' : 'release'} ${t.release_tx_hash}` : '',
    t.refund_tx_hash && t.refund_tx_hash !== t.release_tx_hash ? `refund ${t.refund_tx_hash}` : ''].filter(Boolean).join(' · ');

/** Pide el XDR al backend, revisa que sea de testnet, lo firma localmente y lo envía. */
async function firmarYEnviar(kp: Keypair, token: string, prepara: string, envia: string): Promise<void> {
  const p = await call('POST', prepara, undefined, token);
  if (p.status !== 200) throw new Error(`prepare ${p.status} ${p.text.slice(0, 300)}`);
  if (p.json.network_passphrase !== Networks.TESTNET) throw new Error('el prepare no es de testnet');
  const tx = TransactionBuilder.fromXDR(p.json.xdr, p.json.network_passphrase);
  tx.sign(kp);
  const s = await call('POST', envia, { signed_xdr: tx.toXDR() }, token);
  console.log(envia, s.status, s.json?.tx_hash ?? s.json?.lock_tx_hash ?? s.json?.trade?.status ?? s.text.slice(0, 300));
}

async function cliente(modo: string, a1?: string, a2?: string, a3?: string): Promise<void> {
  if (modo === 'alta') {
    if (!a1) throw new Error('falta el usuario');
    const e = leerEstado();
    if (!e.cliente) {
      const kp = Keypair.random();
      guardarEstado({ ...e, cliente: { secret: kp.secret(), public: kp.publicKey() } });
    }
    const kp = llave(leerEstado().cliente, 'cliente');
    const f = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    console.log('friendbot:', f.status, f.status === 400 ? '(ya tenía fondos)' : '');
    const r = await call('POST', '/users/register', { stellar_address: kp.publicKey(), username: a1, ...(await firmarReto(kp)) });
    if (r.status !== 201) throw new Error(`registro ${r.status} ${r.text.slice(0, 200)}`);
    guardarEstado({ ...leerEstado(), tokens: { ...leerEstado().tokens, cliente: r.json.token } });
    console.log('registrado:', a1, kp.publicKey(), 'id', r.json.user.id);
    return;
  }
  const kp = llave(leerEstado().cliente, 'cliente');
  if (modo === 'trustline') {
    const server = new Horizon.Server(HORIZON);
    const cuenta = await server.loadAccount(kp.publicKey());
    if (cuenta.balances.some((b: any) => b.asset_code === 'USDC' && b.asset_issuer === USDC.getIssuer())) {
      console.log('ya tiene USDC habilitado');
      return;
    }
    const tx = new TransactionBuilder(cuenta, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: USDC })).setTimeout(60).build();
    tx.sign(kp);
    console.log('trustline:', (await server.submitTransaction(tx)).hash);
    return;
  }
  const token = await sesion('cliente', kp);
  if (modo === 'crear') {
    const r = await call('POST', '/trades', { counterparty_id: a3, amount_mxn: MONTO_MXN, flow: a1, asset_code: a2 }, token);
    console.log('crear:', r.status, r.json?.trade ? resumen(r.json.trade) : r.text.slice(0, 300));
  } else if (modo === 'ver') {
    const r = await call('GET', `/trades/${a1}`, undefined, token);
    const t = r.json?.trade ?? r.json;
    console.log(r.status, t?.id ? resumen(t) : r.text.slice(0, 300));
  } else if (modo === 'bloquear') {
    await firmarYEnviar(kp, token, `/trades/${a1}/lock/prepare`, `/trades/${a1}/lock`);
  } else if (modo === 'liberar') {
    await firmarYEnviar(kp, token, `/trades/${a1}/complete/prepare`, `/trades/${a1}/complete`);
  } else if (modo === 'reembolsar') {
    await firmarYEnviar(kp, token, `/trades/${a1}/refund/prepare`, `/trades/${a1}/refund`);
  } else {
    throw new Error(`modo desconocido: cliente ${modo}`);
  }
}

async function agente(nombre: string, modo: string, id?: string): Promise<void> {
  const agentes: Record<string, Llave> = JSON.parse(readFileSync(AGENTES, 'utf-8'));
  const kp = llave(agentes[nombre], `el agente ${nombre}`);
  const token = await sesion(`agente:${nombre}`, kp);
  if (modo === 'ver') {
    const r = await call('GET', '/trades/active', undefined, token);
    const lista = r.json?.trades ?? r.json ?? [];
    console.log(r.status, Array.isArray(lista) ? `${lista.length} activas` : r.text.slice(0, 200));
    if (Array.isArray(lista)) for (const t of lista) console.log(' ', resumen(t));
  } else if (modo === 'bloquear') {
    await firmarYEnviar(kp, token, `/trades/${id}/lock/prepare`, `/trades/${id}/lock`);
  } else if (modo === 'efectivo') {
    const r = await call('POST', `/trades/${id}/reveal`, undefined, token);
    console.log('reveal:', r.status, r.json?.trade?.status ?? r.json?.status ?? r.text.slice(0, 300));
  } else {
    throw new Error(`modo desconocido: agente ${modo}`);
  }
}

const [rol, ...resto] = process.argv.slice(2);
if (rol === 'cliente') await cliente(resto[0], resto[1], resto[2], resto[3]);
else if (rol === 'agente') await agente(resto[0], resto[1] ?? 'ver', resto[2]);
else throw new Error('uso: flujo.ts cliente <modo> … | agente <nombre> <modo> …');
