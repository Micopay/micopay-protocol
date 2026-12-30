import { getAuthToken, getCurrentUser, registerUser, type UserData } from './api';

/**
 * Renueva una sesion vencida (el token dura 24 h) con UNA sola firma, o sea una
 * sola huella. Antes se intentaba el alta primero: esa firma siempre se perdia
 * con ADDRESS_ALREADY_REGISTERED y habia que pedir otra para entrar.
 *
 * El alta queda solo para cuando el servidor de verdad no conoce la cuenta.
 */
export async function recoverSession(username: string): Promise<UserData> {
  let token: string;
  try {
    token = await getAuthToken();
  } catch (e: unknown) {
    // `getAuthToken` pone el estado HTTP en el mensaje: 404 es "no conozco esa cuenta".
    if (e instanceof Error && /\(404\)|USER_NOT_FOUND/.test(e.message)) return registerUser(username);
    throw e;
  }
  const profile = await getCurrentUser(token, { sinRedirigir: true });
  return { id: profile.id, username: profile.username, token };
}
