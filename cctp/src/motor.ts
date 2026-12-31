/**
 * Las reglas del servicio de envios, sin HTTP ni red: que se acepta, que se
 * entrega y cuando se vuelve a intentar. Lo que toca las cadenas entra por
 * `Cadenas`, asi se prueban los fallos.
 *
 * Tres reglas que cuidan el dinero:
 * 1. "El RPC no contesto" no es "no hay recibo", y ninguno de los dos cierra un envio.
 * 2. El id de un envio es publico en cuanto se firma. Un hash que alguien registre
 *    nunca borra otro: son candidatos, y cada quema comprobada se entrega por su
 *    cuenta, aunque dos lleven el mismo id.
 * 3. Los limites son para lo que no se ha comprobado. Una quema real no se rechaza.
 */
import { StrKey } from '@stellar/stellar-sdk';
import type { Hash, Hex } from 'viem';
import type { Almacen } from './almacen.js';
import type { ClaveRed, RedStellar } from './redes.js';
import type { Atestado } from './relayer.js';

/** esperando → quemado → atestado → llego. `accion` y `espera` se reintentan solos; `fallo` se reabre con otro hash. */
export type Estado = 'esperando' | 'quemado' | 'atestado' | 'llego' | 'accion' | 'espera' | 'fallo';
export interface Envio {
  /** Clave del registro: el id, o `id_tx` si ese id ya tenia otra quema. */
  id: string;
  /** El id que va en el hook, cuando no es la clave. */
  gancho?: Hex; red: ClaveRed; destino: string; tx: Hash; estado: Estado; creado: number;
  /** Otros hashes registrados para el mismo envio (la billetera lo acelero, o alguien puso uno falso). */
  candidatos?: Hash[];
  stellarTx?: string | null; neto7?: string; detalle?: string;
  /** Cuando se registro el ultimo hash; los tiempos de revision cuentan desde aqui. */
  visto?: number;
  /** Enlace de pago al que corresponde, si vino de uno. */
  cobro?: Hex;
  /** Lo minimo que llegara segun la quema comprobada (6 decimales). */
  minimo6?: string;
  /** Entregas que fallaron en Stellar: sube la tarifa y espacia los reintentos. */
  intentos?: number;
  proximo?: number;
  entregado?: number;
  aviso?: 'pendiente' | 'enviado';
}
/**
 * Lo que la app avisa ANTES de pedir cada firma. Aparta el enlace mientras tanto, y si
 * la pagina se cierra despues de firmar, el servicio busca la quema y la entrega.
 * Se guarda junto a los envios con `a_` antes del id.
 */
export interface Anuncio {
  id: string; anuncio: true; gancho: Hex; red: ClaveRed; cuenta: string; destino: string;
  amount: string; maxFee: string; desdeBloque: string;
  paso: 'permiso' | 'quema';
  /** Alguna vez se pidio la quema: aunque despues se cancele, se sigue buscando. */
  pedida?: boolean;
  cancelado?: boolean;
  creado: number; visto: number; proximo?: number;
}
/** Un enlace de pago: a que cuenta va y cuanto se pidio (6 decimales). */
export interface Cobro { id: Hex; destino: string; neto6: string; usuario: string; creado: number }

export type Recibo = { exito: boolean; quema: { amount: bigint; maxFee: bigint } | null };
export interface Cadenas {
  /** null = la red contesto que no lo tiene. Si el RPC falla, lanza. */
  recibo(red: ClaveRed, tx: Hash, destino: string, id: Hex): Promise<Recibo | null>;
  atestacion(red: ClaveRed, tx: Hash, destino: string, id: Hex): Promise<Atestado | null>;
  vencido(a: Atestado): Promise<boolean>;
  renovar(a: Atestado): Promise<void>;
  /** false = la cuenta no puede recibir. Si no se pudo comprobar, lanza. */
  puedeRecibir(destino: string, monto7: bigint): Promise<boolean>;
  entregar(a: Atestado, intento: number): Promise<{ hash: string | null }>;
  /** La quema de ese id en los bloques recientes. null = no esta todavia. */
  buscar(red: ClaveRed, cuenta: string, destino: string, id: Hex, desdeBloque: bigint): Promise<Hash | null>;
  /** Lanza si el RPC no contesta, es de otra red o perdio la ruta a Stellar. */
  revisarRed(red: ClaveRed): Promise<void>;
  /** XLM que el servicio puede gastar. */
  saldoXlm(): Promise<number>;
}
export interface Config {
  red: RedStellar;
  redes: readonly ClaveRed[];
  relayer: string;
  /** null = cualquier cuenta. */
  destinos: ReadonlySet<string> | null;
  tope6: bigint;
  ahora?: () => number;
  nuevoId: () => Hex;
}

