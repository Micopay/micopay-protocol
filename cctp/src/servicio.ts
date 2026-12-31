/**
 * Servicio de envios. La app registra el hash de la red de origen y este servicio
 * espera a Circle y entrega el USDC en Stellar, pagando la red. Un proceso por
 * red (`CCTP_RED`). Las reglas estan en `motor.ts`.
 *
 * No custodia: solo puede entregar a la cuenta que ya viene en el mensaje
 * firmado por Circle. Si deja de funcionar, cualquiera termina el envio con
 * `npm run completar`.
 *
 * Escucha en 127.0.0.1 y le habla solo el backend, que comprueba la sesion al
 * crear un enlace y no deja pasar `/avisos`.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { TransactionReceiptNotFoundError, bytesToHex, parseUnits, type Address } from 'viem';
import { abrirAlmacen } from './almacen.js';
import { crearMotor, type Cadenas, type Motor } from './motor.js';
import { buscarQuema, cliente, quemaEnRecibo, revisarRuta } from './quema.js';
import { RED_ACTIVA } from './redActiva.js';
import { EN_MAINNET, REDES, STELLAR, type ClaveRed } from './redes.js';
import { acunar, consultarIris, renovar, vencido } from './relayer.js';
import { ErrorDestino, dormir, revisarDestino, xlmLibre } from './stellar.js';

/* La configuracion equivocada si detiene el arranque; una red o una base caida, no. */
if (process.env.NODE_ENV === 'production' && !process.env.CCTP_RED) throw new Error('Falta CCTP_RED');
const PUERTO = Number(process.env.PORT ?? 3010);
const LLAVES = process.env.CCTP_LLAVES ?? join(homedir(), '.micopay-cctp', EN_MAINNET ? 'mainnet.json' : 'testnet.json');
const DIR = process.env.CCTP_DATOS ?? join(import.meta.dirname, '..', 'data', ...(EN_MAINNET ? ['mainnet'] : []));
const relayer = Keypair.fromSecret(
  process.env.CCTP_RELAYER_SECRET?.trim() || (JSON.parse(readFileSync(LLAVES, 'utf8')) as { relayer: string }).relayer);

/** `CCTP_DESTINOS`: cuentas que pueden recibir, separadas por coma, o `*`. En mainnet hay que decirlo. */
function leerDestinos(): ReadonlySet<string> | null {
  const texto = process.env.CCTP_DESTINOS?.trim() || (EN_MAINNET ? '' : '*');
  if (texto === '*') return null;
  const lista = texto.split(',').map((g) => g.trim()).filter(Boolean);
  if (!lista.length) throw new Error('Falta CCTP_DESTINOS');
  for (const g of lista) if (!StrKey.isValidEd25519PublicKey(g)) throw new Error(`CCTP_DESTINOS: cuenta invalida ${g}`);
  return new Set(lista);
}
const destinos = leerDestinos();
const tope6 = parseUnits(process.env.CCTP_TOPE_USDC ?? (EN_MAINNET ? '100' : '10000'), 6);
if (tope6 <= 0n) throw new Error('CCTP_TOPE_USDC debe ser mayor que cero');

const cadenas: Cadenas = {
  async recibo(red, tx, destino, id) {
    const x = await cliente(REDES[red]).getTransactionReceipt({ hash: tx }).catch((e: unknown) => {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    });
    return x && { exito: x.status === 'success', quema: quemaEnRecibo(REDES[red], x.logs, destino, id) };
  },
  atestacion: (red, tx, destino, id) => consultarIris(REDES[red], tx, { destino, id }),
  vencido,
  renovar: (a) => renovar(a.datos.nonce),
  puedeRecibir: (g, monto7) => revisarDestino(g, monto7).then(() => true, (e: unknown) => { if (e instanceof ErrorDestino) return false; throw e; }),
  entregar: (a, intento) => acunar(relayer, a, intento),
  async buscar(red, cuenta, destino, id, desde) {
    // El bloque lo dice quien paga: nunca se recorre mas que lo reciente (cerca de un dia en mainnet).
    const minimo = await cliente(REDES[red]).getBlockNumber() - REDES[red].tramo * 12n;
    return buscarQuema(REDES[red], cuenta as Address, destino, id, desde > minimo ? desde : minimo);
  },
  revisarRed: (red) => revisarRuta(REDES[red]),
  saldoXlm: () => xlmLibre(relayer.publicKey()),
};

