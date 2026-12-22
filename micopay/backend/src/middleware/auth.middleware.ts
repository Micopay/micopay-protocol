import type { FastifyRequest, FastifyReply } from "fastify";
import db from "../db/schema.js";
import { toSupportCode } from "./requestId.middleware.js";
import { isRevoked } from "../services/tokenRevocation.service.js";

/**
 * JWT authentication middleware.
 * Decorates request with `user` containing { id, stellar_address }.
 */
export async function authMiddleware(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const requestId: string = (request as any).requestId ?? "unknown";
  const supportCode = toSupportCode(requestId);

  try {
    await request.jwtVerify();

    const { id, jti } = request.user as { id: string; stellar_address: string; jti?: string };

    // Reject tokens that have been explicitly revoked (e.g. via logout)
    if (jti && await isRevoked(jti)) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Token has been revoked",
        request_id: requestId,
        support_code: supportCode,
      });
    }

    const activeUser = await db.getOne<{ id: string; is_admin?: boolean; is_banned?: boolean; is_suspended?: boolean | null }>(
      "SELECT id, is_admin, is_banned, is_suspended FROM users WHERE id = $1 AND deleted_at IS NULL",
      [id],
    );

    if (!activeUser) {
      return reply.status(401).send({
        error: "Unauthorized",
        message: "Account not found or deleted",
        request_id: requestId,
        support_code: supportCode,
      });
    }

    if (activeUser.is_suspended) {
      return reply.status(403).send({
        code: "ACCOUNT_SUSPENDED",
        message:
          "Tu cuenta está suspendida. Contacta a soporte si crees que es un error.",
        request_id: requestId,
        support_code: supportCode,
      });
    }

    if (activeUser.is_banned) {
      return reply.status(403).send({
        error: "Forbidden",
        message: "Account is banned",
        request_id: requestId,
        support_code: supportCode,
      });
    }
  } catch (err) {
    return reply
      .status(401)
      .send({
        error: "Unauthorized",
        message: "Invalid or missing JWT token",
        request_id: requestId,
        support_code: supportCode,
      });
  }
}

/**
 * Acceso a las rutas /admin/*.
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - Es la única puerta de /admin/*: la sesión (JWT) de una cuenta con
 *   `is_admin`, revisada contra la base en cada petición. No hay llaves
 *   compartidas ni otra credencial: toda acción queda a nombre de una cuenta.
 * - Aplica la misma política que authMiddleware y además es más estricta:
 *   token revocado → 401; cuenta borrada, suspendida o bloqueada → 403 aunque
 *   siga teniendo `is_admin` y un token vigente; sin `is_admin` → 403.
 * - `is_admin` se lee de la base, nunca del token: quitárselo a alguien surte
 *   efecto en su siguiente petición.
 * - No es: la consola nueva (/api/admin, Cloudflare Access + staff_members).
 */
export async function adminMiddleware(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const requestId: string = (request as any).requestId ?? "unknown";
  const supportCode = toSupportCode(requestId);
  const deny = (status: 401 | 403, code: string, message: string) =>
    reply.status(status).send({ code, message, request_id: requestId, support_code: supportCode });

  try {
    await request.jwtVerify();
  } catch {
    return deny(401, "ADMIN_UNAUTHORIZED", "No autorizado para esta acción.");
  }

  const { id, jti } = request.user as { id: string; jti?: string };
  if (jti && (await isRevoked(jti))) {
    return deny(401, "ADMIN_UNAUTHORIZED", "Tu sesión terminó. Inicia sesión de nuevo.");
  }

  // Sin filtrar por deleted_at: una cuenta borrada tiene que ver su 403.
  const user = await db.getOne<{
    is_admin?: boolean;
    is_banned?: boolean;
    is_suspended?: boolean | null;
    deleted_at?: string | null;
  }>(
    "SELECT is_admin, is_banned, is_suspended, deleted_at FROM users WHERE id = $1",
    [id],
  );

  if (!user) {
    return deny(401, "ADMIN_UNAUTHORIZED", "No autorizado para esta acción.");
  }
  if (user.deleted_at) {
    return deny(403, "ADMIN_ACCOUNT_DELETED", "Esta cuenta fue borrada.");
  }
  if (user.is_suspended) {
    return deny(403, "ACCOUNT_SUSPENDED", "Tu cuenta está suspendida. Contacta a soporte si crees que es un error.");
  }
  if (user.is_banned) {
    return deny(403, "ADMIN_ACCOUNT_BANNED", "Esta cuenta está bloqueada.");
  }
  if (!user.is_admin) {
    return deny(403, "ADMIN_REQUIRED", "No autorizado para esta acción.");
  }
}

/**
 * Extend Fastify's type system to include the JWT user payload.
 */
declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { id: string; stellar_address: string; is_admin?: boolean; jti?: string };
    user: { id: string; stellar_address: string; is_admin?: boolean; jti?: string; exp?: number };
  }
}