export const MINIMO6 = 500_000n; // 0.5 USDC: cada entrega le cuesta XLM al servicio
const MAX_SIN_COMPROBAR = 200;
const MAX_IP_HORA = 20;
const MAX_ENTREGAS_DIA = 100;
const MAX_COBROS_DIA = 50;
const MAX_CANDIDATOS = 10;
/** Consultas a las redes para comprobar un hash en el momento, por minuto. */
const MAX_COMPROBAR_IP = 10;
const MAX_COMPROBAR = 60;
/** Lo que una red puede tardar en una vuelta antes de dejar el resto para la siguiente. */
const TURNO_RED_MS = 15_000;
const XLM_MINIMO = 0.2;
const MINUTO = 60_000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;

/** Cuanto aparta un enlace quien solo pidio el permiso, y quien ya pidio la quema. */
const APARTADO_MS = { permiso: 10 * MINUTO, quema: 30 * MINUTO } as const;
const MAX_ANUNCIOS_HORA = 500;

const COMPROBADOS: readonly Estado[] = ['quemado', 'atestado', 'llego', 'accion', 'espera'];
const comprobado = (e: Envio) => COMPROBADOS.includes(e.estado);
const idDe = (e: Envio) => e.gancho ?? (e.id as Hex);
/**
 * El enlace que paga un envio va en la primera mitad de su id, y el id va firmado en
 * la quema: nadie puede anotar el pago de otro a su propio enlace.
 */
export const LARGO_MARCA = 18;

export interface Respuesta { codigo: number; datos: unknown }
const r = (codigo: number, datos: unknown): Respuesta => ({ codigo, datos });
const error = (codigo: number, e: string) => r(codigo, { error: e });

