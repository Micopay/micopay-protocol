import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../middleware/auth.middleware.js';
import db from '../db/schema.js';
import { UpstreamError, NotFoundError, BadRequestError } from '../utils/errors.js';
import { createOnboardingUrl, getKycStatus } from '../services/etherfuse.service.js';
import {
  createDiditSession,
  currentDiditEnvironment,
  diditEnrollmentOpen,
  diditPayloadEnvironment,
  diditRecordChangedAt,
  diditWorkflowIdForLevel,
  diditGrantedLevel,
  extractDiditDecisionReason,
  mapDiditStatus,
} from '../services/didit.service.js';
import { applyDiditDelivery, applyPendingDiditDeliveries } from '../services/diditDecision.service.js';
import { verifyDiditWebhookSignatures } from '../lib/webhook-auth.js';
import { CircuitOpenError, UpstreamTimeoutError } from '../lib/circuitBreaker.js';
import { getEffectiveKycLevel } from '../services/kyc-gate.service.js';

// Etherfuse uses a HOSTED onboarding flow: we generate customerId/bankAccountId
// UUIDs and a presigned URL; the user completes identity verification, document
// upload, bank account (CLABE) linking, and agreement signing on Etherfuse's own
// page. We never collect KYC data ourselves. These IDs are permanently bound to
// the user once submitted — see docs/SPEI_ANCHOR_PLAN.md.

interface UserRow {
  id: string;
  stellar_address: string;
  username: string | null;
  email: string | null;
  etherfuse_customer_id: string | null;
  etherfuse_bank_account_id: string | null;
}

// RFC 5322 is a whole thing; this just catches obvious typos before we round-trip
// to Etherfuse (which does its own real validation server-side).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface DiditSessionRow {
  session_id: string;
  user_id: string;
  requested_level: number;
  status: 'pending' | 'approved' | 'rejected';
  decision_reason: string | null;
}

// KYC-1: aqui vivia `parseVendorData`, que leia usuario y nivel del cuerpo
// del webhook para decidir a quien verificar. Se retira a proposito: ese dato
// vuelve del proveedor y no puede ser la fuente de la decision. Ahora el
// `session_id` se resuelve contra `kyc_didit_sessions` y de ahi salen el
// usuario y el nivel. `vendor_data` va solo como el user id: Didit pide un
// identificador estable por persona, no uno por nivel.

async function startEtherfuseKyc(request: any) {
  if (!process.env.ETHERFUSE_API_KEY) {
    throw new UpstreamError(
      'ETHERFUSE_NOT_CONFIGURED',
      'La verificación de identidad no está disponible por el momento.',
      'ETHERFUSE_API_KEY not configured',
      503,
    );
  }

  const userId = request.user.id;
  const user = await db.getOne<UserRow>(
    'SELECT id, stellar_address, username, email, etherfuse_customer_id, etherfuse_bank_account_id FROM users WHERE id = $1',
    [userId],
  );
  if (!user) {
    throw new NotFoundError('User not found');
  }

  // Etherfuse's userInfo.email was optional until 2026-07-25, when it started
  // rejecting onboarding-url requests without it. MicoPay's Stellar-keypair
  // auth never collected an email from anyone, so the first time a user hits
  // this route we need one — either already on file, or freshly submitted.
  let email = user.email;
  const submittedEmail = typeof request.body?.email === 'string' ? request.body.email.trim() : undefined;
  if (!email && submittedEmail) {
    if (!EMAIL_RE.test(submittedEmail)) {
      throw new BadRequestError(
        'INVALID_EMAIL',
        'El correo no parece válido.',
        `Rejected malformed email for user ${userId}`,
      );
    }
    await db.execute('UPDATE users SET email = $1 WHERE id = $2', [submittedEmail, userId]);
    email = submittedEmail;
  }
  if (!email) {
    throw new BadRequestError(
      'EMAIL_REQUIRED',
      'Etherfuse necesita un correo para verificar tu identidad.',
      `User ${userId} has no email on file and none was submitted`,
    );
  }

  let { etherfuse_customer_id: customerId, etherfuse_bank_account_id: bankAccountId } = user;
  if (!customerId || !bankAccountId) {
    customerId = customerId ?? randomUUID();
    bankAccountId = bankAccountId ?? randomUUID();
    await db.execute(
      'UPDATE users SET etherfuse_customer_id = $1, etherfuse_bank_account_id = $2 WHERE id = $3',
      [customerId, bankAccountId, userId],
    );
  }

  try {
    const onboardingUrl = await createOnboardingUrl({
      customerId,
      bankAccountId,
      publicKey: user.stellar_address,
      userInfo: { email, displayName: user.username ?? undefined },
    });
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    return { onboardingUrl, expiresAt };
  } catch (err: any) {
    // Upstream unavailable or timed out: keep its 503/504 and message.
    if (err instanceof CircuitOpenError || err instanceof UpstreamTimeoutError) throw err;
    throw new UpstreamError(
      'ETHERFUSE_ONBOARDING_FAILED',
      'No se pudo iniciar la verificación de identidad. Intenta de nuevo en unos minutos.',
      err.message || 'Failed to create Etherfuse onboarding URL',
    );
  }
}

