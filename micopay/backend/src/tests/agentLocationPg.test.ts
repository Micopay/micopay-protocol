/**
 * PATCH /merchants/me/location · solo cambia lo que viene en el cuerpo.
 *
 * Antes, cada guardado ponía en NULL la zona pública (`area_label`), que la
 * app nunca mandaba, y en false el consentimiento si no venía. Actualizar la
 * ubicación desde el GPS no debe borrar lo demás.
 *
 * NECESITA POSTGRESQL REAL:
 *
 *   docker run -d --name mp-pg -e POSTGRES_PASSWORD=x -e POSTGRES_DB=micopay \
 *     -p 55432:5432 postgres:16-alpine
 *   DATABASE_URL=postgres://postgres:x@localhost:55432/micopay npm run migrate
 *   DATABASE_URL=postgres://postgres:x@localhost:55432/micopay npm run test:agent-location-pg
 */

import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { strictEqual, deepStrictEqual } from 'assert';
import db, { pool } from '../db/schema.js';
import { config } from '../config.js';
import { merchantRoutes } from '../routes/merchants.js';

const RUN = Math.random().toString(36).slice(2, 8);

async function main() {
  console.log('\nUbicación del agente · PATCH /merchants/me/location (PostgreSQL)\n');
  if (!pool) {
    console.log('  ✗ NO VERIFICADO: esta suite necesita PostgreSQL real (ver encabezado).');
    process.exit(1);
  }

  const app = Fastify({ logger: false });
  app.register(fastifyJwt, { secret: config.jwtSecret });
  app.register(merchantRoutes);
  await app.ready();

  try {
    const user = await db.getOne<{ id: string }>(
      `INSERT INTO users (stellar_address, username, phone_hash, provider_status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [`G${'L'.repeat(49)}${RUN}`, `loc_${RUN}`, `hash_loc_${RUN}`],
    );
    const token = app.jwt.sign({ id: user!.id, stellar_address: 'GLOC' });
    const patch = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/merchants/me/location',
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
      strictEqual(res.statusCode, 200, `PATCH ${JSON.stringify(payload)}: ${res.body}`);
      const l = res.json().location;
      return {
        lat: Number(l.latitude),
        lng: Number(l.longitude),
        area: l.area_label,
        point: l.meeting_point,
        publish: l.publish_storefront,
      };
    };

    deepStrictEqual(
      await patch({ latitude: 19.43, longitude: -99.13 }),
      { lat: 19.43, lng: -99.13, area: null, point: null, publish: false },
      'una fila nueva nace sin zona, sin punto y sin publicar',
    );
    console.log('  ✓ fila nueva: sin publicar por omisión');

    await patch({
      latitude: 19.43,
      longitude: -99.13,
      area_label: 'Centro, CDMX',
      meeting_point: 'Afuera del OXXO de Madero',
      publish_storefront: true,
    });
    deepStrictEqual(
      await patch({ latitude: 19.44, longitude: -99.14 }),
      { lat: 19.44, lng: -99.14, area: 'Centro, CDMX', point: 'Afuera del OXXO de Madero', publish: true },
      'solo coordenadas: lo demás se conserva',
    );
    console.log('  ✓ mover el pin no borra zona, punto ni consentimiento');

    deepStrictEqual(
      await patch({ latitude: 19.44, longitude: -99.14, meeting_point: '  ', publish_storefront: false }),
      { lat: 19.44, lng: -99.14, area: 'Centro, CDMX', point: null, publish: false },
      'texto vacío borra; false retira el consentimiento',
    );
    console.log('  ✓ texto vacío borra el punto; false retira el consentimiento');

    console.log('\nAll agent location tests passed.\n');
  } finally {
    await app.close();
    await pool.end();
  }
}

main().catch(async (err) => {
  console.error('\n✗', err?.message ?? err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
