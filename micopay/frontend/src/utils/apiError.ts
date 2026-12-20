import axios from 'axios';
import { resolveErrorMessage } from '../constants/errorMap';
import i18n from '../i18n';

const tr = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

export interface ApiErrorPayload {
  message: string;
  error?: string;
  required_level?: 1 | 2;
  current_level?: number;
  /** Full correlation ID returned by the backend in every error response. */
  request_id?: string;
  /** Short human-friendly code (e.g. "3f2a-bc91") for support conversations. */
  support_code?: string;
}

/**
 * Error carrying the normalized API payload so the UI can surface the safe
 * message plus the optional machine-readable `error`, `request_id` and
 * `support_code` fields.
 */
export class ApiError extends Error {
  readonly code?: string;
  readonly requestId?: string;
  readonly supportCode?: string;
  readonly requiredLevel?: 1 | 2;
  readonly currentLevel?: number;

  constructor(payload: ApiErrorPayload) {
    super(payload.message);
    this.name = 'ApiError';
    this.code = payload.error;
    this.requestId = payload.request_id;
    this.supportCode = payload.support_code;
    this.requiredLevel = payload.required_level;
    this.currentLevel = payload.current_level;
  }
}

/** Build an `ApiError` from a normalized payload (used in service catch blocks). */
export function toApiError(payload: ApiErrorPayload): ApiError {
  return new ApiError(payload);
}

/**
 * Mensaje del servidor en el idioma activo (#512).
 *
 * EL HUECO: el servidor manda el texto de su error en español y la app lo mostraba tal
 * cual, tambien con la app en ingles.
 *
 * LO QUE ESTO ES, Y LO QUE NO: si el codigo tiene clave en `apiErrors.*`, se
 * muestra ese texto; si no, el mensaje del servidor como hasta ahora. Solo
 * tienen clave los codigos con un unico mensaje fijo en el backend: los que
 * traen datos (limites, minutos, montos) o cambian de texto segun el caso
 * siguen con el del servidor, para no perder lo que dicen. El texto en
 * español de cada clave es el del backend (`apiErrorsI18n.test.ts` lo vigila).
 * No cambia el backend ni la decision de cuando se muestra un mensaje.
 */
export function localizeServerMessage(code: string | undefined, serverMessage: string): string {
  if (!code) return serverMessage;
  const key = `apiErrors.${code}`;
  return i18n.exists(key) ? i18n.t(key) : serverMessage;
}

/**
 * Normalizes Fastify `setErrorHandler` payloads (`{ error, message }`) and Axios failures
 * so UI can show a safe string + optional machine-readable `error` key (#20 error path).
 *
 * Since #81 the backend includes `request_id` and `support_code` in every error
 * response — this function now surfaces those for the UI to display.
 */
export function extractApiErrorPayload(err: unknown): ApiErrorPayload {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as
      | { message?: string; error?: string; code?: string; request_id?: string; support_code?: string; required_level?: number; current_level?: number }
      | undefined;
    const resolved = resolveErrorMessage({
      response: {
        status: err.response?.status,
        data,
      },
      message: err.message,
    });
    // Backend's global error handler sends `code` (see index.ts setErrorHandler),
    // not `error` — `error` is kept as a fallback for any endpoint that still
    // uses the older shape.
    const error = typeof data?.code === 'string' ? data.code : typeof data?.error === 'string' ? data.error : undefined;
    // Un 409 de reglas de la operacion trae su propio texto para el usuario
    // (p. ej. RELEASE_QR_ACTIVE dice cuanto esperar): el generico lo tapaba.
    const message =
      err.response?.status === 409 && typeof data?.message === 'string' && data.message.length > 0
        ? localizeServerMessage(error, data.message)
        : resolved.message;
    const request_id = typeof data?.request_id === 'string' ? data.request_id : undefined;
    const support_code = typeof data?.support_code === 'string' ? data.support_code : undefined;
    const required_level = data?.required_level === 1 || data?.required_level === 2 ? data.required_level : undefined;
    const current_level = typeof data?.current_level === 'number' ? data.current_level : undefined;

    return { message, error, request_id, support_code, required_level, current_level };
  }
  if (err instanceof Error) {
    const resolved = resolveErrorMessage(err);
    return { message: resolved.message };
  }
  return { message: resolveErrorMessage(undefined).message };
}

