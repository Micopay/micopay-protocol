import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { bytesToHex } from 'viem';
import { REDES, type ClaveRed } from './redes';
import { ErrorEnvio, buscarQuema, calcularQuema, cliente, comisionBps, quemar } from './quema';
import { firmarEn, rechazo, redQueAlcanza, refrescarSaldos, useConectada } from './billeteraEvm';
import { enCurso, type Almacen, type EnvioGuardado } from './intencion';

/** Despues de esto una firma pedida y sin rastro en la cadena se da por no hecha. */
const SIN_RASTRO_MS = 10 * 60_000;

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
  /** null = nada en marcha; en otro caso, lo que se le esta pidiendo a la persona. */
  const [firma, setFirma] = useState<'preparando' | 'permiso' | 'quema' | null>(null);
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
      else setSinRastro(Date.now() - i.creado > SIN_RASTRO_MS);
    } catch { /* sin red: se puede volver a intentar */ } finally { setBuscando(false); }
  }, [almacen]);
  const porRevisar = guardado?.paso === 'firmando' && firma === null;
  useEffect(() => { if (porRevisar) void buscar(); }, [porRevisar, buscar]);

  const enviar = async (p: {
    red: ClaveRed; monto: { amount: bigint; maxFee: bigint }; destino: string; cuenta: `0x${string}`;
    extra: Omit<T, keyof EnvioGuardado>;
  }) => {
    if (firma) return;
    // Nunca en silencio: la persona ya toco el boton.
    if (enCurso(almacen.leer())) { setError(t('otraRed.errBusy')); return; }
    const { red, monto, destino, cuenta } = p;
    const r = REDES[red];
    setError(null);
    setFirma('preparando');
    try {
      const desdeBloque = (await cliente(r).getBlockNumber()).toString();
      const base = {
        ...p.extra, id: bytesToHex(crypto.getRandomValues(new Uint8Array(16))), destino, red, cuenta,
        amount: monto.amount.toString(), maxFee: monto.maxFee.toString(), paso: 'permiso', desdeBloque, creado: Date.now(),
      } as unknown as T;
      const wallet = await firmarEn(r);
      const final = await quemar(r, wallet, { ...monto, destino, id: base.id }, (paso, hash) => {
        // Se guarda ANTES de cada firma; si el navegador no deja, `quemar` se detiene aqui.
        try {
          if (paso === 'permiso' && !hash) almacen.guardar(base);
          if (paso === 'quema') almacen.guardar(hash ? { ...base, paso: 'enviado', tx: hash } : { ...base, paso: 'firmando' });
        } catch (e) {
          if (!hash) throw new Error('sin-guardar', { cause: e });
        }
        setFirma(paso);
      });
      // La billetera pudo reemplazar la transaccion (acelerarla): vale la que entro.
      const i = almacen.leer();
      if (i?.id === base.id && i.paso === 'enviado' && i.tx !== final) almacen.guardar({ ...i, tx: final });
    } catch (e) {
      const codigo = e instanceof ErrorEnvio ? e.codigo : null;
      if (rechazo(e)) { almacen.borrar(); setError(t('otraRed.cancelled')); }
      else if (codigo === 'envio-fallo') { almacen.borrar(); setError(t('otraRed.errFailed', { network: r.nombre })); }
      else if (!enCurso(almacen.leer())) {
        almacen.borrar();
        setError(codigo === 'sin-gas' ? t('otraRed.errNoGas', { gas: r.gas, network: r.nombre })
          : codigo === 'sin-usdc' ? t('otraRed.errNoUsdc', { network: r.nombre })
            : (e as Error).message === 'sin-guardar' ? t('otraRed.errStorage') : t('otraRed.errGeneric'));
      }
      // En 'firmando' o 'enviado' no se borra nada: el envio pudo salir.
    } finally {
      setFirma(null);
      void refrescarSaldos();
    }
  };

  const reiniciar = () => { setSinRastro(false); almacen.borrar(); };
  return { firma, error, setError, enviar, porRevisar, buscar, buscando, sinRastro, reiniciar };
}
