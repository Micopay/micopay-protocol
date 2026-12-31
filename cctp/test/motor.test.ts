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
/** El id de un pago lleva la marca de su enlace. */
const pago = (cobro: string, n: number) => `${cobro.slice(0, 18)}${n.toString(16).padStart(16, '0')}` as Hex;
const BUENO: Recibo = { exito: true, quema: { amount: 1_000_157n, maxFee: 157n } };
const REVERTIDO: Recibo = { exito: false, quema: null };
type Fila = { codigo: number; datos: Record<string, any> };

async function armar(o: { cfg?: Partial<Config>; cadenas?: Partial<Cadenas>; envios?: Envio[] } = {}) {
  let t = 1_800_000_000_000;
  let n = 1000;
  const recibos = new Map<Hash, Recibo | Error>();
  const datos = { envios: new Map<string, object>((o.envios ?? []).map((e) => [e.id, e])), cobros: new Map<string, object>() } as Record<string, Map<string, object>>;
  const entregas: string[] = [];
  let falla: string | null = null;
  const cadenas: Cadenas = {
    async recibo(_r, h) { const x = recibos.get(h); if (x instanceof Error) throw x; return x ?? null; },
    async atestacion() { return { mensaje: '0x', atestacion: '0x', datos: { neto7: 10_000_000n } } as unknown as Atestado; },
    vencido: async () => false, renovar: async () => {}, puedeRecibir: async () => true,
    async entregar() { entregas.push('x'); return { hash: 'stellar' }; },
    buscar: async () => null, revisarRed: async () => {}, saldoXlm: async () => 5, ...o.cadenas,
  };
  const m = await crearMotor({
    cargar: async <T,>(tipo: string) => new Map(structuredClone([...datos[tipo]!])) as Map<string, T>,
    guardar: async (tipo: string, d: { id: string; estado?: string }) => { if (falla && d.estado === falla) { falla = null; throw new Error('base caida'); } datos[tipo]!.set(d.id, structuredClone(d)); },
  } as never, cadenas, {
    red: 'TESTNET', redes: ['base', 'polygon'], relayer: 'G', destinos: null, tope6: 100_000_000n, ahora: () => t, nuevoId: () => `0x${(++n).toString(16).padStart(16, '0')}${'c'.repeat(16)}` as Hex, ...o.cfg,
  });
  const alta = async (i: number, h: number, extra: object = {}, ip = '1.1.1.1') => (await m.registrarEnvio({ id: id(i), tx: tx(h), red: 'base', destino: G, ...extra }, ip)) as Fila;
  return { m, fallarAl: (e: string) => { falla = e; }, recibos, entregas, datos, alta, pasar: (ms: number) => { t += ms; }, estado: (i: number) => (m.verEnvio(id(i)) as Fila).datos };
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

test('el id es publico: apartarlo o quemar con el no detiene el pago de otro', async () => {
  const s = await armar();
  await s.alta(1, 66, { red: 'polygon', destino: OTRA });
  assert.equal((await s.alta(1, 1)).codigo, 409);
  s.recibos.set(tx(1), BUENO);
  assert.equal((await s.alta(1, 1)).datos.estado, 'quemado');
  await s.m.vuelta();
  assert.deepEqual([(await s.alta(1, 1)).datos.estado, s.entregas.length], ['llego', 1]);
});

test('dos quemas reales con el mismo id se entregan las dos, y cada una responde por su hash', async () => {
  for (const juntas of [true, false]) {
    const s = await armar();
    s.recibos.set(tx(66), BUENO).set(tx(1), BUENO);
    await s.alta(1, 66);
    if (!juntas) await s.m.vuelta();
    const alta = (await s.alta(1, 1)).datos;
    if (!juntas) assert.deepEqual([alta.tx, alta.estado], [tx(1), 'quemado']);
    await s.m.vuelta(); await s.m.vuelta();
    assert.equal(s.entregas.length, 2);
    assert.deepEqual([(await s.alta(1, 1)).datos.tx, (await s.alta(1, 1)).datos.estado], [tx(1), 'llego']);
  }
});

test('con la lista llena de falsos, el hash bueno entra de todos modos', async () => {
  const s = await armar();
  for (let i = 0; i <= 10; i++) { s.recibos.set(tx(50 + i), { exito: true, quema: null }); await s.alta(1, 50 + i); }
  assert.equal((await s.alta(1, 1)).codigo, 429);
  s.recibos.set(tx(1), BUENO);
  const revision = s.m.vuelta();
  await s.alta(1, 1); await revision; await s.m.vuelta();
  assert.equal((await s.alta(1, 1)).datos.estado, 'llego');
});

test('rechazar no cuesta consultas sin limite, y una red colgada no frena a otra', async () => {
  let consultas = 0;
  const s = await armar({ cadenas: { async recibo(red, h) { consultas++; if (red === 'polygon') { s.pasar(41_000); throw new Error('colgado'); } return h === tx(1) ? BUENO : null; } } });
  for (let i = 100; i < 400; i++) await s.alta(i, i);
  assert.ok(consultas <= 10, String(consultas));
  const p = await armar({ cadenas: { async recibo(red, h) { if (red === 'polygon') { p.pasar(41_000); throw new Error('colgado'); } return h === tx(1) ? BUENO : null; } } });
  for (let i = 2; i < 20; i++) await p.alta(i, i, { red: 'polygon' }, `ip${i}`);
  await p.alta(1, 1); await p.m.vuelta();
  assert.equal(p.estado(1).estado, 'llego');
});

test('si la base falla al guardar la llegada, no se repite la entrega ni el aviso', async () => {
  const s = await armar();
  const c = (await s.m.crearCobro({ destino: G, neto6: '1000000', usuario: 'ana' })) as Fila;
  const i = pago(c.datos.id, 1);
  s.recibos.set(tx(1), BUENO);
  await s.m.registrarEnvio({ id: i, tx: tx(1), red: 'base', destino: G }, 'x');
  s.fallarAl('llego'); await s.m.vuelta();
  assert.equal(s.entregas.length, 1);
  assert.equal((await s.m.confirmarAviso(i)).codigo, 200);
  await s.m.vuelta();
  assert.equal(s.entregas.length, 1);
  assert.deepEqual([(s.datos.envios!.get(i) as Envio).stellarTx, (s.datos.envios!.get(i) as Envio).aviso], ['stellar', 'enviado']);
});

test('si el RPC da error por un hash, los demas se miran igual', async () => {
  const s = await armar({ cadenas: { async recibo(_red, h) { if (h === tx(1)) throw new Error('403'); return h === tx(2) ? BUENO : null; } } });
  await s.alta(1, 1); await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'esperando');
  await s.alta(1, 2); s.pasar(60_000); await s.m.vuelta();
  assert.equal(s.entregas.length, 1);
});