let motor: Motor | null = null;

/** Detras del backend llega siempre de 127.0.0.1; la IP real la pone el (`x-real-ip`). */
const ipDe = (req: IncomingMessage) => (process.env.DETRAS_DE_BACKEND === '1' && String(req.headers['x-real-ip'] ?? '')) || (req.socket.remoteAddress ?? '');
async function cuerpo(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 2000) return null; }
  try { const d = JSON.parse(s) as unknown; return d && typeof d === 'object' ? (d as Record<string, unknown>) : null; } catch { return null; }
}

async function atender(req: IncomingMessage) {
  // El backend dice en que red cree estar: un cable cruzado se corta aqui, antes de tocar nada.
  const pedida = req.headers['x-cctp-red'];
  if (pedida && pedida !== RED_ACTIVA) return { codigo: 421, datos: { error: 'otra-red' } };
  if (!motor) return { codigo: 503, datos: { error: 'iniciando' } };
  const [, tipo, id] = /^\/(envios|cobros|avisos|condiciones|anuncios)\/(\w+)$/.exec(req.url ?? '') ?? [];
  const ruta = `${req.method} ${tipo ? `/${tipo}/:id` : req.url}`;
  switch (ruta) {
    case 'GET /health': return motor.salud();
    case 'GET /condiciones/:id': return motor.condiciones(id!);
    case 'POST /cobros': return motor.crearCobro(await cuerpo(req));
    case 'GET /cobros/:id': return motor.verCobro(id!);
    case 'POST /anuncios': return motor.anunciar(await cuerpo(req), ipDe(req));
    case 'POST /anuncios/:id': return motor.cancelarAnuncio(id!);
    case 'POST /envios': return motor.registrarEnvio(await cuerpo(req), ipDe(req));
    case 'GET /envios/:id': return motor.verEnvio(id!);
    case 'GET /avisos': return motor.avisos();
    case 'POST /avisos/:id': return motor.confirmarAviso(id!);
    default: return { codigo: 404, datos: { error: 'no-existe' } };
  }
}

const servir = async (req: IncomingMessage, res: ServerResponse) => {
  const { codigo, datos } = await atender(req).catch((e: Error) => { console.error(e.message); return { codigo: 500, datos: { error: 'interno' } }; });
  res.writeHead(codigo, { 'content-type': 'application/json' }).end(JSON.stringify(datos));
};

async function trabajar(): Promise<void> {
  const almacen = abrirAlmacen(DIR);
  while (!motor) {
    try {
      motor = await crearMotor(almacen, cadenas, {
        red: RED_ACTIVA, redes: Object.keys(REDES) as ClaveRed[], relayer: relayer.publicKey(), destinos, tope6,
        nuevoId: () => bytesToHex(randomBytes(16)),
      });
    } catch (e) { console.error(`Sin registros, se reintenta: ${(e as Error).message}`); await dormir(10_000); }
  }
  const m = motor;
  await m.vigilar();
  setInterval(() => void m.vigilar(), 60_000);
  for (;;) { await m.vuelta(); await dormir(4000); }
}

createServer((req, res) => void servir(req, res)).listen(PUERTO, '127.0.0.1', () => {
  console.log(`Envios ${RED_ACTIVA} en http://localhost:${PUERTO} · relayer ${relayer.publicKey()} · ${destinos ? `${destinos.size} destinos` : 'cualquier destino'} · ${STELLAR.forwarder.slice(0, 6)}`);
  void trabajar();
});
