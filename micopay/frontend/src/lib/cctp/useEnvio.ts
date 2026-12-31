import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { bytesToHex } from 'viem';
import { REDES, type ClaveRed } from './redes';
import { ErrorEnvio, buscarQuema, calcularQuema, cliente, comisionBps, quemar } from './quema';
import { firmarEn, rechazo, redQueAlcanza, refrescarSaldos, useConectada } from './billeteraEvm';
import { enCurso, type Almacen, type EnvioGuardado } from './intencion';
import { RED_ACTIVA } from './redActiva';
import { consultarCondiciones } from './servicio';
import { corta, tengo6 } from '../../components/otraRed/formato';

/** Despues de esto una firma pedida y sin rastro en la cadena se da por no hecha. */
const SIN_RASTRO_MS = 10 * 60_000;
const OTRA_BUSQUEDA_MS = 10_000;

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

/** Red propuesta (o elegida) y cuanto sale de ella para que lleguen `neto6`. */
export function useMonto(neto6: bigint) {
  const conectada = useConectada();
  const [elegida, setRed] = useState<ClaveRed | null>(null);
  const [bps, setBps] = useState<{ red: ClaveRed; valor: number } | null>(null);
  const [falla, setFalla] = useState(false);
  const red = elegida ?? (conectada && neto6 > 0n ? redQueAlcanza(conectada.saldos, neto6, conectada.redes) : null);
  useEffect(() => {
    if (!red || bps?.red === red) return;
    let vivo = true;
    setFalla(false);
    comisionBps(REDES[red]).then((valor) => { if (vivo) setBps({ red, valor }); }).catch(() => { if (vivo) setFalla(true); });
    return () => { vivo = false; };
  }, [red, bps?.red]);
  const monto = red && bps?.red === red && neto6 > 0n ? calcularQuema(neto6, bps.valor) : null;
  return { conectada, red, setRed, monto, falla };
}

/**
 * Pedir las dos firmas sin perder ni duplicar un envio. Es el unico lugar de la
 * app que llama a `quemar`; lo usan el retiro y la pagina de pago.
 */
