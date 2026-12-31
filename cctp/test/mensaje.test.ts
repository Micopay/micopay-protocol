import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hexToBytes, bytesToHex, type Hex, type Log } from 'viem';
import { armarHook, validarMensaje } from '../src/mensaje.js';
import { calcularQuema, quemaEnRecibo } from '../src/quema.js';
import { REDES } from '../src/redes.js';

// Mensajes reales de testnet, uno por red (la transaccion de Stellar va al lado).
const V = JSON.parse(readFileSync(new URL('./vectores.json', import.meta.url), 'utf8')) as Record<string, { mensaje: Hex }>;
const G = 'GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T';
const ID = '0x00112233445566778899aabbccddeeff' as Hex;
const cambiar = (h: Hex, i: number): Hex => { const b = hexToBytes(h); b[i]! ^= 1; return bytesToHex(b); };

test('acepta un mensaje real de cada una de las cinco redes', () => {
  assert.deepEqual(Object.keys(V).sort(), ['0', '1', '3', '6', '7']);
  for (const [d, v] of Object.entries(V)) {
    const m = validarMensaje(v.mensaje);
    assert.equal(m.dominioOrigen, Number(d));
    assert.equal(m.neto7, (m.amount - m.feeExecuted) * 10n);
  }
});

test('rechaza cualquier campo de ruta alterado', () => {
  const campos = { version: 3, origen: 7, destino: 11, sender: 60, recipient: 90, destinationCaller: 120, cuerpo: 151, burnToken: 170, mintRecipient: 200, reservado: 380, hookVersion: 403, hookLargo: 407, cuenta: 420 };
  for (const [n, i] of Object.entries(campos)) assert.throws(() => validarMensaje(cambiar(V['6']!.mensaje, i)), /rechazado|corto/, n);
});

test('rechaza un envio de otra red, de otra cuenta o de otro id', () => {
  const m = validarMensaje(V['6']!.mensaje);
  assert.throws(() => validarMensaje(V['6']!.mensaje, { dominioOrigen: 0, destino: m.destino }), /otra red/);
  assert.throws(() => validarMensaje(V['6']!.mensaje, { dominioOrigen: 6, destino: G }), /otra cuenta/);
  assert.throws(() => validarMensaje(V['6']!.mensaje, { dominioOrigen: 6, destino: m.destino, id: ID }), /otro envio/);
});

test('el hook lleva la cuenta y el id donde los lee el validador', () => {
  const hook = hexToBytes(armarHook(G, ID));
  assert.equal(hook.length, 104);
  const real = hexToBytes(V['6']!.mensaje).slice(0, 376);
  const m = validarMensaje(bytesToHex(new Uint8Array([...real, ...hook])));
  assert.equal(m.destino, G);
  assert.equal(m.id, ID);
  assert.throws(() => armarHook('CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ', ID));
  assert.throws(() => armarHook(G, '0x00'));
});

test('siempre llega al menos lo pedido, aun con la comision maxima', () => {
  for (const bps of [0, 1, 1.3, 1.4, 5]) for (const neto of [1n, 7n, 1_000_000n, 25_829_104n, 5_000_000_000n]) {
    const { amount, maxFee } = calcularQuema(neto, bps);
    assert.ok(amount - maxFee >= neto && maxFee < amount, `${bps} ${neto}`);
    if (bps === 0) assert.deepEqual([amount, maxFee], [neto, 0n]);
  }
  assert.throws(() => calcularQuema(0n, 1));
});

test('reconoce la quema de una cuenta inteligente, y solo la de ese envio y ese contrato', () => {
  // Pago real desde MetaMask en un telefono: la transaccion no va dirigida al contrato de Circle.
  const c = JSON.parse(readFileSync(new URL('./cuenta-inteligente.json', import.meta.url), 'utf8')) as { destino: string; id: Hex; logs: Log[] };
  assert.equal(quemaEnRecibo(REDES.base, c.logs, c.destino, c.id)?.amount, 1000157n);
  assert.equal(quemaEnRecibo(REDES.base, c.logs, c.destino, ID), null);
  assert.equal(quemaEnRecibo(REDES.base, c.logs, G, c.id), null);
  // La misma quema hacia otra red (dominio 0) no es un pago nuestro, aunque lleve el id.
  const otra = c.logs.map((l) => ({ ...l, data: l.data.replace(/(0{62})1b/, '$100') as Hex }));
  assert.notDeepEqual(otra, c.logs);
  assert.equal(quemaEnRecibo(REDES.base, otra, c.destino, c.id), null);
  assert.equal(quemaEnRecibo(REDES.polygon, c.logs, c.destino, c.id), null);
  assert.equal(quemaEnRecibo(REDES.base, c.logs.map((l) => ({ ...l, address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const })), c.destino, c.id), null);
});