export type ApiErrorAction = 'retry' | 'support' | 'choose_agent' | 'verify_identity';

export interface MappedApiError {
  message: string;
  error?: string;
  action: ApiErrorAction;
  status?: number;
  requiredLevel?: 1 | 2;
  currentLevel?: number;
}

/** Maps network / HTTP failures to Spanish copy with a suggested user action. */
export function mapApiError(err: unknown): MappedApiError {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const { message, error, required_level, current_level } = extractApiErrorPayload(err);

    if (error === 'RECEIVER_NOT_READY') {
      const serverMessage = typeof (err.response?.data as { message?: unknown } | undefined)?.message === 'string'
        ? (err.response?.data as { message: string }).message
        : message;
      return {
        message: serverMessage,
        error,
        action: 'choose_agent',
        status,
      };
    }

    // WP6: el servidor ya explica que falta (linea de confianza o saldo del
    // USDC que usa el escrow); el mapa generico lo cambiaba por "No pudimos
    // terminar esta accion".
    if (error === 'LOCK_TRUSTLINE_MISSING' || error === 'LOCK_INSUFFICIENT_BALANCE') {
      const serverMessage = typeof (err.response?.data as { message?: unknown } | undefined)?.message === 'string'
        ? (err.response?.data as { message: string }).message
        : message;
      return {
        message: serverMessage,
        error,
        action: 'retry',
        status,
      };
    }

    // Ensayo F2: el emisor del token congelo una cuenta. Reintentar no sirve y
    // los fondos siguen en el escrow: el servidor dice cual paso fallo.
    if (error === 'ESCROW_ACCOUNT_FROZEN') {
      const serverMessage = typeof (err.response?.data as { message?: unknown } | undefined)?.message === 'string'
        ? (err.response?.data as { message: string }).message
        : message;
      return {
        message: serverMessage,
        error,
        action: 'support',
        status,
      };
    }

    if (!err.response) {
      return {
        message: tr('apiErrorText.offline'),
        error,
        action: 'retry',
      };
    }

    if (error === 'KYC_TIER_INSUFFICIENT') {
      return {
        message,
        error,
        action: 'verify_identity',
        status,
        requiredLevel: required_level,
        currentLevel: current_level,
      };
    }

    switch (status) {
      case 401:
        return {
          message: tr('apiErrorText.session'),
          error,
          action: 'support',
          status,
        };
      case 409:
        return {
          message:
            message === 'Something went wrong. Please try again.'
              ? tr('apiErrorText.conflict')
              : message,
          error,
          action: 'support',
          status,
        };
      case 500:
      case 502:
      case 503:
        return {
          message: tr('apiErrorText.server'),
          error,
          action: 'retry',
          status,
        };
      default:
        return {
          message:
            message === 'Something went wrong. Please try again.'
              ? tr('apiErrorText.unexpected')
              : message,
          error,
          action: status !== undefined && status >= 400 && status < 500 ? 'support' : 'retry',
          status,
        };
    }
  }

  if (err instanceof ApiError && err.code === 'KYC_TIER_INSUFFICIENT') {
    return {
      message: err.message,
      error: err.code,
      action: 'verify_identity',
      requiredLevel: err.requiredLevel,
      currentLevel: err.currentLevel,
    };
  }

  if (err instanceof Error) {
    return { message: err.message, action: 'retry' };
  }

  return {
    message: tr('apiErrorText.unexpected'),
    action: 'retry',
  };
}