async function startDiditKyc(request: any) {
  if (!process.env.DIDIT_API_KEY) {
    throw new UpstreamError(
      'DIDIT_NOT_CONFIGURED',
      'La verificación de identidad no está disponible por el momento.',
      'DIDIT_API_KEY not configured',
      503,
    );
  }

  // C0: cerrado mientras se drenan las sesiones del entorno anterior.
  if (!diditEnrollmentOpen()) {
    throw new UpstreamError(
      'DIDIT_ENROLLMENT_CLOSED',
      'La verificación de identidad está en mantenimiento. Intenta de nuevo más tarde.',
      'DIDIT_ENROLLMENT_OPEN=false',
      503,
    );
  }

  const userId = request.user.id;
  const level = request.query?.level === '2' ? 2 : 1;

  // Cada nivel tiene su workflow. Antes el nivel 2 usaba el del nivel 1 y al
  // aprobarse grababa nivel 2 sin que nadie revisara el domicilio.
  const workflowId = diditWorkflowIdForLevel(level);
  if (!workflowId) {
    throw new UpstreamError(
      'DIDIT_NOT_CONFIGURED',
      'La verificación de identidad no está disponible por el momento.',
      `Didit workflow for level ${level} not configured`,
      503,
    );
  }

  const user = await db.getOne<{ id: string }>('SELECT id FROM users WHERE id = $1', [userId]);
  if (!user) {
    throw new NotFoundError('User not found');
  }

  try {
    const session = await createDiditSession({ vendorData: userId, workflowId });

    // Didit devuelve la misma sesion si la persona tiene una sin terminar en
    // ese workflow. Ya esta registrada: no se inserta dos veces. En una sola
    // sentencia, para que un doble toque simultaneo no choque con el UNIQUE.
    // C0: el entorno y el workflow se guardan explícitos, no por omisión.
    const inserted = await db.insertUnique(
      `INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, workflow_id)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING *`,
      [session.sessionId, userId, diditGrantedLevel(level), currentDiditEnvironment(), workflowId],
      'session_id',
    );

    // Un aviso que llegó antes que este INSERT quedó guardado; se aplica ahora.
    // Solo cuando la fila es nueva: si ya existía, sus avisos ya se aplicaron.
    if (inserted) {
      await applyPendingDiditDeliveries(session.sessionId).catch((err: unknown) => {
        request.log.error({ err, session_id: session.sessionId, category: 'kyc.didit' }, 'Didit: pending deliveries not applied');
      });
    }

    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    return { onboardingUrl: session.url, expiresAt };
  } catch (err: any) {
    // Didit unavailable or timed out: keep its 503/504 and message.
    if (err instanceof CircuitOpenError || err instanceof UpstreamTimeoutError) throw err;
    throw new UpstreamError(
      'DIDIT_ONBOARDING_FAILED',
      'No se pudo iniciar la verificación de identidad. Intenta de nuevo en unos minutos.',
      err.message || 'Failed to create Didit session',
    );
  }
}

async function getEtherfuseStatus(request: any) {
  const userId = request.user.id;
  const user = await db.getOne<UserRow>(
    'SELECT etherfuse_customer_id FROM users WHERE id = $1',
    [userId],
  );
  if (!user?.etherfuse_customer_id) {
    return { status: 'not_started' };
  }

  try {
    const kyc = await getKycStatus(user.etherfuse_customer_id);
    await db.execute('UPDATE users SET kyc_status = $1 WHERE id = $2', [kyc.status, userId]);
    return { status: kyc.status, rejectionReason: kyc.currentRejectionReason };
  } catch (err: any) {
    // Upstream unavailable or timed out: keep its 503/504 and message.
    if (err instanceof CircuitOpenError || err instanceof UpstreamTimeoutError) throw err;
    throw new UpstreamError(
      'ETHERFUSE_KYC_STATUS_FAILED',
      'No se pudo consultar el estado de verificación. Intenta de nuevo en unos minutos.',
      err.message || 'Failed to fetch Etherfuse KYC status',
    );
  }
}

