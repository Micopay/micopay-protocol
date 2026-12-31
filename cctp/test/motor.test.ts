import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Hash, Hex } from 'viem';
import { crearMotor, type Cadenas, type Config, type Envio, type Recibo } from '../src/motor.js';
import type { Atestado } from '../src/relayer.js';

const G = 'GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T';
const OTRA = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const id = (n: number) => `0x${n.toString(16).padStart(32, '0')}` as Hex;
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hash;
const MIN = 60_000;
const BUENO: Recibo = { exito: true, quema: { amount: 1_000_157n, maxFee: 157n } };
const REVERTIDO: Recibo = { exito: false, quema: null };
type Fila = { codigo: number; datos: Record<string, any> };

async function armar(o: { cfg?: Partial<Config>; cadenas?: Partial<Cadenas>; envios?: Envio[] } = {}) {
  let t = 1_800_000_000_000;
  let n = 1000;
  const recibos = new Map<Hash, Recibo | Error>();
  const datos = { envios: new Map<string, object>((o.envios ?? []).map((e) => [e.id, e])), cobros: new Map<string, object>() } as Record<string, Map<string, object>>;
  const entregas: string[] = [];
  const cadenas: Cadenas = {
    async recibo(_r, h) { const x = recibos.get(h); if (x instanceof Error) throw x; return x ?? null; },
    async atestacion() { return { mensaje: '0x', atestacion: '0x', datos: { neto7: 10_000_000n } } as unknown as Atestado; },
    vencido: async () => false, renovar: async () => {}, puedeRecibir: async () => true,
    async entregar() { entregas.push('x'); return { hash: 'stellar' }; },
    revisarRed: async () => {}, saldoXlm: async () => 5, ...o.cadenas,
  };
  const m = await crearMotor({
    cargar: async <T,>(tipo: string) => new Map(structuredClone([...datos[tipo]!])) as Map<string, T>,
    guardar: async (tipo: string, d: { id: string }) => { datos[tipo]!.set(d.id, structuredClone(d)); },
  } as never, cadenas, {
    red: 'TESTNET', redes: ['base', 'polygon'], relayer: 'G', destinos: null, tope6: 100_000_000n, ahora: () => t, nuevoId: () => id(++n), ...o.cfg,
  });
  const alta = async (i: number, h: number, extra: object = {}, ip = '1.1.1.1') => (await m.registrarEnvio({ id: id(i), tx: tx(h), red: 'base', destino: G, ...extra }, ip)) as Fila;
  return { m, recibos, entregas, datos, alta, pasar: (ms: number) => { t += ms; }, estado: (i: number) => (m.verEnvio(id(i)) as Fila).datos };
}

test('un RPC caido o un recibo que tarda dias no pierden el pago', async () => {
  const s = await armar();
  s.recibos.set(tx(1), new Error('RPC 503'));
  await s.alta(1, 1);
  for (let i = 0; i < 20; i++) { await s.m.vuelta(); s.pasar(5 * MIN); }
  assert.equal(s.estado(1).estado, 'esperando');
  s.recibos.delete(tx(1));
  for (let i = 0; i < 40; i++) { await s.m.vuelta(); s.pasar(60 * MIN); }
  assert.deepEqual([s.estado(1).estado, s.estado(1).detalle], ['esperando', 'sin-recibo']);
  s.recibos.set(tx(1), BUENO);
  s.pasar(6 * 60 * MIN); await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'llego');
  assert.equal(s.entregas.length, 1);
});

test('al arrancar revive los que una version anterior dio por perdidos, no los revertidos', async () => {
  const viejo = (i: number, detalle: string): Envio => ({ id: id(i), red: 'base', destino: G, tx: tx(i), estado: 'fallo', detalle, creado: 0 });
  const s = await armar({ envios: [viejo(1, 'sin-recibo'), viejo(2, 'revertida')] });
  s.recibos.set(tx(1), BUENO).set(tx(2), BUENO);
  await s.m.vuelta();
  assert.deepEqual([s.estado(1).estado, s.estado(2).estado], ['llego', 'fallo']);
});

test('un hash falso no reemplaza ni cierra el envio de otro', async () => {
  const s = await armar();
  await s.alta(1, 1);
  s.recibos.set(tx(66), REVERTIDO);
  await s.alta(1, 66);
  await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'esperando');
  s.recibos.set(tx(1), BUENO);
  await s.m.vuelta();
  assert.deepEqual([s.estado(1).estado, s.estado(1).tx], ['llego', tx(1)]);
});

test('un envio revertido se reabre con el hash del reintento, y no con el mismo', async () => {
  const s = await armar();
  s.recibos.set(tx(1), REVERTIDO);
  await s.alta(1, 1); await s.m.vuelta();
  assert.deepEqual([s.estado(1).estado, s.estado(1).detalle], ['fallo', 'revertida']);
  assert.equal((await s.alta(1, 1)).datos.estado, 'fallo');
  s.recibos.set(tx(2), BUENO);
  await s.alta(1, 2); await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'llego');
});