export function useEnvio<T extends EnvioGuardado>(almacen: Almacen<T>) {
  const { t } = useTranslation();
  const conectada = useConectada();
  /** null = nada en marcha; en otro caso, lo que se le esta pidiendo a la persona. */
  const [firma, setFirma] = useState<'preparando' | 'permiso' | 'quema' | null>(null);
  const [reintentando, setReintentando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [buscando, setBuscando] = useState(false);
  const [sinRastro, setSinRastro] = useState(false);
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
  // Se repite sola: la quema puede minarse con la pagina ya abierta, y sin su hash nadie la entrega.
  useEffect(() => {
    if (!porRevisar) return;
    let vivo = true;
    let espera: ReturnType<typeof setTimeout>;
    const seguir = async () => { await buscar(); if (vivo) espera = setTimeout(seguir, OTRA_BUSQUEDA_MS); };
    void seguir();
    return () => { vivo = false; clearTimeout(espera); };
  }, [porRevisar, buscar]);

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
          : (e as Error).message === 'sin-guardar' ? t('otraRed.errStorage') : null;
  };
  const guardar = (i: T) => { try { almacen.guardar(i); } catch (e) { throw new Error('sin-guardar', { cause: e }); } };

  type Envio = {
    red: ClaveRed; monto: { amount: bigint; maxFee: bigint }; destino: string; cuenta: `0x${string}`;
    extra: Omit<T, keyof EnvioGuardado>;
    /** Ultima comprobacion de quien llama; un texto detiene el envio. */
    antes?: () => Promise<string | null>;
  };
  const enviar = async (p: Envio) => {
    if (firma) return;
    if ((await enTurno(async () => { await firmarEnvio(p); return true; })) === null) setError(t('otraRed.errBusy'));
  };
  const firmarEnvio = async (p: Envio) => {
    // Nunca en silencio: la persona ya toco el boton.
    if (enCurso(almacen.leer())) { setError(t('otraRed.errBusy')); return; }
    const { red, monto, destino, cuenta } = p;
    const r = REDES[red];
    setError(null);
    setFirma('preparando');
    try {
      const no = (await p.antes?.()) ?? (await impedimento(red, destino, monto.amount - monto.maxFee));
      if (no) { setError(no); return; }
      const desdeBloque = (await cliente(r).getBlockNumber()).toString();
      const base = {
        ...p.extra, id: nuevoId((p.extra as { cobro?: string }).cobro), destino, red, cuenta,
        amount: monto.amount.toString(), maxFee: monto.maxFee.toString(), paso: 'permiso', desdeBloque, creado: Date.now(),
      } as unknown as T;
      const wallet = await firmarEn(r);
      const final = await quemar(r, wallet, { ...monto, destino, id: base.id }, (paso, hash) => {
        // Se guarda ANTES de cada firma; si el navegador no deja, `quemar` se detiene aqui.
        if (paso === 'permiso' && !hash) guardar(base);
        if (paso === 'quema' && !hash) guardar({ ...base, paso: 'firmando' });
        if (paso === 'quema' && hash) try { almacen.guardar({ ...base, paso: 'enviado', tx: hash }); } catch { /* ya salio: se encuentra por el id */ }
        setFirma(paso);
      });
      // La billetera pudo reemplazar la transaccion (acelerarla): vale la que entro.
      const i = almacen.leer();
      if (i?.id === base.id && i.paso === 'enviado' && i.tx !== final) almacen.guardar({ ...i, tx: final });
    } catch (e) {
      if (rechazo(e)) { almacen.borrar(); setError(t('otraRed.cancelled')); }
      else if (e instanceof ErrorEnvio && e.codigo === 'envio-fallo') { almacen.borrar(); setError(t('otraRed.errFailed', { network: r.nombre })); }
      else if (!enCurso(almacen.leer())) { almacen.borrar(); setError(textoDe(e, red) ?? t('otraRed.errGeneric')); }
      // En 'firmando' o 'enviado' no se borra nada: el envio pudo salir.
    } finally {
      setFirma(null);
      void refrescarSaldos();
    }
  };

  /**
   * Pedir otra vez el MISMO envio (id, red y monto) cuando no se sabe si el primero
   * salio o cuando fallo. `quemar` lo busca antes de firmar y deja el permiso en el
   * monto exacto: si los dos llegaran a la red, solo uno puede pasar. Por eso aqui
   * nunca se borra el registro.
   */
  const reintentar = async (antes?: () => Promise<string | null>) => {
    if (firma) return;
    if ((await enTurno(async () => { await firmarOtraVez(antes); return true; })) === null) setError(t('otraRed.errBusy'));
  };
  const firmarOtraVez = async (antes?: () => Promise<string | null>) => {
    const i = almacen.leer();
    if (!i || !enCurso(i) || i.paso === 'llego') return;
    if (conectada?.cuenta.toLowerCase() !== i.cuenta.toLowerCase()) { setError(t('otraRed.errOtherWallet', { account: corta(i.cuenta) })); return; }
    const r = REDES[i.red];
    const monto = { amount: BigInt(i.amount), maxFee: BigInt(i.maxFee) };
    setError(null);
    setFirma('preparando');
    setReintentando(true);
    try {
      const no = (await antes?.()) ?? (await impedimento(i.red, i.destino, monto.amount - monto.maxFee));
      if (no) { setError(no); return; }
      const wallet = await firmarEn(r);
      const final = await quemar(r, wallet, { ...monto, destino: i.destino, id: i.id }, (paso, hash) => {
        if (paso === 'quema' && !hash) guardar({ ...i, paso: 'firmando', intento: Date.now() });
        if (paso === 'quema' && hash) { try { almacen.guardar({ ...i, paso: 'enviado', tx: hash, intento: Date.now() }); } catch { /* se encuentra por el id */ } setReintentando(false); }
        setFirma(paso);
      }, { desdeBloque: BigInt(i.desdeBloque) });
      if (almacen.leer()?.paso !== 'llego') almacen.guardar({ ...i, paso: 'enviado', tx: final, intento: Date.now() });
    } catch (e) {
      const fallo = e instanceof ErrorEnvio && e.codigo === 'envio-fallo';
      // Dijo que no: este intento no existe y todo queda como estaba.
      if (rechazo(e)) almacen.guardar(i);
      // Fallo este: quiza porque el primero ya habia entrado. Se busca.
      if (fallo) almacen.guardar({ ...i, paso: 'firmando' });
      setError(rechazo(e) ? t('otraRed.cancelledRetry') : fallo ? t('otraRed.errRetryFailed') : textoDe(e, i.red) ?? t('otraRed.errRetry'));
    } finally {
      setSinRastro(false);
      setReintentando(false);
      setFirma(null);
      void refrescarSaldos();
    }
  };

  const reiniciar = () => { setSinRastro(false); almacen.borrar(); };
  return { firma, error, setError, enviar, reintentar, reintentando, porRevisar, buscar, buscando, sinRastro, reiniciar };
}
