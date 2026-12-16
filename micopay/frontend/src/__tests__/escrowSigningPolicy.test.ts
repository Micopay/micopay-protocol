// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FeeBumpTransaction,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';
import {
  ContractNotAllowedError,
  assertSignableTransaction,
} from '../services/escrowSigningPolicy';
import {
  CATALOG,
  SIGNER,
  buildTx,
  buyerOp,
  vectors,
  vectorsFile,
} from './escrowSigningVectors';

const VECTORS_PATH = join(__dirname, '../../android/app/src/test/resources/escrowSigningVectors.txt');

function check(xdrBase64: string, reason: string, network = Networks.TESTNET) {
  assertSignableTransaction(TransactionBuilder.fromXDR(xdrBase64, network), {
    account: SIGNER,
    reason,
    catalog: CATALOG,
    networkPassphrase: network,
    expectedPassphrase: Networks.TESTNET,
  });
}

function denialCode(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ContractNotAllowedError);
    return (error as ContractNotAllowedError).code;
  }
}

/** El motivo exacto de cada rechazo: que una regla no tape a otra sin que se note. */
const DENIAL: Record<string, string> = {
  contract_not_in_catalog: 'contract_not_in_catalog',
  lock_on_close_only_contract: 'contract_closes_only',
  lock_transfer_wrong_sac: 'lock_transfer_mismatch',
  lock_transfer_wrong_amount: 'lock_transfer_mismatch',
  lock_transfer_other_destination: 'lock_transfer_mismatch',
  lock_extra_sub_invocation: 'lock_sub_count',
  lock_seller_not_signer: 'lock_seller_not_signer',
  lock_seller_authorized_by_other: 'auth_other_account',
  release_with_sub_invocation: 'unexpected_sub_invocation',
  release_auth_other_account: 'auth_other_account',
  release_auth_other_args: 'auth_root_mismatch',
  refund_with_auth: 'refund_with_auth',
  function_not_allowed: 'function_not_allowed',
  reason_mismatch: 'function_not_intended',
  payment_reason_with_contract: 'function_not_intended',
  sign_request_with_contract: 'function_not_intended',
  two_operations: 'more_than_one_operation',
  operation_other_source: 'op_other_source',
};

describe('politica de firma del escrow (vectores compartidos con Java)', () => {
  for (const vector of vectors()) {
    it(`${vector.ok ? 'acepta' : 'rechaza'} ${vector.name}`, () => {
      const code = denialCode(() => check(vector.xdr, vector.reason));
      expect(code).toBe(vector.ok ? null : DENIAL[vector.name]);
    });
  }

  it('el archivo que lee el JUnit coincide con los vectores', () => {
    const generated = vectorsFile();
    if (process.env.UPDATE_ESCROW_VECTORS === '1') writeFileSync(VECTORS_PATH, generated);
    expect(readFileSync(VECTORS_PATH, 'utf8').replace(/\r\n/g, '\n')).toBe(generated);
  });
});

describe('politica de firma del escrow (solo JS)', () => {
  it('rechaza un fee bump aunque envuelva una llamada valida', () => {
    const inner = TransactionBuilder.fromXDR(buildTx([buyerOp('release')]), Networks.TESTNET) as Transaction;
    inner.sign(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)));
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)), '2000', inner, Networks.TESTNET,
    );
    expect(bump).toBeInstanceOf(FeeBumpTransaction);
    expect(denialCode(() => assertSignableTransaction(bump, {
      account: SIGNER, reason: 'release', catalog: CATALOG,
      networkPassphrase: Networks.TESTNET, expectedPassphrase: Networks.TESTNET,
    }))).toBe('fee_bump');
  });

  it('rechaza una llamada en otra red que la del build', () => {
    const xdr = buildTx([buyerOp('release')], SIGNER, Networks.PUBLIC);
    expect(denialCode(() => check(xdr, 'release', Networks.PUBLIC))).toBe('wrong_network');
  });

  it('rechaza una transaccion de otra cuenta', () => {
    const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
    const xdr = buildTx([buyerOp('release')], other);
    expect(denialCode(() => check(xdr, 'release'))).toBe('tx_other_source');
  });
});