test('quien aparta el id con otros datos no le gana a la quema comprobada', async () => {
  const s = await armar();
  await s.alta(1, 66, { red: 'polygon', destino: OTRA });
  assert.equal((await s.alta(1, 1)).codigo, 409);
  s.recibos.set(tx(1), BUENO);
  assert.equal((await s.alta(1, 1)).codigo, 201);
  await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'llego');
  assert.equal((await s.alta(1, 66, { red: 'polygon', destino: OTRA })).codigo, 409);
});

test('el cupo lo gastan los falsos, no los reales', async () => {
  const s = await armar();
  for (let i = 1; i <= 200; i++) assert.equal((await s.alta(i, i, {}, `ip${i % 20}`)).codigo, 201);
  assert.equal((await s.alta(300, 300, {}, 'nueva')).codigo, 429);
  s.recibos.set(tx(300), BUENO);
  assert.equal((await s.alta(300, 300, {}, 'nueva')).codigo, 201);
});

test('un enlace no publica ids y solo cuenta pagos comprobados que lo cubran', async () => {
  const s = await armar();
  const c = (await s.m.crearCobro({ destino: G, neto6: '1000000', usuario: 'ana' })) as Fila;
  assert.equal(c.codigo, 201);
  const cobro = c.datos.id;
  const ver = () => (s.m.verCobro(cobro) as Fila).datos;
  await s.alta(1, 1, { cobro });
  assert.deepEqual([ver().pagado, ver().pagos.length], [false, 0]);
  s.recibos.set(tx(1), { exito: true, quema: { amount: 500_000n, maxFee: 0n } });
  await s.m.vuelta();
  assert.deepEqual([ver().pagado, ver().pagos.length], [false, 1]);
  s.recibos.set(tx(2), BUENO);
  await s.alta(2, 2, { cobro }); await s.m.vuelta();
  assert.equal(ver().pagado, true);
  assert.ok(!JSON.stringify(ver().pagos).includes(id(1)));
  // Avisa una vez por pago, y no de envios sin enlace.
  await s.alta(3, 3); s.recibos.set(tx(3), BUENO); await s.m.vuelta();
  assert.deepEqual((s.m.avisos().datos as { id: string }[]).map((a) => a.id), [id(1), id(2)]);
  assert.equal((await s.m.confirmarAviso(id(1))).codigo, 200);
  assert.equal((await s.m.confirmarAviso(id(1))).codigo, 404);
});

test('destinos, tope y minimo se revisan antes; lo quemado de un destino permitido no se topa', async () => {
  const s = await armar({ cfg: { destinos: new Set([G]) } });
  const crear = async (destino: string, neto6: string) => (await s.m.crearCobro({ destino, neto6, usuario: 'ana' })).codigo;
  assert.deepEqual([await crear(OTRA, '1000000'), await crear(G, '100000001'), await crear(G, '499999'), await crear(G, '100000000')], [403, 400, 400, 201]);
  assert.equal((await s.alta(1, 1, { destino: OTRA })).codigo, 403);
  s.recibos.set(tx(2), { exito: true, quema: { amount: 5_000_000_000n, maxFee: 0n } });
  await s.alta(2, 2); await s.m.vuelta();
  assert.equal(s.estado(2).estado, 'llego');
  assert.equal((s.m.condiciones(OTRA) as Fila).datos.permitido, false);
});

test('sin XLM o con una red caida, lo dice antes de firmar', async () => {
  let saldo = 5;
  const s = await armar({ cadenas: { saldoXlm: async () => saldo, revisarRed: async (c) => { if (c === 'polygon') throw new Error('caido'); } } });
  const c = () => (s.m.condiciones(G) as Fila).datos;
  assert.deepEqual([c().operativo, c().redes], [false, []]);
  await s.m.vigilar();
  assert.deepEqual([c().operativo, c().redes], [true, ['base']]);
  saldo = 0.1; await s.m.vigilar();
  assert.equal(c().operativo, false);
});

test('si Stellar falla se reintenta con mas tarifa y sin detener a los demas; 100 entregas al dia', async () => {
  const intentos: number[] = [];
  const s = await armar({ cadenas: { async entregar(_a, i) { intentos.push(i); if (intentos.length < 3) throw new Error('sin lugar'); return { hash: 'h' }; } } });
  s.recibos.set(tx(1), BUENO); await s.alta(1, 1);
  for (let i = 0; i < 6; i++) { await s.m.vuelta(); s.pasar(MIN); }
  assert.deepEqual(intentos, [0, 1, 2]);
  assert.equal(s.estado(1).estado, 'llego');
  for (let i = 2; i <= 101; i++) { s.recibos.set(tx(i), BUENO); await s.alta(i, i, {}, `ip${i}`); }
  await s.m.vuelta();
  assert.deepEqual([s.estado(100).estado, s.estado(101).estado, s.estado(101).detalle], ['llego', 'espera', 'cupo']);
  s.pasar(25 * 60 * MIN); await s.m.vuelta();
  assert.equal(s.estado(101).estado, 'llego');
});

test('una cuenta sin USDC activado espera, y se completa al activarlo', async () => {
  let puede = false;
  const s = await armar({ cadenas: { puedeRecibir: async () => puede } });
  s.recibos.set(tx(1), BUENO); await s.alta(1, 1); await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'accion');
  puede = true; s.pasar(MIN); await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'llego');
});
