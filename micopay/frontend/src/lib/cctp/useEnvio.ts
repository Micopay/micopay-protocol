import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { bytesToHex } from 'viem';
import { REDES, type ClaveRed } from './redes';
import { ErrorEnvio, autorizar, buscarQuema, calcularQuema, cliente, comisionBps, leerPermiso, quemar } from './quema';
import { OtraCuenta, firmarEn, rechazo, refrescarSaldos, useConectada, type Conectada } from './billeteraEvm';
import { enCurso, type Almacen, type EnvioGuardado } from './intencion';
import { RED_ACTIVA } from './redActiva';
import { ErrorServicio, anunciar, cancelarAnuncio, consultarCondiciones, type Adoptado } from './servicio';
import { esCelular } from './walletConnectEvm';
import { corta, tengo6 } from '../../components/otraRed/formato';

/** Despues de esto una firma pedida y sin rastro en la cadena se da por no hecha. */
const SIN_RASTRO_MS = 10 * 60_000;
const OTRA_BUSQUEDA_MS = 10_000;
/** Un permiso de ayer ya no se retoma: se empieza de nuevo. */
const AUTORIZADO_MS = 24 * 3_600_000;

/**
 * Un solo envio a la vez en todas las pestanas: dos firmando a la vez podrian pagar
 * doble, o una darle permiso a la otra. Devuelve null si ya hay uno en marcha.
 */
async function enTurno<R>(f: () => Promise<R>): Promise<R | null> {
  if (!navigator.locks) return f();
  return navigator.locks.request('micopay-envio', { ifAvailable: true }, (turno) => (turno ? f() : null)) as Promise<R | null>;
}

/** Mitad del enlace que se paga, si lo hay, y el resto al azar. La quema firma este id. */
function nuevoId(cobro?: string): `0x${string}` {
  const azar = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  return cobro ? `0x${cobro.slice(2, 18)}${azar.slice(18)}` : azar;
}

const CLAVES = Object.keys(REDES) as ClaveRed[];
type Comisiones = Partial<Record<ClaveRed, number>>;

/**
 * La red que se propone: la primera que cubre el monto, la comision y el gas. Mientras
 * una anterior no conteste no se decide, para no cambiarla bajo el dedo. Si ninguna
 * tiene gas, la primera con saldo: ahi se dice que falta.
 */
export function proponerRed(c: Conectada, neto6: bigint, bps: Comisiones, sinDato: ReadonlySet<ClaveRed>): ClaveRed | null {
  let sinGas: ClaveRed | null = null;
  for (const red of CLAVES) {
    if (c.redes && !c.redes.includes(red)) continue;
    const saldo = c.saldos[red];
    if (saldo === undefined) { if (c.pendientes?.includes(red)) return null; continue; }
    if (saldo === 0n || saldo < neto6) continue;
    if (bps[red] === undefined) { if (sinDato.has(red)) continue; return null; }
    if (saldo < calcularQuema(neto6, bps[red]).amount) continue;
    if (c.gas?.[red] !== false) return red;
    sinGas ??= red;
  }
  return sinGas;
}