async function getDiditStatus(request: any) {
  const userId = request.user.id;
  const requestedLevel = request.query?.level === '2' ? 2 : 1;
  const effectiveLevel = await getEffectiveKycLevel(userId);
  if (effectiveLevel >= requestedLevel) {
    return { status: 'approved', level: requestedLevel };
  }

  // Didit's decision only ever arrives via webhook (no live status API call
  // here, unlike Etherfuse) — so this reads our own last-known session state
  // rather than round-tripping to Didit on every poll. The requested level is
  // part of the lookup so an approved level-1 session can never unlock the
  // level-2 screen while proof of address is still missing.
  //
  // C0: solo sesiones del entorno actual. Una aprobación de sandbox no puede
  // mostrarse como "aprobada" en live, y una aprobada pero vencida tampoco:
  // el nivel vigente ya dijo arriba que no alcanza. Una sesión de nivel 2 en
  // curso también cuenta para el 1 (con un solo paso, toda sesión es de nivel 2).
  const session = await db.getOne<DiditSessionRow>(
    `SELECT session_id, user_id, requested_level, status, decision_reason
     FROM kyc_didit_sessions
     WHERE user_id = $1 AND requested_level >= $2 AND environment = $3
     ORDER BY created_at DESC LIMIT 1`,
    [userId, requestedLevel, currentDiditEnvironment()],
  );
  if (!session) {
    return { status: 'not_started', level: requestedLevel };
  }
  if (session.status === 'approved') {
    return { status: 'not_started', level: requestedLevel, expired: true };
  }
  return { status: session.status, rejectionReason: session.decision_reason, level: requestedLevel };
}

export async function kycRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/defi/kyc/start',
    { preHandler: [authMiddleware] },
    async (request: any) => {
      const provider = request.query?.provider === 'didit' ? 'didit' : 'etherfuse';
      return provider === 'didit' ? startDiditKyc(request) : startEtherfuseKyc(request);
    },
  );

  app.get(
    '/defi/kyc/status',
    { preHandler: [authMiddleware] },
    async (request: any) => {
      const provider = request.query?.provider === 'didit' ? 'didit' : 'etherfuse';
      return provider === 'didit' ? getDiditStatus(request) : getEtherfuseStatus(request);
    },
  );

  // Didit webhook — scoped to its own encapsulated Fastify context so the
  // raw-body content-type parser below only applies to this one route and
  // never affects JSON parsing anywhere else in the app. Exact raw bytes are
  // required here (unlike Etherfuse's webhook, which re-canonicalizes the
  // parsed body) — see webhook-auth.ts's verifyDiditWebhookSignature comment.
  await app.register(async function diditWebhookScope(scoped: FastifyInstance) {
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (_request, body: string, done) => {
        try {
          const json = body.length ? JSON.parse(body) : {};
          done(null, { raw: body, json });
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );

    scoped.post('/defi/kyc/webhook/didit', async (request: any, reply) => {
      const { raw, json } = request.body as { raw: string; json: any };
      const timestamp = request.headers['x-timestamp'] as string | undefined;
      const secret = process.env.DIDIT_WEBHOOK_SECRET;

      const { valid, error } = verifyDiditWebhookSignatures(
        raw,
        json,
        {
          signatureV2: request.headers['x-signature-v2'] as string | undefined,
          signatureV2Previous: request.headers['x-signature-v2-previous'] as string | undefined,
          signature: request.headers['x-signature'] as string | undefined,
          signaturePrevious: request.headers['x-signature-previous'] as string | undefined,
          timestamp,
        },
        secret,
      );
      if (!valid) {
        return reply.status(401).send({ error: `webhook signature verification failed: ${error}` });
      }

      const sessionId: string | undefined = json?.session_id;
      const status = mapDiditStatus(json?.status);

      // KYC-1: nunca se loguea el cuerpo. Traia documentos y datos personales
      // del proveedor, y aqui iba entero al log ante cualquier payload raro.
      if (!sessionId) {
        request.log.warn({ category: 'kyc.didit' }, 'Didit webhook: missing session_id');
        return reply.status(200).send({ received: true });
      }

      // KYC-1 y C0: la decision se ata a NUESTRA sesion y a NUESTRO entorno.
      // El cuerpo solo dice que sesion, con que resultado y de que entorno
      // viene; a quien, a que nivel y si cuenta lo dice la base. Ver
      // diditDecision.service.ts.
      const outcome = await applyDiditDelivery({
        eventId: typeof json?.event_id === 'string' ? json.event_id : null,
        sessionId,
        payloadEnvironment: diditPayloadEnvironment(json),
        status,
        reason: extractDiditDecisionReason(json?.decision),
        changedAt: diditRecordChangedAt(json),
      });

      // Siempre 200: el aviso quedo registrado con su resultado, y un
      // reintento de Didit no cambiaria nada.
      const logFields = { session_id: sessionId, status, outcome, category: 'kyc.didit' };
      if (outcome === 'environment_mismatch' || outcome === 'refused_downgrade') {
        request.log.warn(logFields, 'Didit webhook not applied');
      } else {
        request.log.info(logFields, 'Didit webhook processed');
      }
      return reply.status(200).send({ received: true });
    });
  });
}
