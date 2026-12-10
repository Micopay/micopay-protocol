import axios from 'axios';
import { extractApiErrorPayload, toApiError } from '../utils/apiError';
import { FeeBumpTransaction, TransactionBuilder, type Operation } from '@stellar/stellar-sdk';
import { getPublicKey, signTransactionXdr } from '../lib/keystore';
import { configuredNetworkPassphrase } from '../constants/escrowCatalog';
import { decodeTransactionXdr, type DecodedPaymentDetails } from './transactionDecoder';
import i18n from '../i18n';
import { PROFILE } from '../network/profile';
import { installNetworkCheck } from '../network/backendNetwork';

const tr = (key: string) => i18n.t(key);

const BASE_URL = PROFILE.apiUrl;
const http = axios.create({ baseURL: BASE_URL });
installNetworkCheck(http);

function authHeaders(token: string) {
  return { headers: { Authorization: `Bearer ${token}` } };
}

export interface SignatureRequest {
  id: string;
  app_name: string;
  app_icon?: string;
  instruction?: string | null;
  xdr: string;
  network_passphrase?: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  created_at: string;
  expires_at: string;
}

export type ResolveAction = 'approve' | 'reject';

export interface ResolveSignatureRequestResult {
  id: string;
  status: 'approved' | 'rejected';
  signed_xdr?: string;
}

/**
 * Fetch a single signature request by ID. `/sign-requests/:id` es del
 * dispositivo que la creo; la app lee `/details` con su sesion.
 */
export async function getSignatureRequest(id: string, token?: string): Promise<SignatureRequest> {
  try {
    const config = token ? authHeaders(token) : {};
    const res = await http.get(`/sign-requests/${id}/details`, config);
    return res.data;
  } catch (err: any) {
    throw toApiError(err);
  }
}

/**
 * Fetch pending signature requests for current user.
 */
export async function getPendingSignatureRequests(token: string): Promise<SignatureRequest[]> {
  try {
    const res = await http.get('/sign-requests/pending', authHeaders(token));
    return res.data;
  } catch (err: any) {
    throw toApiError(err);
  }
}

/**
 * Lo unico que una solicitud externa puede pedir firmar: un pago simple de esta
 * cuenta, en la red del build, igual al que se mostro en pantalla. La red la
 * fija el build; la que mande la solicitud solo puede coincidir con ella.
 */
export async function assertApprovablePayment(
  xdr: string,
  networkPassphrase: string | undefined,
  shown: DecodedPaymentDetails | undefined,
): Promise<string> {
  const passphrase = configuredNetworkPassphrase();
  if (networkPassphrase && networkPassphrase !== passphrase) throw new Error(tr('signatureApproval.errors.wrongNetwork'));

  const parsed = TransactionBuilder.fromXDR(xdr, passphrase);
  if (parsed instanceof FeeBumpTransaction || parsed.signatures.length !== 0) {
    throw new Error(tr('signatureApproval.errors.notPayment'));
  }
  if (parsed.operations.length !== 1 || parsed.operations[0].type !== 'payment') {
    throw new Error(tr('signatureApproval.errors.notPayment'));
  }
  const account = await getPublicKey();
  const op = parsed.operations[0] as Operation.Payment;
  if (!account || parsed.source !== account || (op.source && op.source !== account)) {
    throw new Error(tr('signatureApproval.errors.otherAccount'));
  }

  const decoded = decodeTransactionXdr(xdr, passphrase);
  if (!shown || decoded.type !== 'payment'
    || decoded.destination !== shown.destination
    || decoded.amount !== shown.amount
    || decoded.assetCode !== shown.assetCode
    || decoded.assetIssuer !== shown.assetIssuer) {
    throw new Error(tr('signatureApproval.errors.changed'));
  }
  return passphrase;
}

/**
 * Resolve a signature request by approving (signing local XDR) or rejecting.
 * `shown` es el pago que vio la persona; sin el, no se aprueba.
 */
export async function resolveSignatureRequest(
  id: string,
  action: ResolveAction,
  xdr?: string,
  networkPassphrase?: string,
  token?: string,
  shown?: DecodedPaymentDetails,
): Promise<ResolveSignatureRequestResult> {
  try {
    let signedXdr: string | undefined;

    if (action === 'approve') {
      if (!xdr) {
        throw new Error('Transaction XDR is required for approval');
      }
      const passphrase = await assertApprovablePayment(xdr, networkPassphrase, shown);
      signedXdr = await signTransactionXdr(xdr, passphrase, 'payment');
    }

    const payload = {
      action,
      ...(signedXdr ? { signed_xdr: signedXdr } : {}),
    };

    const config = token ? authHeaders(token) : {};
    const res = await http.post(`/sign-requests/${id}/resolve`, payload, config);
    return res.data;
  } catch (err: any) {
    throw toApiError(err);
  }
}

/**
 * Parse pairing payload from QR code or deeplink URL.
 * Accepts either:
 * - A full URL string, e.g. "micopay://sign-request?id=123" or "https://app.micopay.io/sign-request?id=123"
 * - A JSON string with { id: "123" }
 * - A raw request ID string.
 */
export function parsePairingPayload(payload: string): { requestId: string } | null {
  if (!payload || typeof payload !== 'string') return null;
  const trimmed = payload.trim();
  if (!trimmed) return null;

  // Case 1: Deep link or HTTP URL
  if (trimmed.includes('://') || trimmed.startsWith('micopay:')) {
    try {
      const url = new URL(trimmed);
      const id = url.searchParams.get('id') || url.searchParams.get('requestId');
      if (id) return { requestId: id };
      const pathParts = url.pathname.split('/').filter(Boolean);
      if (pathParts.length > 0) {
        const lastPart = pathParts[pathParts.length - 1];
        if (lastPart && lastPart !== 'sign-request') {
          return { requestId: lastPart };
        }
      }
    } catch {
      // Fall through if URL parsing fails
    }
  }

  // Case 2: JSON object
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const id = data.id || data.requestId || data.signRequestId;
      if (id && typeof id === 'string') {
        return { requestId: id };
      }
    } catch {
      // Fall through
    }
  }

  // Case 3: Raw ID (alphanumeric/uuid)
  if (/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    return { requestId: trimmed };
  }

  return null;
}
