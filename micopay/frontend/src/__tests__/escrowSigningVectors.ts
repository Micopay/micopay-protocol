import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { Buffer } from 'buffer';
import catalogFile from '../../escrow-contracts.json';
import { parseEscrowCatalog, type EscrowCatalogEntry } from '../constants/escrowCatalogCore';

/**
 * Vectores compartidos por la politica de JS y la de Java. `escrowSigningPolicy.test.ts`
 * los genera, los comprueba y exige que coincidan con
 * `android/app/src/test/resources/escrowSigningVectors.txt`, que lee el JUnit.
 * Para regenerar el archivo: `UPDATE_ESCROW_VECTORS=1 npx vitest run escrowSigningPolicy`.
 */

export const CATALOG: EscrowCatalogEntry[] = parseEscrowCatalog(catalogFile, 'TESTNET');
const byContract = (id: string) => CATALOG.find((e) => e.contract === id)!;
export const USDC = byContract('CALS46FVLSLLPASFHAZVRCSQCUFUSKW64547L6OUDLLPEORKNCXDUDH3');
export const USDC_OLD = byContract('CDUI253FSVVVXUBI4SU3PEQIDNCYWGABGUOCRBIINRCJ4SJ5XVKWYGAX');
export const XLM = byContract('CCX5E4ALJ5J5ZUOW7ZKXYDJ23ZREKDWYR6JR62NBOSTHUQ3LIGKG6GU4');
/** Un contrato valido que no esta en el catalogo. */
export const FOREIGN = StrKey.encodeContract(Buffer.alloc(32, 1));

export const SIGNER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
export const OTHER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const BUYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();

const AMOUNT = 1_000_000n;
const FEE = 10_000n;
const KEY = nativeToScVal(Buffer.alloc(32, 9));
const TRADE_ID = nativeToScVal(Buffer.alloc(32, 8));
const SECRET = nativeToScVal(Buffer.alloc(32, 7));

const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
const addr = (a: string) => new Address(a).toScVal();

function args(fn: string, seller = SIGNER): xdr.ScVal[] {
  switch (fn) {
    case 'lock':
      return [addr(seller), addr(BUYER), i128(AMOUNT), i128(FEE), KEY, nativeToScVal(120, { type: 'u32' })];
    case 'release':
      return [TRADE_ID, SECRET];
    default:
      return [TRADE_ID];
  }
}

function contractFn(contract: string, fn: string, fnArgs: xdr.ScVal[]): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(contract).toScAddress(),
    functionName: fn,
    args: fnArgs,
  });
}

function invocation(contract: string, fn: string, fnArgs: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(contractFn(contract, fn, fnArgs)),
    subInvocations: subs,
  });
}

function transfer(sac: string, from: string, to: string, amount: bigint) {
  return invocation(sac, 'transfer', [addr(from), addr(to), i128(amount)]);
}

const sourceAuth = (root: xdr.SorobanAuthorizedInvocation) => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
  rootInvocation: root,
});

const addressAuth = (who: string, root: xdr.SorobanAuthorizedInvocation) => new xdr.SorobanAuthorizationEntry({
  credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
    address: new Address(who).toScAddress(),
    nonce: new xdr.Int64(7),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  })),
  rootInvocation: root,
});

interface CallOptions {
  contract?: string;
  fn?: string;
  callArgs?: xdr.ScVal[];
  auth?: xdr.SorobanAuthorizationEntry[];
  opSource?: string;
}

function call(o: CallOptions & { fn: string }) {
  const contract = o.contract ?? USDC.contract;
  return Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(contractFn(contract, o.fn, o.callArgs ?? args(o.fn))),
    auth: o.auth ?? [],
    ...(o.opSource ? { source: o.opSource } : {}),
  });
}

export function buildTx(ops: xdr.Operation[], source = SIGNER, network = Networks.TESTNET): string {
  const builder = new TransactionBuilder(new Account(source, '100'), { fee: '1000', networkPassphrase: network });
  ops.forEach((op) => builder.addOperation(op));
  return builder.setTimeout(0).build().toXDR();
}

/** `lock` como lo devuelve la simulacion: una transferencia de monto + comision al escrow. */
export function lockOp(entry = USDC, opts: {
  sac?: string; to?: string; amount?: bigint; seller?: string; extraSub?: boolean; credentials?: 'source' | 'address';
} = {}): xdr.Operation {
  const seller = opts.seller ?? SIGNER;
  const a = args('lock', seller);
  const subs = [transfer(opts.sac ?? entry.sac, seller, opts.to ?? entry.contract, opts.amount ?? AMOUNT + FEE)];
  if (opts.extraSub) subs.push(transfer(entry.sac, seller, OTHER, 1n));
  const root = invocation(entry.contract, 'lock', a, subs);
  const auth = opts.credentials === 'address' ? addressAuth(seller, root) : sourceAuth(root);
  return call({ contract: entry.contract, fn: 'lock', callArgs: a, auth: [auth] });
}

