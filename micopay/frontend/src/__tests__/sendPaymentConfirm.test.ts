// @vitest-environment node
/**
 * Un pago sin respuesta clara de Stellar no se da por fallido.
 *
 * El 2026-12-07 un pago de la web firmado con Lobstr entro en cadena mientras
 * la app decia "No se pudo enviar el pago. Revisa tu conexión": Horizon no
 * devolvio codigos de resultado. Volver a enviarlo habria pagado dos veces.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Account, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';

const seller = Keypair.random();
const destination = Keypair.random().publicKey();

const horizon = {
  submit: vi.fn(),
  lookup: vi.fn(),
};

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  class FakeServer {
    loadAccount = async (id: string) => new Account(id, '100');
    submitTransaction = (tx: unknown) => horizon.submit(tx);
    transactions = () => ({ transaction: (hash: string) => ({ call: () => horizon.lookup(hash) }) });
  }
  return { ...sdk, Horizon: { ...sdk.Horizon, Server: FakeServer } };
});

vi.mock('../lib/keystore', () => ({
  getPublicKey: async () => seller.publicKey(),
  signTransactionXdr: async (xdr: string, passphrase: string) => {
    const tx = TransactionBuilder.fromXDR(xdr, passphrase);
    tx.sign(seller);
    return tx.toXDR();
  },
}));

const { sendPayment, submitConfirmation, PaymentError } = await import('../services/payment');

const noCodes = Object.assign(new Error('timeout'), { response: { status: 504, data: {} } });
const notFound = Object.assign(new Error('not found'), { response: { status: 404 } });

describe('envío sin respuesta clara de Stellar', () => {
  beforeEach(() => {
    horizon.submit.mockReset();
    horizon.lookup.mockReset();
    submitConfirmation.polls = 3;
    submitConfirmation.intervalMs = 1;
  });

  it('si el pago aparece en cadena, se da por enviado', async () => {
    horizon.submit.mockRejectedValue(noCodes);
    let hashSeen = '';
    horizon.lookup
      .mockRejectedValueOnce(notFound)
      .mockImplementationOnce(async (hash: string) => {
        hashSeen = hash;
        return { successful: true };
      });
    const r = await sendPayment({ destination, assetCode: 'XLM', amount: '1' });
    expect(r.hash).toBe(hashSeen);
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('si no aparece, dice que está en proceso, no que falló', async () => {
    horizon.submit.mockRejectedValue(noCodes);
    horizon.lookup.mockRejectedValue(notFound);
    const err = await sendPayment({ destination, assetCode: 'XLM', amount: '1' }).catch((e) => e);
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.code).toBe('PENDING');
    expect(horizon.lookup).toHaveBeenCalledTimes(3);
  });

  it('un rechazo con códigos se explica sin buscar', async () => {
    horizon.submit.mockRejectedValue(
      Object.assign(new Error('400'), {
        response: { status: 400, data: { extras: { result_codes: { transaction: 'tx_failed', operations: ['op_underfunded'] } } } },
      }),
    );
    const err = await sendPayment({ destination, assetCode: 'XLM', amount: '1' }).catch((e) => e);
    expect(err.code).toBe('UNDERFUNDED');
    expect(horizon.lookup).not.toHaveBeenCalled();
  });
});
