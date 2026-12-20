// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';

const yo = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const otra = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();

const keystore = vi.hoisted(() => ({
  getPublicKey: vi.fn(),
  signTransactionXdr: vi.fn(),
}));
vi.mock('../lib/keystore', () => keystore);
const http = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), interceptors: { response: { use: vi.fn() } } }));
vi.mock('axios', () => ({ default: { create: () => http } }));

import { resolveSignatureRequest } from '../services/signRequestService';
import { decodeTransactionXdr, type DecodedPaymentDetails } from '../services/transactionDecoder';

function pago(opts: { source?: string; destino?: string; monto?: string; red?: string; dos?: boolean } = {}): string {
  const builder = new TransactionBuilder(new Account(opts.source ?? yo.publicKey(), '1'), {
    fee: '100', networkPassphrase: opts.red ?? Networks.TESTNET,
  }).addOperation(Operation.payment({ destination: opts.destino ?? otra, asset: Asset.native(), amount: opts.monto ?? '1' }));
  if (opts.dos) builder.addOperation(Operation.payment({ destination: otra, asset: Asset.native(), amount: '1' }));
  return builder.setTimeout(0).build().toXDR();
}

const visto = (xdr: string) => decodeTransactionXdr(xdr) as DecodedPaymentDetails;

describe('solicitudes de firma externas (P6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    keystore.getPublicKey.mockResolvedValue(yo.publicKey());
    keystore.signTransactionXdr.mockResolvedValue('FIRMADO');
    http.post.mockResolvedValue({ data: { id: 'r', status: 'approved' } });
  });

  it('firma el pago mostrado con el motivo `payment` y la red del build', async () => {
    const xdr = pago();
    await resolveSignatureRequest('r', 'approve', xdr, undefined, 't', visto(xdr));
    // `payment` es el motivo que acepta el firmador nativo de Android.
    expect(keystore.signTransactionXdr).toHaveBeenCalledWith(xdr, Networks.TESTNET, 'payment');
  });

  it.each([
    ['otra red', () => pago(), Networks.PUBLIC],
    ['una transaccion de otra cuenta', () => pago({ source: otra }), undefined],
    ['dos operaciones', () => pago({ dos: true }), undefined],
  ])('rechaza %s', async (_n, xdr, red) => {
    const x = xdr();
    await expect(resolveSignatureRequest('r', 'approve', x, red, 't', visto(x))).rejects.toBeTruthy();
    expect(keystore.signTransactionXdr).not.toHaveBeenCalled();
  });

  it('rechaza si el pago no es el que se mostro', async () => {
    const mostrado = visto(pago({ monto: '1' }));
    await expect(resolveSignatureRequest('r', 'approve', pago({ monto: '900' }), undefined, 't', mostrado)).rejects.toBeTruthy();
    expect(keystore.signTransactionXdr).not.toHaveBeenCalled();
  });

  it('rechaza sin un pago mostrado', async () => {
    await expect(resolveSignatureRequest('r', 'approve', pago(), undefined, 't')).rejects.toBeTruthy();
    expect(keystore.signTransactionXdr).not.toHaveBeenCalled();
  });
});