export async function crearMotor(almacen: Almacen, cadenas: Cadenas, cfg: Config) {
  const ahora = cfg.ahora ?? Date.now;
  const anuncios = new Map<Hex, Anuncio>();
  const envios = new Map<string, Envio>();
  for (const [clave, x] of await almacen.cargar<Envio | Anuncio>('envios')) {
    if (!('anuncio' in x)) envios.set(clave, x);
    else if (ahora() - x.visto < 7 * DIA) anuncios.set(x.gancho, { ...x, proximo: undefined });
  }
  const cobros = await almacen.cargar<Cobro>('cobros');
  // Versiones anteriores cerraban estos por error; se revisan igual que uno nuevo.
  for (const e of envios.values()) {
    if (e.estado === 'fallo' && (e.detalle === 'no-corresponde' || e.detalle === 'sin-recibo')) e.estado = 'esperando';
    e.proximo = undefined;
  }
  const redes = new Map<ClaveRed, string | null>(cfg.redes.map((c) => [c, 'sin revisar']));
  let saldo: number | null = null;
  /** Lo que la base no pudo guardar; se vuelve a intentar en cada vuelta. */
  const porGuardar = new Set<Envio>();
  async function guardar(e: Envio): Promise<void> {
    porGuardar.add(e);
    await almacen.guardar('envios', e);
    porGuardar.delete(e);
  }

  async function cambiar(e: Envio, estado: Estado, extra: Partial<Envio> = {}): Promise<void> {
    if (e.estado !== estado) console.log(`${new Date(ahora()).toISOString().slice(11, 19)} ${e.id.slice(0, 10)} ${e.red}: ${estado}`);
    Object.assign(e, { detalle: undefined, proximo: undefined }, extra, { estado });
    await guardar(e);
  }

  const buena = (x: Recibo | null) => x?.exito === true && x.quema !== null && x.quema.amount >= MINIMO6;

  const minimoDe = (x: Recibo) => (x.quema!.amount - x.quema!.maxFee).toString();
  /** Otra quema con un id que ya tenia una: su propio registro. */
  async function anotarOtra(red: ClaveRed, destino: string, id: Hex, tx: Hash, x: Recibo | null): Promise<Envio> {
    const e: Envio = { id: `${id}_${tx.slice(2)}`, gancho: id, red, destino, tx, estado: x ? 'quemado' : 'esperando', creado: ahora(), minimo6: x ? minimoDe(x) : undefined };
    await guardar(e);
    envios.set(e.id, e);
    return e;
  }

  /** Un recibo exitoso con nuestra quema, antes de gastar consultas a Circle. */
  async function revisarRecibo(e: Envio): Promise<void> {
    const hashes = [e.tx, ...(e.candidatos ?? [])];
    const faltan: Hash[] = [];
    const buenos: { tx: Hash; x: Recibo }[] = [];
    let motivo = 'no-corresponde';
    let error: unknown;
    for (const tx of hashes) {
      // Un error por un hash no tapa a los demas: el primero pudo no existir nunca (transaccion acelerada).
      const x = await cadenas.recibo(e.red, tx, e.destino, idDe(e)).catch((y: unknown) => { error = y; return null; });
      if (!x) faltan.push(tx);
      else if (!x.exito) motivo = 'revertida';
      else if (buena(x)) buenos.push({ tx, x });
    }
    // Llego otro hash mientras se revisaban estos: en la siguiente vuelta.
    if ([e.tx, ...(e.candidatos ?? [])].join() !== hashes.join()) return;
    if (buenos.length) {
      const [primera, ...otras] = buenos as [{ tx: Hash; x: Recibo }, ...{ tx: Hash; x: Recibo }[]];
      await cambiar(e, 'quemado', { tx: primera.tx, candidatos: undefined, minimo6: minimoDe(primera.x) });
      // Las demas no se pierden: puede haber dos quemas con el mismo id.
      for (const o of otras) await anotarOtra(e.red, e.destino, idDe(e), o.tx, o.x);
      for (const tx of faltan) await anotarOtra(e.red, e.destino, idDe(e), tx, null);
      return;
    }
    if (error) throw error;
    if (!faltan.length) return cambiar(e, 'fallo', { detalle: motivo });
    // Nunca es final: se mira cada vez mas espaciado.
    const edad = ahora() - (e.visto ?? e.creado);
    if (edad > 30 * MINUTO && e.detalle !== 'sin-recibo') await cambiar(e, 'esperando', { detalle: 'sin-recibo' });
    e.proximo = edad < 2 * MINUTO ? undefined : ahora() + Math.min(edad / 20, 6 * HORA);
  }

  const entregasHoy = () => [...envios.values()].filter((e) => e.stellarTx && ahora() - (e.entregado ?? 0) < DIA).length;

  async function avanzar(e: Envio): Promise<void> {
    const edad = ahora() - e.creado;
    const a = await cadenas.atestacion(e.red, e.tx, e.destino, idDe(e));
    if (!a) { e.proximo = edad < 5 * MINUTO ? undefined : ahora() + Math.min(edad / 40, 10 * MINUTO); return; }
    const neto7 = a.datos.neto7.toString();
    if (e.estado === 'quemado') await cambiar(e, 'atestado', { neto7 });
    if (await cadenas.vencido(a)) { await cadenas.renovar(a); e.proximo = ahora() + MINUTO; return; }
    if (!(await cadenas.puedeRecibir(e.destino, a.datos.neto7))) {
      const proximo = ahora() + (edad < HORA ? 15_000 : 30 * MINUTO);
      if (e.estado === 'accion') { e.proximo = proximo; return; }
      return cambiar(e, 'accion', { detalle: 'destino', proximo });
    }
    // Lo quemado se entrega siempre; pasado el cupo, mas tarde.
    if (entregasHoy() >= MAX_ENTREGAS_DIA) {
      console.error(`${e.id.slice(0, 10)}: cupo de ${MAX_ENTREGAS_DIA} entregas al dia`);
      return cambiar(e, 'espera', { detalle: 'cupo', proximo: ahora() + 10 * MINUTO });
    }
    const intentos = e.intentos ?? 0;
    let hash: string | null;
    try { ({ hash } = await cadenas.entregar(a, intentos)); } catch (x) {
      console.error(`${e.id.slice(0, 10)}: ${(x as Error).message}`);
      return cambiar(e, 'espera', { detalle: 'reintentando', intentos: intentos + 1, proximo: ahora() + Math.min(5000 * 2 ** Math.min(intentos, 20), 30 * MINUTO) });
    }
    // Aparte de la entrega: si la base falla aqui, el dinero ya llego y solo falta guardarlo.
    await cambiar(e, 'llego', { stellarTx: hash, neto7, entregado: ahora(), aviso: enlaceDe(e) ? 'pendiente' : undefined });
  }

  const porIp = new Map<string, number[]>();
  /** `ip` null: lo encontro el propio servicio. */
  function permitido(ip: string | null): boolean {
    if (ip === null) return true;
    const t0 = ahora();
    for (const [k, v] of porIp) if (t0 - v[v.length - 1]! >= HORA) porIp.delete(k);
    const recientes = (porIp.get(ip) ?? []).filter((t) => t0 - t < HORA);
    if (recientes.length >= MAX_IP_HORA) return false;
    if ([...envios.values()].filter((e) => !comprobado(e) && t0 - e.creado < DIA).length >= MAX_SIN_COMPROBAR) return false;
    porIp.set(ip, [...recientes, t0]);
    return true;
  }

  const destinoPermitido = (g: string) => cfg.destinos === null || cfg.destinos.has(g);
  const cobroDe = (destino: string, id: Hex) => [...cobros.values()].find((c) => c.destino === destino && c.id.slice(0, LARGO_MARCA) === id.slice(0, LARGO_MARCA));
  const enlaceDe = (e: Envio) => e.cobro ?? cobroDe(e.destino, idDe(e))?.id;

  /** Comprobar en el momento cuesta una consulta al RPC: con limite, para que nadie lo agote. */
  let recientes: { ip: string; t: number }[] = [];
  async function comprobar(red: ClaveRed, tx: Hash, destino: string, id: Hex, ip: string | null): Promise<Recibo | null> {
    recientes = recientes.filter((x) => ahora() - x.t < MINUTO);
    if (ip === null) { const x = await cadenas.recibo(red, tx, destino, id); return buena(x) ? x : null; }
    if (recientes.length >= MAX_COMPROBAR || recientes.filter((x) => x.ip === ip).length >= MAX_COMPROBAR_IP) return null;
    recientes.push({ ip, t: ahora() });
    const x = await cadenas.recibo(red, tx, destino, id).catch(() => null);
    return buena(x) ? x : null;
  }

  const verEnvio = (e: Envio) => ({ id: idDe(e), red: e.red, tx: e.tx, estado: e.estado, stellarTx: e.stellarTx, neto7: e.neto7, detalle: e.detalle });
  function verCobro(c: Cobro) {
    // Sin el id de cada envio, y solo los comprobados en su red: registrar uno no prueba nada.
    const suyos = [...envios.values()].filter((e) => comprobado(e) && enlaceDe(e) === c.id);
    const pagado = suyos.reduce((s, e) => s + (e.minimo6 ? BigInt(e.minimo6) : BigInt(e.neto7 ?? 0) / 10n), 0n) >= BigInt(c.neto6);
    return { ...c, red: cfg.red, pagado, enProceso: !pagado && delCobro(c).some(aparta), pagos: suyos.map(({ red, tx, estado, stellarTx, neto7 }) => ({ red, tx, estado, stellarTx, neto7 })) };
  }

  /** Su quema ya se comprobo: el envio dice el resto. */
  const cumplido = (a: Anuncio) => [...envios.values()].some((e) => comprobado(e) && idDe(e) === a.gancho);
  const aparta = (a: Anuncio) => ahora() - a.visto < APARTADO_MS[a.paso];
  const delCobro = (c: Cobro) => [...anuncios.values()].filter((a) => !a.cancelado && cobroDe(a.destino, a.gancho) === c && !cumplido(a));
  const anunciosPorIp = new Map<string, number[]>();
  function cabeAnuncio(ip: string): boolean {
    const t0 = ahora();
    for (const [k, v] of anunciosPorIp) if (t0 - v[v.length - 1]! >= HORA) anunciosPorIp.delete(k);
    const suyos = (anunciosPorIp.get(ip) ?? []).filter((t) => t0 - t < HORA);
    if (suyos.length >= MAX_IP_HORA || [...anuncios.values()].filter((a) => t0 - a.creado < HORA).length >= MAX_ANUNCIOS_HORA) return false;
    anunciosPorIp.set(ip, [...suyos, t0]);
    return true;
  }

  /** Dos altas del mismo id a la vez no deben pisarse. */
  const registrando = new Map<string, Promise<Respuesta>>();
  /** Responde siempre por la quema de ESE hash, no por la primera que uso el id. */
  async function registrar(b: Record<string, unknown>, ip: string | null): Promise<Respuesta> {
    const [id, tx, red, destino] = [b.id as Hex, b.tx as Hash, b.red as ClaveRed, b.destino as string];
    const mismos = [...envios.values()].filter((e) => idDe(e) === id);
    const iguales = mismos.filter((e) => e.red === red && e.destino === destino);
    const conocido = iguales.find((e) => e.tx === tx || e.candidatos?.includes(tx));
    if (conocido) {
      // Hay alguien esperando en la pantalla: que no le toque la espera larga.
      if (conocido.estado === 'esperando' && conocido.proximo) conocido.proximo = Math.min(conocido.proximo, ahora() + 30_000);
      return r(200, verEnvio(conocido));
    }
    const abierto = iguales.find((e) => !comprobado(e));
    if (abierto && (abierto.candidatos?.length ?? 0) < MAX_CANDIDATOS && permitido(ip)) {
      await cambiar(abierto, 'esperando', { candidatos: [...(abierto.candidatos ?? []), tx], visto: ahora() });
      return r(200, verEnvio(abierto));
    }
    if (!mismos.length && permitido(ip)) {
      const e: Envio = { id, red, destino, tx, estado: 'esperando', creado: ahora() };
      await guardar(e);
      envios.set(e.id, e);
      return r(201, verEnvio(e));
    }
    // El id ya esta usado o se acabo el cupo: entra solo quien demuestre la quema.
    const x = await comprobar(red, tx, destino, id, ip);
    if (!x) return mismos.length && !abierto ? error(409, 'id-en-uso') : error(429, 'limite');
    return r(201, verEnvio(await anotarOtra(red, destino, id, tx, x)));
  }

  function registrarEnTurno(b: Record<string, unknown>, ip: string | null): Promise<Respuesta> {
    const id = String(b.id);
    const turno = (registrando.get(id) ?? Promise.resolve()).catch(() => {}).then(() => registrar(b, ip));
    registrando.set(id, turno);
    return turno.finally(() => { if (registrando.get(id) === turno) registrando.delete(id); });
  }

  /** Se firmo y nadie registro el hash: se busca, y sigue como cualquier otro envio. */
  async function buscarAnunciado(a: Anuncio): Promise<void> {
    const edad = ahora() - a.visto;
    a.proximo = ahora() + (edad < 5 * MINUTO ? 10_000 : Math.min(edad / 10, 30 * MINUTO));
    const tx = await cadenas.buscar(a.red, a.cuenta, a.destino, a.gancho, BigInt(a.desdeBloque));
    if (tx) await registrarEnTurno({ id: a.gancho, tx, red: a.red, destino: a.destino }, null);
  }

  return {
    /**
     * Antes de cada firma. Entre la revision y el alta no hay ninguna espera: dos
     * personas a la vez no pueden apartar el mismo enlace.
     */
    async anunciar(b: Record<string, unknown> | null, ip: string): Promise<Respuesta> {
      const valido = b && /^0x[0-9a-f]{32}$/.test(String(b.id)) && /^0x[0-9a-fA-F]{40}$/.test(String(b.cuenta))
        && cfg.redes.includes(b.red as ClaveRed) && StrKey.isValidEd25519PublicKey(String(b.destino))
        && [b.amount, b.maxFee, b.desdeBloque].every((x) => /^\d{1,15}$/.test(String(x)))
        && BigInt(String(b.amount)) - BigInt(String(b.maxFee)) >= MINIMO6 && (b.paso === 'permiso' || b.paso === 'quema');
      if (!valido) return error(400, 'datos-invalidos');
      const [id, red, destino, cuenta, paso] = [b.id as Hex, b.red as ClaveRed, String(b.destino), String(b.cuenta).toLowerCase(), b.paso as Anuncio['paso']];
      const [amount, maxFee] = [String(b.amount), String(b.maxFee)];
      if (!destinoPermitido(destino)) return error(403, 'destino-no-permitido');
      const previo = anuncios.get(id);
      if (previo && (previo.red !== red || previo.destino !== destino || previo.cuenta !== cuenta || previo.amount !== amount || previo.maxFee !== maxFee)) return error(409, 'id-en-uso');
      const cobro = cobroDe(destino, id);
      if (cobro) {
        if (verCobro(cobro).pagado) return error(409, 'pagado');
        const otros = delCobro(cobro).filter((a) => a.gancho !== id);
        // La misma billetera desde otro navegador: sigue con el MISMO envio, que no se puede cobrar dos veces.
        const suyo = previo ? undefined : otros.find((a) => a.cuenta === cuenta && a.red === red && ahora() - a.visto < DIA);
        if (suyo) return r(200, { adoptar: { id: suyo.gancho, amount: suyo.amount, maxFee: suyo.maxFee, desdeBloque: suyo.desdeBloque, paso: suyo.pedida ? 'quema' : 'permiso' } });
        if (otros.some(aparta)) return error(409, 'en-proceso');
      }
      if (!previo && !cabeAnuncio(ip)) return error(429, 'limite');
      const a: Anuncio = {
        id: `a_${id}`, anuncio: true, gancho: id, red, cuenta, destino, amount, maxFee, desdeBloque: previo?.desdeBloque ?? String(b.desdeBloque),
        paso, pedida: previo?.pedida || paso === 'quema' || undefined, creado: previo?.creado ?? ahora(), visto: ahora(),
        // Que haya tiempo de firmar antes de la primera busqueda.
        proximo: ahora() + 15_000,
      };
      anuncios.set(id, a);
      // Sin guardarlo no se firma: un reinicio del servicio lo perderia.
      try { await almacen.guardar('envios', a); } catch (x) { if (previo) anuncios.set(id, previo); else anuncios.delete(id); throw x; }
      return r(previo ? 200 : 201, { ok: true });
    },
    /** La persona dijo que no antes de pagar, o cambio de red: el enlace queda libre. */
    async cancelarAnuncio(id: string): Promise<Respuesta> {
      const a = anuncios.get(id as Hex);
      if (!a) return error(404, 'no-existe');
      if (a.paso === 'quema') return error(409, 'en-proceso');
      a.cancelado = true;
      await almacen.guardar('envios', a);
      return r(200, { ok: true });
    },
    async registrarEnvio(b: Record<string, unknown> | null, ip: string): Promise<Respuesta> {
      const valido = b && /^0x[0-9a-f]{32}$/.test(String(b.id)) && /^0x[0-9a-f]{64}$/.test(String(b.tx))
        && cfg.redes.includes(b.red as ClaveRed) && StrKey.isValidEd25519PublicKey(String(b.destino));
      if (!valido) return error(400, 'datos-invalidos');
      if (!destinoPermitido(String(b.destino))) return error(403, 'destino-no-permitido');
      return registrarEnTurno(b, ip);
    },
    verEnvio(id: string): Respuesta {
      const e = envios.get(id);
      return e ? r(200, verEnvio(e)) : error(404, 'no-existe');
    },
    /** Quien pide y a que cuenta lo pone el backend con la sesion; aqui solo se valida la forma. */
    async crearCobro(b: Record<string, unknown> | null): Promise<Respuesta> {
      const valido = b && StrKey.isValidEd25519PublicKey(String(b.destino)) && /^\d{1,12}$/.test(String(b.neto6))
        && BigInt(String(b.neto6)) >= MINIMO6 && /^\w{1,40}$/.test(String(b.usuario));
      if (!valido) return error(400, 'datos-invalidos');
      const destino = String(b.destino);
      if (!destinoPermitido(destino)) return error(403, 'destino-no-permitido');
      if (BigInt(String(b.neto6)) > cfg.tope6) return error(400, 'sobre-tope');
      if ([...cobros.values()].filter((c) => c.destino === destino && ahora() - c.creado < DIA).length >= MAX_COBROS_DIA) return error(429, 'limite');
      const c: Cobro = { id: cfg.nuevoId(), destino, neto6: String(b.neto6), usuario: String(b.usuario), creado: ahora() };
      // Se responde cuando ya quedo guardado: el enlace se va a compartir.
      await almacen.guardar('cobros', c);
      cobros.set(c.id, c);
      return r(201, verCobro(c));
    },
    verCobro(id: string): Respuesta {
      const c = cobros.get(id);
      return c ? r(200, verCobro(c)) : error(404, 'no-existe');
    },
    /** Lo que la app pregunta ANTES de pedir una firma: despues ya no hay vuelta atras. */
    condiciones(destino: string): Respuesta {
      if (!StrKey.isValidEd25519PublicKey(destino)) return error(400, 'datos-invalidos');
      const porEntregar = [...envios.values()].filter((e) => comprobado(e) && e.estado !== 'llego').length;
      return r(200, {
        red: cfg.red, permitido: destinoPermitido(destino),
        operativo: saldo !== null && saldo >= XLM_MINIMO && entregasHoy() + porEntregar < MAX_ENTREGAS_DIA * 0.9,
        minimo6: MINIMO6.toString(), tope6: cfg.tope6.toString(),
        redes: cfg.redes.filter((c) => redes.get(c) === null),
      });
    },
    salud(): Respuesta {
      const abiertos = [...envios.values()].filter((e) => comprobado(e) && e.estado !== 'llego');
      return r(200, {
        ok: true, red: cfg.red, relayer: cfg.relayer, saldoXlm: saldo, entregasHoy: entregasHoy(),
        pendientes: abiertos.length,
        masAntiguoSeg: abiertos.length ? Math.round((ahora() - Math.min(...abiertos.map((e) => e.creado))) / 1000) : null,
        redes: Object.fromEntries([...redes].map(([c, falla]) => [c, falla === null ? 'ok' : 'apagada'])),
      });
    },
    avisos: (): Respuesta => r(200, [...envios.values()].filter((e) => e.aviso === 'pendiente').slice(0, 20)
      .map((e) => ({ id: e.id, destino: e.destino, neto7: e.neto7, tx: e.stellarTx ?? e.tx }))),
    async confirmarAviso(id: string): Promise<Respuesta> {
      const e = envios.get(id);
      if (e?.aviso !== 'pendiente') return error(404, 'no-existe');
      e.aviso = 'enviado';
      await guardar(e);
      return r(200, { ok: true });
    },
    /** Saldo y estado de cada red. Una que falla se apaga sola y vuelve sola. */
    async vigilar(): Promise<void> {
      await Promise.all([
        cadenas.saldoXlm().then((s) => { saldo = s; }, (x: Error) => console.error(`saldo: ${x.message}`)),
        ...cfg.redes.map((c) => cadenas.revisarRed(c).then(() => null, (x: Error) => x.message.split('\n')[0]!).then((falla) => {
          if (falla && redes.get(c) !== falla) console.error(`${c}: ${falla}`);
          redes.set(c, falla);
        })),
      ]);
    },
    /**
     * Una vuelta. Los recibos, cada red por su lado: una colgada no frena a las demas.
     * Las entregas, de una en una: una cuenta de Stellar no puede enviar dos
     * transacciones a la vez.
     */
    async vuelta(): Promise<void> {
      for (const e of [...porGuardar]) await guardar(e).catch((x: Error) => console.error(`base: ${x.message}`));
      const toca = (e: Envio) => (e.proximo ?? 0) <= ahora();
      const intentar = async (e: Envio, f: (e: Envio) => Promise<void>) => {
        try { await f(e); } catch (x) {
          console.error(`${e.id.slice(0, 10)}: ${(x as Error).message.split('\n')[0]}`);
          e.proximo = ahora() + Math.max(15_000, Math.min((ahora() - (e.visto ?? e.creado)) / 40, 10 * MINUTO));
        }
      };
      await Promise.all(cfg.redes.map(async (red) => {
        const fin = ahora() + TURNO_RED_MS;
        // Primero los mas nuevos: los viejos sin recibo casi nunca aparecen.
        const suyos = [...envios.values()].filter((e) => e.red === red && e.estado === 'esperando' && toca(e));
        for (const e of suyos.sort((a, b) => (b.visto ?? b.creado) - (a.visto ?? a.creado))) { if (ahora() > fin) break; await intentar(e, revisarRecibo); }
        const buscados = [...anuncios.values()].filter((a) => a.red === red && a.pedida && ahora() - a.visto < DIA && (a.proximo ?? 0) <= ahora() && !cumplido(a));
        for (const a of buscados.sort((x, y) => y.visto - x.visto)) {
          if (ahora() > fin) break;
          await buscarAnunciado(a).catch((x: Error) => console.error(`${a.gancho.slice(0, 10)}: ${x.message.split('\n')[0]}`));
        }
      }));
      for (const e of [...envios.values()]) if (comprobado(e) && e.estado !== 'llego' && toca(e)) await intentar(e, avanzar);
    },
  };
}
export type Motor = Awaited<ReturnType<typeof crearMotor>>;
