import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const firmar = vi.fn(async () => 'firma');
vi.mock('../lib/keystore', () => ({ getPublicKey: async () => 'G', signChallenge: firmar, signTransactionXdr: vi.fn() }));
vi.mock('../network/backendNetwork', () => ({ assertResponseNetwork: () => {}, installNetworkCheck: () => {} }));

const json = (cuerpo: object, status = 200) => new Response(JSON.stringify(cuerpo), { status });

describe('renovar la sesion vencida', () => {
  let http: { defaults: { adapter?: unknown } };
  const rutas: string[] = [];
  let token: () => Response;
  beforeEach(async () => {
    firmar.mockClear(); rutas.length = 0; window.location.hash = '#/';
    vi.stubGlobal('fetch', vi.fn(async (u: string) => { rutas.push(new URL(u, 'http://x').pathname); return u.endsWith('/challenge') ? json({ challenge: 'c' }) : token(); }));
    const axios = (await import('axios')).default;
    http = axios as unknown as typeof http;
    vi.resetModules();
  });
  afterEach(() => { vi.unstubAllGlobals(); http.defaults.adapter = undefined; });

  /** Responde a axios sin red. */
  async function preparar(responder: (url: string) => { status: number; data: object }) {
    const axios = (await import('axios')).default;
    axios.defaults.adapter = async (config) => {
      rutas.push(config.url!);
      const r = { ...responder(config.url!), statusText: '', headers: {}, config };
      if (r.status >= 400) throw Object.assign(new Error('http'), { isAxiosError: true, response: r, config });
      return r;
    };
    return import('../services/session');
  }

  it('pide una sola firma', async () => {
    token = () => json({ token: 'nuevo' });
    const { recoverSession } = await preparar(() => ({ status: 200, data: { user: { id: 'u1', username: 'ana' } } }));
    expect(await recoverSession('ana')).toEqual({ id: 'u1', username: 'ana', token: 'nuevo' });
    expect(firmar).toHaveBeenCalledTimes(1);
    expect(rutas).not.toContain('/users/register');
  });

  it('solo da de alta si el servidor no conoce la cuenta', async () => {
    token = () => json({ code: 'USER_NOT_FOUND', message: 'x' }, 404);
    const { recoverSession } = await preparar(() => ({ status: 200, data: { user: { id: 'u2', username: 'ana' }, token: 't2' } }));
    expect((await recoverSession('ana')).id).toBe('u2');
    expect(rutas).toContain('/users/register');
  });

  it('si la persona cancela la huella, no se la pide otra vez', async () => {
    token = () => json({ token: 'x' });
    firmar.mockRejectedValueOnce(new Error('No se autorizó la operación.'));
    const { recoverSession } = await preparar(() => ({ status: 200, data: {} }));
    await expect(recoverSession('ana')).rejects.toThrow('No se autorizó');
    expect(firmar).toHaveBeenCalledTimes(1);
  });

  it('un 401 al arrancar no manda a la pantalla de entrar', async () => {
    await preparar(() => ({ status: 401, data: {} }));
    const { getCurrentUser } = await import('../services/api');
    await expect(getCurrentUser('viejo', { sinRedirigir: true })).rejects.toBeTruthy();
    expect(window.location.hash).toBe('#/');
  });
});