/** Red propuesta (o elegida) y cuanto sale de ella para que lleguen `neto6`. */
export function useMonto(neto6: bigint) {
  const conectada = useConectada();
  const [elegida, setElegida] = useState<{ red: ClaveRed; cuenta: string; neto6: bigint } | null>(null);
  const [bps, setBps] = useState<Comisiones>({});
  const [sinDato, setSinDato] = useState<ReadonlySet<ClaveRed>>(new Set());
  const [vuelta, setVuelta] = useState(0);

  // Se piden al abrir, no al elegir: asi el resumen sale junto con el saldo.
  useEffect(() => {
    let vivo = true;
    setSinDato(new Set());
    for (const red of CLAVES) {
      const pedir = (quedan: number): Promise<void> => comisionBps(REDES[red]).then(
        (v) => { if (vivo) setBps((x) => ({ ...x, [red]: v })); },
        () => { if (!vivo) return undefined; if (quedan) return new Promise((r) => { setTimeout(r, 1500); }).then(() => pedir(quedan - 1)); setSinDato((x) => new Set(x).add(red)); return undefined; });
      void pedir(2);
    }
    return () => { vivo = false; };
  }, [vuelta]);

  const vigente = elegida && elegida.cuenta === conectada?.cuenta && elegida.neto6 === neto6 ? elegida.red : null;
  const propuesta = !vigente && conectada && neto6 > 0n ? proponerRed(conectada, neto6, bps, sinDato) : null;
  const red = vigente ?? propuesta;
  const setRed = (r: ClaveRed) => { if (conectada) setElegida({ red: r, cuenta: conectada.cuenta, neto6 }); };
  // Una vez mostrada ya no cambia sola.
  const cuenta = conectada?.cuenta;
  useEffect(() => { if (propuesta && cuenta) setElegida({ red: propuesta, cuenta, neto6 }); }, [propuesta, cuenta, neto6]);

  const valor = red ? bps[red] : undefined;
  const monto = valor !== undefined && neto6 > 0n ? calcularQuema(neto6, valor) : null;
  const buscando = red === null && ((conectada?.pendientes?.length ?? 0) > 0 || CLAVES.some((c) => (conectada?.saldos[c] ?? 0n) >= neto6 && (conectada?.saldos[c] ?? 0n) > 0n && (conectada?.redes?.includes(c) ?? true) && bps[c] === undefined && !sinDato.has(c)));
  const falla = !buscando && !monto && CLAVES.some((c) => sinDato.has(c) && (conectada?.saldos[c] ?? 0n) >= neto6);
  return { conectada, red, setRed, monto, buscando, falla, reintentar: () => setVuelta((n) => n + 1) };
}

export type Firma = 'preparando' | 'permiso' | 'autorizando' | 'quema' | null;

/**
 * Pedir las dos firmas sin perder ni duplicar un envio. Es el unico lugar de la app que
 * llama a `quemar`; lo usan el retiro y la pagina de pago.
 *
 * Dos pasos: `enviar` autoriza el monto exacto y `pagar` hace el envio. En el celular la
 * persona toca un boton entre los dos, porque ahi es donde cree que ya pago; en la
 * computadora el segundo sale solo.
 */
