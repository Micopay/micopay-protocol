import { StrKey } from '@stellar/stellar-sdk';
import { bytesToHex, hexToBytes, pad, type Hex } from 'viem';
import { DOMINIO_STELLAR, STELLAR, TOKEN_MESSENGER, redPorDominio } from './redes.js';

/** Bytes del hook antes de la direccion: 24 en cero, version (4) y longitud (4). */
const HOOK_CABECERA = 32;
const G_LARGO = 56;
const ID_LARGO = 16;

export const contratoABytes32 = (c: string): Hex => bytesToHex(new Uint8Array(StrKey.decodeContract(c)));

/**
 * Hook que lee el CctpForwarder: a que cuenta de Stellar reenviar. Al final va
 * nuestro id (16 bytes), que el forwarder ignora y sirve para reconocer el envio.
 */
export function armarHook(destino: string, id: Hex): Hex {
  if (!StrKey.isValidEd25519PublicKey(destino)) throw new Error(`Destino de Stellar invalido: ${destino}`);
  const idBytes = hexToBytes(id);
  if (idBytes.length !== ID_LARGO) throw new Error('El id del envio debe medir 16 bytes');
  const hook = new Uint8Array(HOOK_CABECERA + G_LARGO + ID_LARGO);
  new DataView(hook.buffer).setUint32(28, G_LARGO);
  hook.set(new TextEncoder().encode(destino), HOOK_CABECERA);
  hook.set(idBytes, HOOK_CABECERA + G_LARGO);
  return bytesToHex(hook);
}

export interface Mensaje {
  dominioOrigen: number;
  nonce: Hex;
  amount: bigint;
  feeExecuted: bigint;
  expirationBlock: bigint;
  messageSender: Hex;
  destino: string;
  id: Hex | null;
  /** Lo que llega a Stellar, en unidades de 7 decimales. */
  neto7: bigint;
}

export interface Esperado {
  dominioOrigen: number;
  destino: string;
  id?: Hex;
}

/**
 * Decodifica y valida los bytes que Circle atestiguo. Iris devuelve en null las
 * direcciones cuando interviene Stellar, asi que solo se confia en los bytes.
 */
export function validarMensaje(hex: Hex, esperado?: Esperado): Mensaje {
  const b = hexToBytes(hex);
  if (b.length < 376 + HOOK_CABECERA + G_LARGO) throw new Error('Mensaje demasiado corto');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const campo = (i: number): Hex => bytesToHex(b.slice(i, i + 32));
  const exigir = (ok: boolean, que: string) => { if (!ok) throw new Error(`Mensaje rechazado: ${que}`); };

  const dominioOrigen = v.getUint32(4);
  const red = redPorDominio(dominioOrigen);
  exigir(v.getUint32(0) === 1, 'version');
  exigir(red !== undefined, 'red de origen no soportada');
  exigir(v.getUint32(8) === DOMINIO_STELLAR, 'el destino no es Stellar');
  exigir(BigInt(campo(12)) !== 0n, 'nonce vacio');
  exigir(campo(44) === pad(TOKEN_MESSENGER).toLowerCase(), 'sender');
  exigir(campo(76) === contratoABytes32(STELLAR.tokenMessengerMinter), 'recipient');
  const forwarder = contratoABytes32(STELLAR.forwarder);
  exigir(campo(108) === forwarder, 'destinationCaller no es el forwarder');
  exigir(v.getUint32(148) === 1, 'version del cuerpo');
  exigir(campo(152) === pad(red!.usdc).toLowerCase(), 'burnToken no es el USDC de la red');
  exigir(campo(184) === forwarder, 'mintRecipient no es el forwarder');
  exigir(b.slice(376, 400).every((x) => x === 0), 'hook: bytes reservados');
  exigir(v.getUint32(400) === 0, 'hook: version');
  exigir(v.getUint32(404) === G_LARGO, 'hook: longitud del destino');
  const destino = new TextDecoder().decode(b.slice(408, 408 + G_LARGO));
  exigir(StrKey.isValidEd25519PublicKey(destino), 'hook: destino invalido');
  const extra = b.slice(464);
  const id = extra.length === ID_LARGO ? bytesToHex(extra) : null;

  if (esperado) {
    exigir(dominioOrigen === esperado.dominioOrigen, 'viene de otra red');
    exigir(destino === esperado.destino, 'va a otra cuenta');
    if (esperado.id) exigir(id === esperado.id.toLowerCase(), 'pertenece a otro envio');
  }
  const amount = BigInt(campo(216));
  const feeExecuted = BigInt(campo(312));
  exigir(feeExecuted < amount, 'comision mayor que el monto');
  return {
    dominioOrigen, nonce: campo(12), amount, feeExecuted, expirationBlock: BigInt(campo(344)),
    messageSender: campo(248), destino, id, neto7: (amount - feeExecuted) * 10n,
  };
}
