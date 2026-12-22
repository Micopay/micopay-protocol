/**
 * A4 · /api/admin: la API de la consola de administración (Micopay/micopay-admin#5).
 *
 * POR QUÉ
 * La consola es para el equipo, no para usuarios de la app: quien entra es un
 * operador de `staff_members` (A3), identificado por Cloudflare Access. Esta
 * API no reconoce las sesiones de la app ni ninguna otra credencial, así que
 * un token de la app, aunque sea válido, no abre nada aquí.
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - En CADA petición: JWT de Access verificado (lib/cfAccess.ts) y operador
 *   buscado en `staff_members` por (issuer, subject). Dado de baja → 403 en la
 *   siguiente petición, sin esperar a que venza su token. Si la consulta falla
 *   → se niega (503), nunca se deja pasar.
 * - Primer acceso de un operador dado de alta solo con su correo: si nadie
 *   tiene ese (issuer, subject), se vincula al operador activo y pendiente
 *   con el correo del token (`linkPendingStaff`). Un correo que ya tiene otro
 *   `subject` se rechaza: no se reasigna.
 * - `Authorization` (el token de la app) se ignora por completo.
 * - `Cache-Control: no-store` en todas las respuestas, errores incluidos.
 * - Toda escritura exige el `Origin` exacto de la consola (CONSOLE_ORIGIN): una
 *   página ajena no puede usar la sesión de Access del operador. El Worker de
 *   admin.micopay.com.mx reenvía esa cabecera.
 * - Errores con la forma del contrato: `{ "message": "..." }`.
 * - El operador queda en `request.staff` para las rutas de A5 en adelante.
 * - No es: la configuración de Access en Cloudflare (la hace Eric).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { consoleDb, consoleWrite } from '../db/consoleDb.js';
import {
  AccessTokenError,
  createAccessVerifier,
  type AccessVerifier,
} from '../lib/cfAccess.js';
import { adminTradesRoutes, adminAgentsRoutes } from './adminConsoleData.js';
import { adminUsersRoutes } from './adminConsoleUsers.js';
import { adminCasesRoutes } from './adminConsoleCases.js';
import { linkPendingStaff, type StaffMember } from '../services/staff.service.js';
import { processNetwork } from './consoleNetwork.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Operador de la consola. Solo existe dentro de /api/admin. */
    staff?: StaffMember;
  }
}

export const ACCESS_HEADER = 'cf-access-jwt-assertion';

const STAFF_COLUMNS = 'id, issuer, subject, name, email, status, created_at, updated_at, disabled_at';

/** MVP: permisos fijos de consulta y notas (tipo `Me` del contrato). */
const MVP_PERMISSIONS = ['read', 'notes'] as const;

class ConsoleDenied extends Error {
  constructor(public readonly status: 401 | 403 | 503, public readonly userMessage: string) {
    super(userMessage);
  }
}

export interface AdminConsoleOptions {
  /** Para pruebas: verificador con llaves de prueba. */
  verifier?: AccessVerifier;
}

export async function adminConsoleRoutes(app: FastifyInstance, opts: AdminConsoleOptions) {
  const verify =
    opts.verifier ??
    createAccessVerifier({ teamDomain: config.cfAccessTeamDomain, audience: config.cfAccessAud });

  async function authenticate(request: FastifyRequest) {
    const raw = request.headers[ACCESS_HEADER];
    const token = Array.isArray(raw) ? undefined : raw;

    let identity;
    try {
      identity = await verify(token);
    } catch (err) {
      if (err instanceof AccessTokenError) {
        request.log.info({ reason: err.reason }, 'admin-console: token de Access rechazado');
        throw new ConsoleDenied(401, 'Inicia sesión de nuevo.');
      }
      request.log.error({ err }, 'admin-console: no se pudo verificar Access');
      throw new ConsoleDenied(503, 'No se pudo verificar tu acceso. Intenta en un momento.');
    }

    let staff: StaffMember | null;
    let linked = false;
    let emailTaken = false;
    const bySubject = () =>
      consoleDb.getOne<StaffMember>(
        `SELECT ${STAFF_COLUMNS} FROM staff_members WHERE issuer = $1 AND subject = $2`,
        [identity.issuer, identity.subject],
      );
    try {
      staff = await bySubject();
      if (!staff && identity.email) {
        const email = identity.email;
        staff = await consoleWrite((tx) =>
          linkPendingStaff(tx, { issuer: identity.issuer, subject: identity.subject, email }),
        );
        linked = !!staff;
        // Dos peticiones del primer acceso a la vez: la otra ya lo vinculó.
        if (!staff) staff = await bySubject();
        if (!staff) {
          // Solo para el log: ¿el correo ya es de un operador con otra identidad?
          const other = await consoleDb.getOne<{ subject: string | null }>(
            `SELECT subject FROM staff_members WHERE lower(email) = lower($1)`,
            [email],
          );
          emailTaken = !!other?.subject;
        }
      }
    } catch (err) {
      // Sin base no se sabe si sigue activo: se niega.
      request.log.error({ err }, 'admin-console: falló la consulta de staff_members');
      throw new ConsoleDenied(503, 'No se pudo verificar tu acceso. Intenta en un momento.');
    }
    if (!staff || staff.status !== 'active') {
      request.log.warn(
        {
          subject: identity.subject,
          email: identity.email,
          found: !!staff,
          status: staff?.status,
          ...(emailTaken && { emailLinkedToOtherSubject: true }),
        },
        'admin-console: identidad válida sin operador activo',
      );
      throw new ConsoleDenied(403, 'No tienes acceso a la consola.');
    }
    if (linked) {
      request.log.info(
        { staffId: staff.id, subject: identity.subject, email: identity.email },
        'admin-console: operador vinculado en su primer acceso',
      );
    }
    request.staff = staff;
  }

  app.addHook('onRequest', async (request) => {
    await authenticate(request);
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.origin !== config.consoleOrigin) {
      request.log.warn({ origin: request.headers.origin }, 'admin-console: escritura desde otro origen');
      throw new ConsoleDenied(403, 'Esta acción solo se puede hacer desde la consola.');
    }
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.setErrorHandler((error, request, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    if (error instanceof ConsoleDenied) {
      return reply.status(error.status).send({ message: error.userMessage });
    }
    const status = (error as any).httpStatus ?? (error as any).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply
        .status(status)
        .send({ message: (error as any).userMessage ?? 'Revisa los datos de la petición.' });
    }
    request.log.error({ err: error }, 'admin-console: error inesperado');
    return reply.status(500).send({ message: 'Ocurrió un error inesperado.' });
  });

  // Una ruta que no existe también pasa por la autenticación: sin identidad,
  // ni siquiera se confirma qué rutas hay.
  // (El hook onRequest de arriba también corre para este handler.)
  app.setNotFoundHandler(async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return reply.status(404).send({ message: 'No existe.' });
  });

  app.get('/me', async (request) => {
    const staff = request.staff!;
    return {
      id: staff.id,
      name: staff.name,
      email: staff.email,
      permissions: [...MVP_PERMISSIONS],
      // T7: la red de esta consola. La pantalla la muestra y no ofrece otra.
      network: processNetwork(),
    };
  });

  // Cada línea registra su plugin aquí: heredan la autenticación, `no-store`
  // y el manejador de errores de este contexto.
  await app.register(adminTradesRoutes);
  await app.register(adminAgentsRoutes);
  await app.register(adminUsersRoutes);
  await app.register(adminCasesRoutes);
}
