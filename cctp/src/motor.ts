/**
 * Las reglas del servicio de envios, sin HTTP ni red: que se acepta, que se
 * entrega y cuando se vuelve a intentar. Lo que toca las cadenas entra por
 * `Cadenas`, asi se prueban los fallos.
 *
 * Tres reglas que cuidan el dinero:
 * 1. "El RPC no contesto" no es "no hay recibo", y ninguno de los dos cierra un envio.
 * 2. Un hash que alguien registre nunca borra otro: son candidatos, y vale el que
 *    traiga la quema.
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
  id: Hex; red: ClaveRed; destino: string; tx: Hash; estado: Estado; creado: number;
  /** Otros hashes registrados para el mismo envio (la billetera lo acelero, o alguien puso uno falso). */
  candidatos?: Hash[];
  stellarTx?: string | null; neto7?: string; detalle?: string;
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
const XLM_MINIMO = 0.2;
const MINUTO = 60_000;
const HORA = 60 * MINUTO;
const DIA = 24 * HORA;

const COMPROBADOS: readonly Estado[] = ['quemado', 'atestado', 'llego', 'accion', 'espera'];
const comprobado = (e: Envio) => COMPROBADOS.includes(e.estado);

export interface Respuesta { codigo: number; datos: unknown }
const r = (codigo: number, datos: unknown): Respuesta => ({ codigo, datos });
const error = (codigo: number, e: string) => r(codigo, { error: e });

