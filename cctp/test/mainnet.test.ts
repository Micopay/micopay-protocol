/** Las tablas de mainnet, en su propio proceso: la red se elige una vez al cargar. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.CCTP_RED = 'PUBLIC';
const { REDES, STELLAR, TOKEN_MESSENGER } = await import('../src/redes.js');
const { cadena } = await import('../src/quema.js');
const { StrKey } = await import('@stellar/stellar-sdk');
const { getAddress } = await import('viem');

test('mainnet no trae nada de testnet', () => {
  const todo = JSON.stringify({ REDES, STELLAR, TOKEN_MESSENGER }, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
  assert.doesNotMatch(todo, /sepolia|testnet|amoy|fuji|sandbox|Test SDF/i);
  assert.deepEqual(Object.fromEntries(Object.values(REDES).map((r) => [r.chainId, r.dominio])), { 1: 0, 43114: 1, 42161: 3, 8453: 6, 137: 7 });
  for (const r of Object.values(REDES)) { assert.equal(getAddress(r.usdc), r.usdc); assert.equal(cadena(r).testnet, false); }
  assert.equal(getAddress(TOKEN_MESSENGER), TOKEN_MESSENGER);
  for (const c of [STELLAR.forwarder, STELLAR.tokenMessengerMinter, STELLAR.messageTransmitter, STELLAR.usdcSac]) assert.ok(StrKey.isValidContract(c));
  assert.ok(StrKey.isValidEd25519PublicKey(STELLAR.usdcEmisor));
  assert.equal(Object.keys(REDES).at(-1), 'ethereum');
});
