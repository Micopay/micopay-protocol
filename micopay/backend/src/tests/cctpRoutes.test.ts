import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import Fastify from 'fastify';
import { cctpRoutes } from '../routes/cctp.js';

test('pasa solo las rutas conocidas, con la IP real, y aguanta que el servicio falte', async (t) => {
  const vistas: { url?: string; ip?: string | string[]; cuerpo: string }[] = [];
  const servicio = http.createServer(async (req, res) => {
    let cuerpo = '';
    for await (const c of req) cuerpo += c;
    vistas.push({ url: req.url, ip: req.headers['x-real-ip'], cuerpo });
    res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => servicio.listen(0, '127.0.0.1', r));
  t.after(() => { servicio.closeAllConnections(); servicio.close(); });
  const { port } = servicio.address() as { port: number };
  const app = Fastify({ trustProxy: 1 });
  app.register(cctpRoutes(`http://127.0.0.1:${port}`));

  const r = await app.inject({ method: 'POST', url: '/cctp/envios', payload: { a: 1 }, headers: { 'x-real-ip': 'falsa' }, remoteAddress: '10.0.0.7' });
  assert.equal(r.statusCode, 201);
  assert.deepEqual(vistas, [{ url: '/envios', ip: '10.0.0.7', cuerpo: '{"a":1}' }]);
  for (const mala of ['/cctp/otra', '/cctp/envios/123', '/cctp/%2e%2e/admin']) {
    assert.equal((await app.inject({ url: mala })).statusCode, 404, mala);
  }
  assert.equal(vistas.length, 1);
  servicio.closeAllConnections();
  await new Promise((r2) => servicio.close(r2));
  assert.equal((await app.inject({ url: '/cctp/health' })).statusCode, 503);
  await app.close();
});
