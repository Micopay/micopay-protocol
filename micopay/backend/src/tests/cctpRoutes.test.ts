import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import Fastify from 'fastify';
import { cctpRoutes } from '../routes/cctp.js';
import { montoDe7, revisarAvisosCctp } from '../services/cctpAvisos.service.js';

interface Vista { metodo?: string; url?: string; ip?: string | string[]; red?: string | string[]; cuerpo: string }
async function servicio(t: { after: (f: () => void) => void }, responder: (v: Vista) => { codigo: number; datos: unknown }) {
  const vistas: Vista[] = [];
  const s = http.createServer(async (req, res) => {
    let cuerpo = '';
    for await (const c of req) cuerpo += c;
    const v = { metodo: req.method, url: req.url, ip: req.headers['x-real-ip'], red: req.headers['x-cctp-red'], cuerpo };
    vistas.push(v);
    const { codigo, datos } = responder(v);
    res.writeHead(codigo, { 'content-type': 'application/json' }).end(JSON.stringify(datos));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const cerrar = () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });
  t.after(() => void cerrar());
  return { vistas, cerrar, url: `http://127.0.0.1:${(s.address() as { port: number }).port}` };
}
const G = 'GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T';
const ID = `0x${'1'.repeat(32)}`;

test('pasa solo las rutas conocidas, con la IP real y su red, y aguanta que el servicio falte', async (t) => {
  const s = await servicio(t, () => ({ codigo: 201, datos: { ok: true } }));
  const app = Fastify({ trustProxy: 1 });
  app.register(cctpRoutes(s.url, { red: 'TESTNET' }));

  const r = await app.inject({ method: 'POST', url: '/cctp/envios', payload: { a: 1 }, headers: { 'x-real-ip': 'falsa', 'x-cctp-red': 'PUBLIC' }, remoteAddress: '10.0.0.7' });
  assert.equal(r.statusCode, 201);
  assert.deepEqual(s.vistas, [{ metodo: 'POST', url: '/envios', ip: '10.0.0.7', red: 'TESTNET', cuerpo: '{"a":1}' }]);
  for (const mala of ['/cctp/otra', '/cctp/envios/123', '/cctp/%2e%2e/admin', '/cctp/avisos', `/cctp/avisos/${ID}`, '/cctp/cobros', '/cctp/condiciones/x']) {
    assert.equal((await app.inject({ url: mala })).statusCode, 404, mala);
  }
  for (const mala of [`/cctp/avisos/${ID}`, `/cctp/cobros/${ID}`, '/cctp/health']) assert.equal((await app.inject({ method: 'POST', url: mala, payload: {} })).statusCode, 404, mala);
  assert.equal((await app.inject({ url: `/cctp/anuncios/${ID}` })).statusCode, 404);
  assert.equal(s.vistas.length, 1);
  assert.equal((await app.inject({ method: 'POST', url: `/cctp/anuncios/${ID}`, payload: {} })).statusCode, 201);
  assert.equal((await app.inject({ url: `/cctp/condiciones/${G}` })).statusCode, 201);
  await s.cerrar();
  assert.equal((await app.inject({ url: '/cctp/health' })).statusCode, 503);
  await app.close();
});

test('crear un enlace exige sesion, y la cuenta y el nombre no los pone quien pide', async (t) => {
  const s = await servicio(t, () => ({ codigo: 201, datos: {} }));
  const app = Fastify();
  app.register(cctpRoutes(s.url, {
    red: 'TESTNET',
    auth: async (req, reply) => { if (!req.headers.authorization) return reply.status(401).send({}); (req as { user: unknown }).user = { id: 'u1' }; },
    usuario: async (id) => (id === 'u1' ? { username: 'ana', stellar_address: G } : null),
  }));
  const payload = { neto6: '1000000', usuario: 'eric', destino: 'GOTRA', id: ID };
  assert.equal((await app.inject({ method: 'POST', url: '/cctp/cobros', payload })).statusCode, 401);
  assert.equal(s.vistas.length, 0);
  assert.equal((await app.inject({ method: 'POST', url: '/cctp/cobros', payload, headers: { authorization: 'x' } })).statusCode, 201);
  assert.deepEqual(JSON.parse(s.vistas[0]!.cuerpo), { neto6: '1000000', destino: G, usuario: 'ana' });
  await app.close();
});

test('si el servicio es de otra red responde 503', async (t) => {
  const s = await servicio(t, () => ({ codigo: 421, datos: { error: 'otra-red' } }));
  const app = Fastify();
  app.register(cctpRoutes(s.url, { red: 'PUBLIC' }));
  assert.equal((await app.inject({ url: '/cctp/health' })).statusCode, 503);
  await app.close();
});

test('avisa una vez por pago: confirma antes, y si no puede confirmar no avisa', async (t) => {
  const otro = `0x${'2'.repeat(32)}`;
  const s = await servicio(t, (v) => (v.metodo === 'GET'
    ? { codigo: 200, datos: [{ id: ID, destino: G, neto7: '25000000', tx: 'abc' }, { id: otro, destino: G, neto7: '10000000', tx: 'def' }] }
    : { codigo: v.url!.endsWith(otro) ? 404 : 200, datos: {} }));
  const avisos: unknown[] = [];
  assert.equal(await revisarAvisosCctp(s.url, 'TESTNET', async (u, p) => { avisos.push([u, p.amount, p.txHash]); return true; }, async () => 'u1'), 1);
  assert.deepEqual(avisos, [['u1', '2.50', 'abc']]);
  assert.equal(montoDe7('10001569'), '1.00');
});