export function useEnvio<T extends EnvioGuardado>(almacen: Almacen<T>) {
  const { t } = useTranslation();
  const conectada = useConectada();
  /** null = nada en marcha; en otro caso, lo que se le esta pidiendo a la persona. */
  const [firma, setFirma] = useState<Firma>(null);
  /** Lo que mostrara la billetera en este envio. */
  const [total6, setTotal6] = useState<bigint | null>(null);
  const [reintentando, setReintentando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [buscando, setBuscando] = useState(false);
  const [sinRastro, setSinRastro] = useState(false);
  /** Id cuyo permiso ya se vio en la red. */
  const [visto, setVisto] = useState<string | null>(null);
  const ocupado = useRef(false);
  const guardado = almacen.useValor();

  /** Firma pedida pero sin hash: se busca en la cadena antes de ofrecer nada. */
  const buscar = useCallback(async () => {
    const i = almacen.leer();
    if (i?.paso !== 'firmando') return;
    setBuscando(true);
    try {
      const tx = await buscarQuema(REDES[i.red], i.cuenta, i.destino, i.id, BigInt(i.desdeBloque));
      if (tx) almacen.guardar({ ...i, paso: 'enviado', tx });
      else setSinRastro(Date.now() - (i.intento ?? i.creado) > SIN_RASTRO_MS);
    } catch { /* sin red: se puede volver a intentar */ } finally { setBuscando(false); }
  }, [almacen]);
  const porRevisar = guardado?.paso === 'firmando' && firma === null;
  // Se repite sola: la quema puede minarse con la pagina ya abierta.
  useEffect(() => {
    if (!porRevisar) return;
    let vivo = true;
    let espera: ReturnType<typeof setTimeout>;
    const seguir = async () => { await buscar(); if (vivo) espera = setTimeout(seguir, OTRA_BUSQUEDA_MS); };
    void seguir();
    return () => { vivo = false; clearTimeout(espera); };
  }, [porRevisar, buscar]);

  /**
   * Se cerro la pagina entre los dos pasos. El registro se guarda antes de que la persona
   * acepte, asi que el permiso se mira en la red antes de decir "falta pagar".
   */
  const aMedias = guardado && firma === null && (guardado.paso === 'autorizado' || guardado.paso === 'permiso') ? guardado.id : null;
  useEffect(() => {
    const i = almacen.leer();
    if (!aMedias || !i || visto === aMedias) return;
    let vivo = true;
    // Sin cancelar el apartado: otro navegador pudo seguir con este mismo envio.
    const olvidar = () => almacen.borrar();
    if (Date.now() - i.creado > AUTORIZADO_MS) { olvidar(); return; }
    leerPermiso(REDES[i.red], i.cuenta).then((p) => {
      const ahora = almacen.leer();
      if (!vivo || ahora?.id !== i.id || ahora.paso !== i.paso) return;
      if (p === BigInt(i.amount)) { if (i.paso === 'permiso') almacen.guardar({ ...i, paso: 'autorizado' }); }
      // Otra pestana puede estar esperando ese permiso ahora mismo: su registro no se toca.
      else if (i.paso === 'autorizado') { olvidar(); return; }
      setVisto(i.id);
    }).catch(() => { if (vivo) setVisto(i.id); });
    return () => { vivo = false; };
  }, [aMedias, visto, almacen]);
  const porPagar = guardado?.paso === 'autorizado' && firma === null && visto === guardado.id;
  const comprobando = aMedias !== null && visto !== aMedias;

  /** Todo lo que el servicio puede rechazar se pregunta antes de firmar. null = adelante. */
  const impedimento = async (red: ClaveRed, destino: string, neto: bigint): Promise<string | null> => {
    const c = await consultarCondiciones(destino).catch(() => null);
    if (!c || c.red !== RED_ACTIVA) return t('otraRed.errService');
    if (!c.permitido) return t('otraRed.errNotOpen');
    if (!c.operativo || !c.redes.includes(red)) return t('otraRed.errPaused', { network: REDES[red].nombre });
    if (neto > BigInt(c.tope6)) return t('otraRed.errOverLimit', { units: tengo6(BigInt(c.tope6)) });
    return neto < BigInt(c.minimo6) ? t('otraRed.errGeneric') : null;
  };

  const textoDe = (e: unknown, red: ClaveRed) => {
    const codigo = e instanceof ErrorEnvio ? e.codigo : null;
    const r = REDES[red];
    return codigo === 'sin-gas' ? t('otraRed.errNoGas', { gas: r.gas, network: r.nombre })
      : codigo === 'sin-usdc' ? t('otraRed.errNoUsdc', { network: r.nombre })
        : codigo === 'permiso-distinto' ? t('otraRed.errLimit')
          : e instanceof OtraCuenta ? t('otraRed.errAccountChanged')
            : e instanceof NoCambioRed ? t('otraRed.errSwitch', { network: r.nombre })
              : (e as Error).message === 'sin-guardar' ? t('otraRed.errStorage') : null;
  };
  const guardar = (i: T) => { try { almacen.guardar(i); } catch (e) { throw new Error('sin-guardar', { cause: e }); } };
  /** Decir que no al cambio de red no es decir que no al pago. */
  const ponerEnRed = (red: ClaveRed) => firmarEn(REDES[red]).catch((e: unknown) => { throw rechazo(e) ? new NoCambioRed() : e; });

  /** Aparta el enlace. Un texto = no se puede firmar. */
  const apartar = async (i: T, paso: 'permiso' | 'quema'): Promise<{ no: string } | { adoptar?: Adoptado }> => {
    try {
      const x = await anunciar(i, paso);
      return x ? { adoptar: x.adoptar } : { no: t('otraRed.errService') };
    } catch (e) {
      const codigo = e instanceof ErrorServicio ? e.codigo : '';
      return { no: t(codigo === 'pagado' ? 'otraRed.payAlready' : codigo === 'en-proceso' ? 'otraRed.payInProcess' : 'otraRed.errService') };
    }
  };

  /** Un toque, un turno: en esta pagina y entre pestanas. */
  const conTurno = async (f: () => Promise<void>) => {
    if (ocupado.current) return;
    ocupado.current = true;
    try { if ((await enTurno(async () => { await f(); return true; })) === null) setError(t('otraRed.errBusy')); }
    finally { ocupado.current = false; setFirma(null); setReintentando(false); void refrescarSaldos(); }
  };

  type Antes = () => Promise<string | null>;
  type Envio = {
    red: ClaveRed; monto: { amount: bigint; maxFee: bigint }; destino: string; cuenta: `0x${string}`;
    extra: Omit<T, keyof EnvioGuardado>;
    /** Ultima comprobacion de quien llama; un texto detiene el envio. */
    antes?: Antes;
  };
  const enviar = (p: Envio) => conTurno(() => primerPaso(p));
  const primerPaso = async (p: Envio) => {
    // Nunca en silencio: la persona ya toco el boton.
    const previo = almacen.leer();
    if (enCurso(previo)) { setError(t('otraRed.errBusy')); return; }
    const { red, monto, destino, cuenta } = p;
    setError(null);
    setFirma('preparando');
    setTotal6(monto.amount);
    let base: T | null = null;
    try {
      const [a, b, bloque] = await Promise.all([p.antes?.() ?? null, impedimento(red, destino, monto.amount - monto.maxFee), cliente(REDES[red]).getBlockNumber()]);
      if (a ?? b) { setError(a ?? b); return; }
      // Cambio de red o de monto antes de pagar: lo anterior ya no va.
      if (previo) { await cancelarAnuncio(previo.id); almacen.borrar(); }
      base = {
        ...p.extra, id: nuevoId((p.extra as { cobro?: string }).cobro), destino, red, cuenta,
        amount: monto.amount.toString(), maxFee: monto.maxFee.toString(), paso: 'permiso', desdeBloque: bloque.toString(), creado: Date.now(),
      } as unknown as T;
      const x = await apartar(base, 'permiso');
      if ('no' in x) { base = null; setError(x.no); return; }
      if (x.adoptar) {
        // Esta billetera ya lo habia empezado en otro navegador: es el mismo envio.
        const { paso, ...mismo } = x.adoptar;
        base = { ...base, ...mismo };
        setTotal6(BigInt(mismo.amount));
        if (paso === 'quema') { guardar({ ...base, paso: 'firmando' }); await segundoPaso(p.antes); return; }
      }
      const wallet = await ponerEnRed(red);
      guardar(base);
      await autorizar(REDES[red], wallet, BigInt(base.amount), (_paso, hash) => setFirma(hash ? 'autorizando' : 'permiso'));
      setVisto(base.id);
      guardar({ ...base, paso: 'autorizado' });
    } catch (e) {
      if (rechazo(e) || e instanceof NoCambioRed) { if (base) void cancelarAnuncio(base.id); almacen.borrar(); }
      setError(rechazo(e) ? t('otraRed.notAuthorized') : textoDe(e, red) ?? t('otraRed.errAuthorize'));
      return;
    }
    if (!esCelular()) await segundoPaso(p.antes);
  };

  /**
   * El envio. Tambien sirve para pedir otra vez el MISMO (id, red y monto) cuando no se
   * sabe si el primero salio: `quemar` lo busca antes de firmar y exige el permiso en el
   * monto exacto, asi que si los dos llegaran a la red solo uno puede pasar. Por eso
   * aqui nunca se borra el registro.
   */
  const pagar = (antes?: Antes) => conTurno(() => segundoPaso(antes));
  const segundoPaso = async (antes?: Antes) => {
    const i = almacen.leer();
    if (!i || i.paso === 'permiso' || i.paso === 'llego') return;
    const primero = i.paso === 'autorizado';
    if (conectada?.cuenta.toLowerCase() !== i.cuenta.toLowerCase()) { setError(t('otraRed.errOtherWallet', { account: corta(i.cuenta) })); return; }
    const monto = { amount: BigInt(i.amount), maxFee: BigInt(i.maxFee) };
    setError(null);
    setTotal6(monto.amount);
    setFirma('preparando');
    setReintentando(!primero);
    let ultima = 'preparando' as Firma;
    try {
      // Pudo pasar mucho desde el primer paso: se vuelve a comprobar todo.
      const [a, b] = await Promise.all([antes?.() ?? null, impedimento(i.red, i.destino, monto.amount - monto.maxFee)]);
      if (a ?? b) { setError(a ?? b); return; }
      const x = await apartar(i, 'quema');
      if ('no' in x) { setError(x.no); return; }
      const wallet = await ponerEnRed(i.red);
      const final = await quemar(REDES[i.red], wallet, { ...monto, destino: i.destino, id: i.id }, (paso, hash) => {
        // Se guarda ANTES de la firma; si el navegador no deja, `quemar` se detiene aqui.
        if (paso === 'quema' && !hash) guardar({ ...i, paso: 'firmando', intento: Date.now() });
        if (paso === 'quema' && hash) { try { almacen.guardar({ ...i, paso: 'enviado', tx: hash, intento: Date.now() }); } catch { /* ya salio: se encuentra por el id */ } setReintentando(false); }
        ultima = paso === 'permiso' && hash ? 'autorizando' : paso;
        setFirma(ultima);
      }, { desdeBloque: BigInt(i.desdeBloque) });
      // La billetera pudo reemplazar la transaccion (acelerarla): vale la que entro.
      const actual = almacen.leer();
      if (actual?.id === i.id && actual.paso !== 'llego' && actual.tx !== final) almacen.guardar({ ...i, paso: 'enviado', tx: final, intento: Date.now() });
    } catch (e) {
      const fallo = e instanceof ErrorEnvio && e.codigo === 'envio-fallo';
      // Dijo que no, o no llego a salir: todo queda como estaba.
      if (rechazo(e) || (fallo && primero)) { almacen.guardar(i); if (primero) void anunciar(i, 'permiso').catch(() => {}); }
      // Fallo este: quiza porque el primero ya habia entrado. Se busca.
      else if (fallo) almacen.guardar({ ...i, paso: 'firmando' });
      setError(rechazo(e) ? t(!primero ? 'otraRed.cancelledRetry' : ultima === 'permiso' ? 'otraRed.notAuthorized' : 'otraRed.payCancelled')
        : fallo ? (primero ? t('otraRed.errFailed', { network: REDES[i.red].nombre }) : t('otraRed.errRetryFailed'))
          // En 'firmando' o 'enviado' el pago pudo salir: la pantalla ya dice que se esta buscando.
          : primero && enCurso(almacen.leer()) ? null : textoDe(e, i.red) ?? t('otraRed.errRetry'));
    } finally {
      setSinRastro(false);
    }
  };

  /** Empezar de cero. El servicio solo suelta el enlace si no se habia pedido el pago. */
  const reiniciar = () => {
    const i = almacen.leer();
    if (i) void cancelarAnuncio(i.id);
    setSinRastro(false);
    setError(null);
    almacen.borrar();
  };
  return { firma, total6, error, setError, enviar, pagar, reintentar: pagar, reintentando, porPagar, comprobando, porRevisar, buscar, buscando, sinRastro, reiniciar };
}

class NoCambioRed extends Error {}