/** release, decline o report_paid: una autorizacion de quien firma, sin subllamadas. */
export function buyerOp(fn: string, opts: {
  contract?: string; authorizer?: string; withSub?: boolean; rootArgs?: xdr.ScVal[];
} = {}): xdr.Operation {
  const contract = opts.contract ?? USDC.contract;
  const subs = opts.withSub ? [transfer(USDC.sac, SIGNER, OTHER, 1n)] : [];
  const root = invocation(contract, fn, opts.rootArgs ?? args(fn), subs);
  const auth = opts.authorizer ? addressAuth(opts.authorizer, root) : sourceAuth(root);
  return call({ contract, fn, auth: [auth] });
}

export function refundOp(withAuth = false): xdr.Operation {
  const auth = withAuth ? [sourceAuth(invocation(USDC.contract, 'refund', args('refund')))] : [];
  return call({ fn: 'refund', auth });
}

export function paymentOp(): xdr.Operation {
  return Operation.payment({ destination: OTHER, asset: new Asset('USDC', USDC.issuer!), amount: '1' });
}

export interface Vector {
  name: string;
  reason: string;
  ok: boolean;
  xdr: string;
}

export function vectors(): Vector[] {
  const v = (name: string, reason: string, ok: boolean, ops: xdr.Operation[], source = SIGNER): Vector => ({
    name, reason, ok, xdr: buildTx(ops, source),
  });
  return [
    v('lock_source_credentials', 'lock', true, [lockOp()]),
    v('lock_address_credentials', 'lock', true, [lockOp(USDC, { credentials: 'address' })]),
    v('lock_xlm', 'lock', true, [lockOp(XLM)]),
    v('release', 'release', true, [buyerOp('release')]),
    v('release_address_credentials', 'release', true, [buyerOp('release', { authorizer: SIGNER })]),
    v('release_close_only_contract', 'release', true, [buyerOp('release', { contract: USDC_OLD.contract })]),
    v('decline', 'decline', true, [buyerOp('decline')]),
    v('report_paid', 'report_paid', true, [buyerOp('report_paid')]),
    v('refund_without_auth', 'refund', true, [refundOp()]),
    v('payment', 'payment', true, [paymentOp()]),

    v('contract_not_in_catalog', 'release', false, [buyerOp('release', { contract: FOREIGN })]),
    v('lock_on_close_only_contract', 'lock', false, [lockOp(USDC_OLD)]),
    v('lock_transfer_wrong_sac', 'lock', false, [lockOp(USDC, { sac: XLM.sac })]),
    v('lock_transfer_wrong_amount', 'lock', false, [lockOp(USDC, { amount: AMOUNT + FEE + 1n })]),
    v('lock_transfer_other_destination', 'lock', false, [lockOp(USDC, { to: XLM.contract })]),
    v('lock_extra_sub_invocation', 'lock', false, [lockOp(USDC, { extraSub: true })]),
    v('lock_seller_not_signer', 'lock', false, [lockOp(USDC, { seller: OTHER })]),
    v('lock_seller_authorized_by_other', 'lock', false, [lockOp(USDC, { seller: OTHER, credentials: 'address' })]),
    v('release_with_sub_invocation', 'release', false, [buyerOp('release', { withSub: true })]),
    v('release_auth_other_account', 'release', false, [buyerOp('release', { authorizer: OTHER })]),
    v('release_auth_other_args', 'release', false, [buyerOp('release', { rootArgs: [TRADE_ID, KEY] })]),
    v('refund_with_auth', 'refund', false, [refundOp(true)]),
    v('function_not_allowed', 'release', false, [call({ fn: 'withdraw', callArgs: [TRADE_ID] })]),
    v('reason_mismatch', 'release', false, [lockOp()]),
    v('payment_reason_with_contract', 'payment', false, [buyerOp('release')]),
    v('sign_request_with_contract', 'sign_request', false, [buyerOp('release')]),
    v('two_operations', 'release', false, [buyerOp('release'), buyerOp('release')]),
    v('operation_other_source', 'release', false, [call({ fn: 'release', opSource: OTHER, auth: [] })]),
  ];
}

export function encodedCatalog(catalog: readonly EscrowCatalogEntry[] = CATALOG): string {
  return catalog.map((e) => `${e.contract}|${e.sac}|${e.create ? 1 : 0}`).join(',');
}

export function vectorsFile(): string {
  const lines = [
    '# Generado por src/__tests__/escrowSigningPolicy.test.ts. No editar a mano.',
    '# catalog<TAB>CONTRATO|SAC|crea  /  ok|deny<TAB>reason<TAB>nombre<TAB>xdr (firmante = signer)',
    `signer\t${SIGNER}`,
    `catalog\t${encodedCatalog()}`,
    ...vectors().map((x) => `${x.ok ? 'ok' : 'deny'}\t${x.reason}\t${x.name}\t${x.xdr}`),
  ];
  return `${lines.join('\n')}\n`;
}