test('un reintento de un dia despues se revisa enseguida', async () => {
  const s = await armar();
  await s.alta(1, 1);
  for (let i = 0; i < 24; i++) { await s.m.vuelta(); s.pasar(60 * MIN); }
  await s.alta(1, 2); await s.m.vuelta();
  s.recibos.set(tx(2), BUENO); s.pasar(5000); await s.m.vuelta();
  assert.equal(s.estado(1).estado, 'llego');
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
  const [p1, p2] = [pago(cobro, 1), pago(cobro, 2)];
  await s.alta(1, 1, { id: p1 });
  assert.deepEqual([ver().pagado, ver().pagos.length], [false, 0]);
  s.recibos.set(tx(1), { exito: true, quema: { amount: 500_000n, maxFee: 0n } });
  await s.m.vuelta();
  assert.deepEqual([ver().pagado, ver().pagos.length], [false, 1]);
  s.recibos.set(tx(2), BUENO);
  // Otro no puede anotarse un pago ajeno diciendo que es de su enlace.
  await s.alta(9, 9, { cobro }); s.recibos.set(tx(9), BUENO); await s.m.vuelta();
  assert.equal(ver().pagado, false);
  await s.alta(2, 2, { id: p2 }); await s.m.vuelta();
  assert.equal(ver().pagado, true);
  assert.ok(!JSON.stringify(ver().pagos).includes(p1));
  // Avisa una vez por pago, y no de envios sin enlace.
  await s.alta(3, 3); s.recibos.set(tx(3), BUENO); await s.m.vuelta();
  assert.deepEqual((s.m.avisos().datos as { id: string }[]).map((a) => a.id), [p1, p2]);
  assert.equal((await s.m.confirmarAviso(p1)).codigo, 200);
  assert.equal((await s.m.confirmarAviso(p1)).codigo, 404);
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
  await s.m.vigilar(); await s.m.vuelta();
  assert.equal((s.m.condiciones(G) as Fila).datos.operativo, false);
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

const ANA = '0x8E02CEb46daF88b0c2fcc180cf618b74E0bDD6E2';
const BETO = '0x617BAcF3Ef38B1591220BFfdb031d09855A3E476';
async function conEnlace(o: Parameters<typeof armar>[0] = {}) {
  const s = await armar(o);
  const cobro = ((await s.m.crearCobro({ destino: G, neto6: '1000000', usuario: 'ana' })) as Fila).datos.id as string;
  const anunciar = async (n: number, extra: object = {}, ip = 'x') =>
    (await s.m.anunciar({ id: pago(cobro, n), red: 'base', destino: G, cuenta: ANA, amount: '1000157', maxFee: '157', desdeBloque: '100', paso: 'permiso', ...extra }, ip)) as Fila;
  return { ...s, cobro, anunciar, ver: () => (s.m.verCobro(cobro) as Fila).datos };
}

test('un enlace apartado no lo paga otra billetera, y la misma sigue con el mismo envio', async () => {
  const s = await conEnlace();
  assert.equal((await s.anunciar(1)).codigo, 201);
  assert.equal(s.ver().enProceso, true);
  // Otra billetera, u otra red de la misma.
  assert.deepEqual([(await s.anunciar(2, { cuenta: BETO })).datos.error, (await s.anunciar(3, { red: 'polygon' })).datos.error], ['en-proceso', 'en-proceso']);
  assert.deepEqual((await s.anunciar(4)).datos.adoptar, { id: pago(s.cobro, 1), amount: '1000157', maxFee: '157', desdeBloque: '100', paso: 'permiso' });
  await s.anunciar(1, { paso: 'quema' });
  assert.equal((await s.anunciar(4)).datos.adoptar.paso, 'quema');
  // Vencido, otra persona ya puede; la misma billetera sigue atada a su envio.
  s.pasar(31 * MIN);
  assert.equal((await s.anunciar(4)).datos.adoptar.id, pago(s.cobro, 1));
  assert.equal(s.ver().enProceso, false);
  assert.equal((await s.anunciar(2, { cuenta: BETO })).codigo, 201);
  assert.equal((await s.anunciar(1, { paso: 'quema' })).datos.error, 'en-proceso');
});

test('dos anuncios a la vez: solo uno aparta el enlace', async () => {
  const s = await conEnlace();
  const x = await Promise.all([s.anunciar(1), s.anunciar(2, { cuenta: BETO })]);
  assert.deepEqual(x.map((y) => y.codigo), [201, 409]);
});

test('decir que no libera el enlace; con la quema pedida no', async () => {
  const s = await conEnlace();
  await s.anunciar(1);
  assert.equal((await s.m.cancelarAnuncio(pago(s.cobro, 1))).codigo, 200);
  assert.equal((await s.anunciar(2, { cuenta: BETO, paso: 'quema' })).codigo, 201);
  assert.equal((await s.m.cancelarAnuncio(pago(s.cobro, 2))).codigo, 409);
  assert.equal(s.ver().enProceso, true);
});

test('se cierra la pagina tras firmar: el servicio encuentra la quema, la entrega y no deja pagar otra vez', async () => {
  const buscadas: unknown[] = [];
  let quemada = false;
  const s = await conEnlace({ cadenas: { async buscar(...a) { buscadas.push(a); return quemada ? tx(7) : null; } } });
  await s.anunciar(1);
  s.pasar(MIN); await s.m.vuelta();
  assert.equal(buscadas.length, 0); // solo con permiso no hay nada que buscar
  await s.anunciar(1, { paso: 'quema' });
  s.pasar(MIN); await s.m.vuelta();
  quemada = true; s.recibos.set(tx(7), BUENO);
  s.pasar(MIN); await s.m.vuelta(); await s.m.vuelta();
  assert.deepEqual(buscadas[0], ['base', ANA.toLowerCase(), G, pago(s.cobro, 1), 100n]);
  assert.equal(s.entregas.length, 1);
  assert.deepEqual([s.ver().pagado, s.ver().enProceso], [true, false]);
  assert.equal((await s.anunciar(2, { cuenta: BETO })).datos.error, 'pagado');
  const n = buscadas.length; s.pasar(MIN); await s.m.vuelta();
  assert.equal(buscadas.length, n);
});

test('cancelar despues de haber pedido la quema libera el enlace, pero se sigue buscando', async () => {
  const s = await conEnlace({ cadenas: { buscar: async () => tx(7) } });
  s.recibos.set(tx(7), BUENO);
  await s.anunciar(1, { paso: 'quema' }); await s.anunciar(1, { paso: 'permiso' });
  assert.equal((await s.m.cancelarAnuncio(pago(s.cobro, 1))).codigo, 200);
  s.pasar(MIN); await s.m.vuelta(); await s.m.vuelta();
  assert.equal(s.entregas.length, 1);
});

test('los anuncios sobreviven un reinicio, y si no se guardan no cuentan', async () => {
  const s = await conEnlace();
  await s.anunciar(1, { paso: 'quema' });
  const otro = await armar({ envios: [...s.datos.envios!.values()] as Envio[], cadenas: { buscar: async () => tx(7) } });
  otro.recibos.set(tx(7), BUENO);
  await otro.m.vuelta(); await otro.m.vuelta();
  assert.equal(otro.entregas.length, 1);
  const sin = await armar();
  (sin.datos.envios as { set: unknown }).set = () => { throw new Error('base caida'); };
  const a = { id: id(1), red: 'base', destino: G, cuenta: ANA, amount: '1000157', maxFee: '157', desdeBloque: '1', paso: 'permiso' };
  await assert.rejects(sin.m.anunciar(a, 'x'), /base caida/);
});

test('un anuncio mal hecho, a otro destino o de mas no entra', async () => {
  const s = await conEnlace({ cfg: { destinos: new Set([G]) } });
  for (const malo of [{ cuenta: '0x1' }, { amount: '1' }, { desdeBloque: '-1' }, { paso: 'x' }, { red: 'solana' }]) assert.equal((await s.anunciar(1, malo)).codigo, 400);
  assert.equal((await s.anunciar(1, { destino: OTRA })).codigo, 403);
  assert.equal((await s.anunciar(1)).codigo, 201);
  assert.equal((await s.anunciar(1, { cuenta: BETO })).datos.error, 'id-en-uso');
  for (let i = 0; i < 25; i++) await s.m.anunciar({ id: id(i + 1), red: 'base', destino: G, cuenta: ANA, amount: '1000157', maxFee: '157', desdeBloque: '1', paso: 'permiso' }, 'ip');
  assert.equal(((await s.m.anunciar({ id: id(99), red: 'base', destino: G, cuenta: ANA, amount: '1000157', maxFee: '157', desdeBloque: '1', paso: 'permiso' }, 'ip')) as Fila).codigo, 429);
});