export async function crearMotor(almacen: Almacen, cadenas: Cadenas, cfg: Config) {
  const ahora = cfg.ahora ?? Date.now;
  const envios = await almacen.cargar<Envio>('envios');
  const cobros = await almacen.cargar<Cobro>('cobros');
  // Versiones anteriores cerraban estos por error; se revisan igual que uno nuevo.
  for (const e of envios.values()) {
    if (e.estado === 'fallo' && (e.detalle === 'no-corresponde' || e.detalle === 'sin-recibo')) e.estado = 'esperando';
    e.proximo = undefined;
  }
  const redes = new Map<ClaveRed, string | null>(cfg.redes.map((c) => [c, 'sin revisar']));
  let saldo: number | null = null;

  async function cambiar(e: Envio, estado: Estado, extra: Partial<Envio> = {}): Promise<void> {
    if (envios.get(e.id) !== e) return; // lo reemplazo quien demostro la quema
    if (e.estado !== estado) console.log(`${new Date(ahora()).toISOString().slice(11, 19)} ${e.id.slice(0, 10)} ${e.red}: ${estado}`);
    Object.assign(e, { detalle: undefined, proximo: undefined }, extra, { estado });
    await almacen.guardar('envios', e);
  }

  const buena = (x: Recibo | null) => x?.exito === true && x.quema !== null && x.quema.amount >= MINIMO6;

  /** Un recibo exitoso con nuestra quema, antes de gastar consultas a Circle. */
  async function revisarRecibo(e: Envio): Promise<void> {
    const hashes = [e.tx, ...(e.candidatos ?? [])];
    let falta = false;
    let motivo = 'no-corresponde';
    for (const tx of hashes) {
      const x = await cadenas.recibo(e.red, tx, e.destino, e.id);
      if (!x) { falta = true; continue; }
      if (!x.exito) { motivo = 'revertida'; continue; }
      if (buena(x)) {
        return cambiar(e, 'quemado', { tx, candidatos: hashes.filter((h) => h !== tx), minimo6: (x.quema!.amount - x.quema!.maxFee).toString() });
      }
    }
    // Llego otro hash mientras se revisaban estos: en la siguiente vuelta.
    if (1 + (e.candidatos?.length ?? 0) !== hashes.length) return;
    if (!falta) return cambiar(e, 'fallo', { detalle: motivo });
    // Nunca es final: se mira cada vez mas espaciado.
    const edad = ahora() - e.creado;
    if (edad > 30 * MINUTO && e.detalle !== 'sin-recibo') await cambiar(e, 'esperando', { detalle: 'sin-recibo' });
    e.proximo = edad < 2 * MINUTO ? undefined : ahora() + Math.min(edad / 20, 6 * HORA);
  }

  const entregasHoy = () => [...envios.values()].filter((e) => e.stellarTx && ahora() - (e.entregado ?? 0) < DIA).length;

  async function avanzar(e: Envio): Promise<void> {
    if (e.estado === 'esperando') await revisarRecibo(e);
    if (!comprobado(e)) return;
    const edad = ahora() - e.creado;
    const a = await cadenas.atestacion(e.red, e.tx, e.destino, e.id);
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
    try {
      const { hash } = await cadenas.entregar(a, intentos);
      await cambiar(e, 'llego', { stellarTx: hash, neto7, entregado: ahora(), aviso: e.cobro ? 'pendiente' : undefined });
    } catch (x) {
      console.error(`${e.id.slice(0, 10)}: ${(x as Error).message}`);
      await cambiar(e, 'espera', { detalle: 'reintentando', intentos: intentos + 1, proximo: ahora() + Math.min(5000 * 2 ** Math.min(intentos, 20), 30 * MINUTO) });
    }
  }

  const porIp = new Map<string, number[]>();
  function permitido(ip: string): boolean {
    const t0 = ahora();
    for (const [k, v] of porIp) if (t0 - v[v.length - 1]! >= HORA) porIp.delete(k);
    const recientes = (porIp.get(ip) ?? []).filter((t) => t0 - t < HORA);
    if (recientes.length >= MAX_IP_HORA) return false;
    if ([...envios.values()].filter((e) => !comprobado(e) && t0 - e.creado < DIA).length >= MAX_SIN_COMPROBAR) return false;
    porIp.set(ip, [...recientes, t0]);
    return true;
  }

  const destinoPermitido = (g: string) => cfg.destinos === null || cfg.destinos.has(g);
  const comprobar = (red: ClaveRed, tx: Hash, destino: string, id: Hex) =>
    cadenas.recibo(red, tx, destino, id).then(buena, () => false);

  const verEnvio = (e: Envio) => ({ id: e.id, red: e.red, tx: e.tx, estado: e.estado, stellarTx: e.stellarTx, neto7: e.neto7, detalle: e.detalle });
  function verCobro(c: Cobro) {
    // Sin el id de cada envio, y solo los comprobados en su red: registrar uno no prueba nada.
    const suyos = [...envios.values()].filter((e) => e.cobro === c.id && comprobado(e));
    const pagado = suyos.reduce((s, e) => s + (e.minimo6 ? BigInt(e.minimo6) : BigInt(e.neto7 ?? 0) / 10n), 0n) >= BigInt(c.neto6);
    return { ...c, red: cfg.red, pagado, pagos: suyos.map(({ red, tx, estado, stellarTx, neto7 }) => ({ red, tx, estado, stellarTx, neto7 })) };
  }

  /** Dos altas del mismo id a la vez no deben pisarse. */
  const registrando = new Map<string, Promise<Respuesta>>();
  async function registrar(b: Record<string, unknown>, ip: string): Promise<Respuesta> {
    const [id, tx, red, destino] = [b.id as Hex, b.tx as Hash, b.red as ClaveRed, b.destino as string];
    // Un enlace equivocado no invalida el envio: solo no se le anota.
    const cobro = cobros.get(String(b.cobro));
    const suyo = cobro?.destino === destino ? cobro.id : undefined;
    const previo = envios.get(id);
    if (previo && (previo.red !== red || previo.destino !== destino)) {
      // Alguien pudo apartar el id antes: vale quien demuestre la quema.
      if (comprobado(previo) || !(await comprobar(red, tx, destino, id))) return error(409, 'id-en-uso');
    } else if (previo) {
      if (comprobado(previo) || previo.tx === tx || previo.candidatos?.includes(tx)) return r(200, verEnvio(previo));
      const candidatos = [...(previo.candidatos ?? []), tx];
      if (candidatos.length > MAX_CANDIDATOS) {
        if (!(await comprobar(red, tx, destino, id))) return error(429, 'limite');
        candidatos.shift();
      }
      await cambiar(previo, 'esperando', { candidatos, cobro: previo.cobro ?? suyo });
      return r(200, verEnvio(previo));
    } else if (!permitido(ip) && !(await comprobar(red, tx, destino, id))) return error(429, 'limite');
    const e: Envio = { id, red, destino, tx, estado: 'esperando', creado: ahora(), cobro: suyo };
    await almacen.guardar('envios', e);
    envios.set(e.id, e);
    return r(201, verEnvio(e));
  }

  return {
    async registrarEnvio(b: Record<string, unknown> | null, ip: string): Promise<Respuesta> {
      const valido = b && /^0x[0-9a-f]{32}$/.test(String(b.id)) && /^0x[0-9a-f]{64}$/.test(String(b.tx))
        && cfg.redes.includes(b.red as ClaveRed) && StrKey.isValidEd25519PublicKey(String(b.destino));
      if (!valido) return error(400, 'datos-invalidos');
      if (!destinoPermitido(String(b.destino))) return error(403, 'destino-no-permitido');
      const id = String(b.id);
      const turno = (registrando.get(id) ?? Promise.resolve()).catch(() => {}).then(() => registrar(b, ip));
      registrando.set(id, turno);
      try { return await turno; } finally { if (registrando.get(id) === turno) registrando.delete(id); }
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
      return r(200, {
        red: cfg.red, permitido: destinoPermitido(destino), operativo: saldo !== null && saldo >= XLM_MINIMO,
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
      await almacen.guardar('envios', e);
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
    /** Una vuelta. De uno en uno: una cuenta de Stellar no puede enviar dos transacciones a la vez. */
    async vuelta(): Promise<void> {
      for (const e of [...envios.values()]) {
        if (e.estado === 'llego' || e.estado === 'fallo' || (e.proximo ?? 0) > ahora()) continue;
        try { await avanzar(e); } catch (x) {
          console.error(`${e.id.slice(0, 10)}: ${(x as Error).message.split('\n')[0]}`);
          e.proximo = ahora() + 15_000;
        }
      }
    },
  };
}
export type Motor = Awaited<ReturnType<typeof crearMotor>>;
