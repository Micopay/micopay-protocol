import {
  Address,
  FeeBumpTransaction,
  Transaction,
  nativeToScVal,
  scValToNative,
  xdr,
  type Operation,
} from '@stellar/stellar-sdk';
import { findEscrowEntry, type EscrowCatalogEntry } from '../constants/escrowCatalog';
import i18n from '../i18n';

/**
 * P2 de la lista fija: que puede firmar la app cuando la transaccion llama a un
 * contrato. La misma regla vive en Java (`EscrowSigningPolicy.java`) y las dos
 * se prueban con los mismos vectores (`escrowSigningVectors.txt`).
 *
 * No basta con que el contrato exterior sea nuestro. Se revisa la intencion
 * completa: contrato del catalogo, funcion, argumentos, quien autoriza y que
 * subinvocaciones lleva cada autorizacion. Cualquier forma desconocida se
 * rechaza.
 */

export const ESCROW_FUNCTIONS = { lock: 6, release: 2, decline: 1, refund: 1, report_paid: 1 } as const;
export type EscrowFunction = keyof typeof ESCROW_FUNCTIONS;

export class ContractNotAllowedError extends Error {
  /** Motivo tecnico, para pruebas y registros; la persona ve el mensaje. */
  constructor(public readonly code: string) {
    super(i18n.t('escrowPolicy.denied'));
    this.name = 'ContractNotAllowedError';
  }
}

const deny = (code: string): never => {
  throw new ContractNotAllowedError(code);
};

const sameScVal = (a: xdr.ScVal, b: xdr.ScVal): boolean => a.toXDR('base64') === b.toXDR('base64');

function sameArgs(a: readonly xdr.ScVal[], b: readonly xdr.ScVal[]): boolean {
  return a.length === b.length && a.every((v, i) => sameScVal(v, b[i]));
}

function contractFnOf(invocation: xdr.SorobanAuthorizedInvocation): xdr.InvokeContractArgs {
  const fn = invocation.function();
  if (fn.switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') deny('auth_not_contract_fn');
  return fn.contractFn();
}

/** La autorizacion tiene que ser de la cuenta que firma. */
function assertAuthorizer(entry: xdr.SorobanAuthorizationEntry, account: string): void {
  const credentials = entry.credentials();
  const kind = credentials.switch().name;
  if (kind === 'sorobanCredentialsSourceAccount') return;
  if (kind === 'sorobanCredentialsAddress') {
    const who = Address.fromScAddress(credentials.address().address()).toString();
    if (who === account) return;
    deny('auth_other_account');
  }
  deny('auth_unknown_credentials');
}

function expectedLockTransfer(entry: EscrowCatalogEntry, args: readonly xdr.ScVal[]): xdr.ScVal[] {
  const amount = BigInt(scValToNative(args[2]) as bigint);
  const fee = BigInt(scValToNative(args[3]) as bigint);
  return [args[0], new Address(entry.contract).toScVal(), nativeToScVal(amount + fee, { type: 'i128' })];
}

export interface InvocationCheck {
  /** Cuenta que firma: la de la llave local o la billetera conectada. */
  account: string;
  catalog?: readonly EscrowCatalogEntry[];
  /** Funcion que la persona aprobo; sin ella, solo se exige que sea una del escrow. */
  action?: EscrowFunction;
}

/** Revisa UNA operacion `invokeHostFunction`. Devuelve el contrato y la funcion. */
export function assertEscrowInvocation(
  operation: Operation.InvokeHostFunction,
  check: InvocationCheck,
): { entry: EscrowCatalogEntry; action: EscrowFunction } {
  const { account } = check;
  if (operation.source && operation.source !== account) deny('op_other_source');
  if (operation.func.switch().name !== 'hostFunctionTypeInvokeContract') deny('not_contract_call');

  const call = operation.func.invokeContract();
  const contractId = Address.fromScAddress(call.contractAddress()).toString();
  const entry = findEscrowEntry(contractId, check.catalog) ?? deny('contract_not_in_catalog');

  const action = call.functionName().toString() as EscrowFunction;
  if (!Object.prototype.hasOwnProperty.call(ESCROW_FUNCTIONS, action)) deny('function_not_allowed');
  if (check.action && check.action !== action) deny('function_not_intended');
  const args = call.args();
  if (args.length !== ESCROW_FUNCTIONS[action]) deny('arg_count');
  if (action === 'lock' && !entry.create) deny('contract_closes_only');

  const auth = operation.auth ?? [];
  if (action === 'refund') {
    // `refund` no pide autorizacion de nadie: si trae una, no es la nuestra.
    if (auth.length !== 0) deny('refund_with_auth');
    return { entry, action };
  }
  if (auth.length !== 1) deny('auth_count');
  assertAuthorizer(auth[0], account);

  const root = auth[0].rootInvocation();
  const rootFn = contractFnOf(root);
  if (Address.fromScAddress(rootFn.contractAddress()).toString() !== contractId
    || rootFn.functionName().toString() !== action
    || !sameArgs(rootFn.args(), args)) {
    deny('auth_root_mismatch');
  }

  const subs = root.subInvocations();
  if (action !== 'lock') {
    if (subs.length !== 0) deny('unexpected_sub_invocation');
    return { entry, action };
  }

  // lock: quien bloquea es quien firma, y autoriza una sola transferencia de
  // monto + comision hacia este contrato, en el SAC de este contrato.
  if (Address.fromScVal(args[0]).toString() !== account) deny('lock_seller_not_signer');
  if (subs.length !== 1) deny('lock_sub_count');
  const transfer = contractFnOf(subs[0]);
  if (Address.fromScAddress(transfer.contractAddress()).toString() !== entry.sac
    || transfer.functionName().toString() !== 'transfer'
    || !sameArgs(transfer.args(), expectedLockTransfer(entry, args))
    || subs[0].subInvocations().length !== 0) {
    deny('lock_transfer_mismatch');
  }
  return { entry, action };
}

/**
 * La puerta de `signTransactionXdr`: se llama antes de abrir la billetera o de
 * pedir la firma nativa. Las transacciones sin llamadas a contratos (pagos,
 * trustlines, SEP-10) pasan aqui sin cambios; tienen sus propias reglas.
 */
export function assertSignableTransaction(
  tx: Transaction | FeeBumpTransaction,
  check: Omit<InvocationCheck, 'action'> & {
    /** El motivo con que se pidio la firma; para un contrato, la funcion aprobada. */
    reason: string;
    networkPassphrase: string;
    expectedPassphrase: string;
  },
): void {
  if (tx instanceof FeeBumpTransaction) deny('fee_bump');
  const parsed = tx as Transaction;
  const calls = parsed.operations.filter((op) => op.type === 'invokeHostFunction');
  if (calls.length === 0) return;
  if (check.networkPassphrase !== check.expectedPassphrase) deny('wrong_network');
  if (parsed.source !== check.account) deny('tx_other_source');
  if (parsed.operations.length !== 1) deny('more_than_one_operation');
  // Un pago o una solicitud generica nunca firman una llamada a contrato.
  if (!Object.prototype.hasOwnProperty.call(ESCROW_FUNCTIONS, check.reason)) deny('function_not_intended');
  assertEscrowInvocation(calls[0] as Operation.InvokeHostFunction, {
    account: check.account,
    catalog: check.catalog,
    action: check.reason as EscrowFunction,
  });
}
