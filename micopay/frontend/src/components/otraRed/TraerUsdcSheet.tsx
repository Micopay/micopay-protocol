import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { bytesToHex } from 'viem';
import { Button, Sheet } from '../ui';
import { REDES, type ClaveRed } from '../../lib/cctp/redes';
import { ErrorEnvio, buscarQuema, calcularQuema, cliente, comisionBps, quemar } from '../../lib/cctp/quema';
import { faltante6, totalEscrow7 } from '../../lib/cctp/calculo';
import { leerCuenta, type CuentaStellar } from '../../lib/cctp/cuentaStellar';
import { borrarIntencion, enCurso, guardarIntencion, leerIntencion, useIntencion, type Intencion } from '../../lib/cctp/intencion';
import { firmarEn, rechazo, redQueAlcanza, refrescarSaldos, useConectada } from '../../lib/cctp/billeteraEvm';
import { useSeguimiento } from '../../lib/cctp/useSeguimiento';
import { ensureTrustline } from '../../services/payment';
import { getActiveTrades, getEscrowAssetRate } from '../../services/api';
import ConectarBilletera from './ConectarBilletera';
import { comision6, corta, pago6, pago7, tengo6, tengo7 } from './formato';

/* La unica hoja que mueve dinero desde otra red. Orden: comprobar todo → pedir
   las firmas → esperar → ofrecer el bloqueo. El bloqueo nunca se dispara solo:
   crear la operacion avisa al agente, y tiene que haber alguien para firmarla. */

/** XLM libre para activar USDC (0.5 de reserva) y pagar el bloqueo. */
const XLM_MINIMO = 1.5;
const DEMORA_MS = 2 * 60_000;
/** Despues de esto una firma pedida y sin rastro en la cadena se da por no hecha. */
const SIN_RASTRO_MS = 10 * 60_000;

export interface TraerUsdcSheetProps {
  /** Lo que la persona reviso en Confirmar; viaja en la intencion para poder retomarlo. */
  retiro: Intencion['retiro'] & { providerFeeMxn: number; platformFeeMxn: number };
  destino: string;
  token: string;
  onClose: () => void;
  /** Crea la operacion y la bloquea: el mismo camino de siempre. */
  onBloquear: () => Promise<boolean>;
  bloqueando: boolean;
  errorBloqueo: string | null;
  onOtroAgente: () => void;
  onCambiarMonto: () => void;
}

interface Revision { cuenta: CuentaStellar; total7: bigint; operacionAbierta: boolean }

function Fila({ nombre, children }: { nombre: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 text-sm">
      <dt className="text-gris">{nombre}</dt>
      <dd className="num text-right font-bold">{children}</dd>
    </div>
  );
}

export default function TraerUsdcSheet(p: TraerUsdcSheetProps) {
  const { t } = useTranslation();
  const { retiro, destino, token } = p;
  const guardada = useIntencion();
  const intencion = guardada?.destino === destino && enCurso(guardada) ? guardada : null;
  const envio = useSeguimiento(intencion);
  const conectada = useConectada();

  const [revision, setRevision] = useState<Revision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [redElegida, setRedElegida] = useState<ClaveRed | null>(null);
  const [bps, setBps] = useState<{ red: ClaveRed; valor: number } | null>(null);
  /** null = nada en marcha; en otro caso, lo que se le esta pidiendo a la persona. */
  const [firma, setFirma] = useState<'preparando' | 'permiso' | 'quema' | null>(null);
  const [activando, setActivando] = useState(false);
  const [buscando, setBuscando] = useState(false);
  const [sinRastro, setSinRastro] = useState(false);
  const [ahora, setAhora] = useState(Date.now());

  const revisar = useCallback(async () => {
    setError(null);
    try {
      const [cuenta, { rate }, abiertas] = await Promise.all([leerCuenta(destino), getEscrowAssetRate('USDC'), getActiveTrades(token)]);
      setRevision({
        cuenta,
        total7: totalEscrow7({ ...retiro, rate }),
        operacionAbierta: abiertas.some((o) => o.seller_id === retiro.merchantId || o.buyer_id === retiro.merchantId),
      });
    } catch {
      setError(t('otraRed.errGeneric'));
    }
  }, [destino, token, retiro.merchantId, retiro.amountMxn, retiro.providerFeeMxn, retiro.platformFeeMxn, t]);

  // Al abrir y otra vez al llegar: tasa, saldo y operaciones pueden haber cambiado.
  useEffect(() => { setRevision(null); void revisar(); }, [revisar, intencion?.paso === 'llego']);

  const falta = revision ? faltante6(revision.total7, revision.cuenta.usdc7) : 0n;
  const propuesta = conectada && falta > 0n ? redQueAlcanza(conectada.saldos, falta) : null;
  const red = redElegida ?? propuesta;

  useEffect(() => {
    if (!red || bps?.red === red) return;
    let vivo = true;
    comisionBps(REDES[red]).then((valor) => { if (vivo) setBps({ red, valor }); }).catch(() => { if (vivo) setError(t('otraRed.errGeneric')); });
    return () => { vivo = false; };
  }, [red, bps?.red, t]);
  const monto = red && bps?.red === red && falta > 0n ? calcularQuema(falta, bps.valor) : null;

  useEffect(() => {
    if (intencion?.paso !== 'enviado') return;
    const reloj = setInterval(() => setAhora(Date.now()), 5000);
    return () => clearInterval(reloj);
  }, [intencion?.paso]);

  /** Firma pedida pero sin hash: se busca en la cadena antes de ofrecer nada. */
  const buscar = useCallback(async () => {
    const i = leerIntencion();
    if (i?.paso !== 'firmando') return;
    setBuscando(true);
    try {
      const tx = await buscarQuema(REDES[i.red], i.cuenta, i.destino, i.id, BigInt(i.desdeBloque));
      if (tx) guardarIntencion({ ...i, paso: 'enviado', tx });
      else setSinRastro(Date.now() - i.creado > SIN_RASTRO_MS);
    } catch { /* sin red: se puede volver a intentar */ } finally { setBuscando(false); }
  }, []);
  const porRevisar = intencion?.paso === 'firmando' && firma === null;
  useEffect(() => { if (porRevisar) void buscar(); }, [porRevisar, buscar]);

  const enviar = async () => {
    if (!red || !monto || !conectada || enCurso(leerIntencion())) return;
    const r = REDES[red];
    setError(null);
    setFirma('preparando');
    const base: Intencion = {
      id: bytesToHex(crypto.getRandomValues(new Uint8Array(16))), destino, red, cuenta: conectada.cuenta,
      amount: monto.amount.toString(), maxFee: monto.maxFee.toString(), paso: 'permiso', desdeBloque: '0', creado: Date.now(), retiro,
    };
    try {
      base.desdeBloque = (await cliente(r).getBlockNumber()).toString();
      const wallet = await firmarEn(r);
      const final = await quemar(r, wallet, { ...monto, destino, id: base.id }, (paso, hash) => {
        // Se guarda ANTES de cada firma; si el navegador no deja, `quemar` se detiene aqui.
        try {
          if (paso === 'permiso' && !hash) guardarIntencion(base);
          if (paso === 'quema') guardarIntencion(hash ? { ...base, paso: 'enviado', tx: hash } : { ...base, paso: 'firmando' });
        } catch (e) {
          if (!hash) throw new Error('sin-guardar', { cause: e });
        }
        setFirma(paso);
      });
      // La billetera pudo reemplazar la transaccion (acelerarla): vale la que entro.
      const i = leerIntencion();
      if (i?.id === base.id && i.paso === 'enviado' && i.tx !== final) guardarIntencion({ ...i, tx: final });
    } catch (e) {
      const paso = leerIntencion()?.paso;
      const codigo = e instanceof ErrorEnvio ? e.codigo : null;
      if (rechazo(e)) { borrarIntencion(); setError(t('otraRed.cancelled')); }
      else if (codigo === 'envio-fallo') { borrarIntencion(); setError(t('otraRed.errFailed', { network: r.nombre })); }
      else if (!enCurso(leerIntencion()) || paso === 'permiso') {
        borrarIntencion();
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

  const activar = async () => {
    setActivando(true);
    setError(null);
    try { await ensureTrustline('USDC'); await revisar(); } catch (e) {
      setError(e instanceof Error ? e.message : t('otraRed.errGeneric'));
    } finally { setActivando(false); }
  };

  const botonActivar = (
    <Button type="button" block disabled={activando} onClick={() => void activar()}>{t(activando ? 'otraRed.loading' : 'otraRed.activate')}</Button>
  );

  const enviado = () => {
    const i = intencion!;
    const r = REDES[i.red];
    const estado = envio?.estado ?? 'esperando';
    if (estado === 'fallo') {
      const revertida = envio?.detalle === 'revertida';
      return (
        <div className="space-y-4">
          <p role="alert">{revertida ? t('otraRed.errFailed', { network: r.nombre }) : t('otraRed.reviewing')}</p>
          {revertida
            ? <Button type="button" block onClick={borrarIntencion}>{t('otraRed.startOver')}</Button>
            : <a className="flex min-h-12 items-center font-bold text-verde underline" href={`${r.explorador}/tx/${i.tx}`} target="_blank" rel="noreferrer">{t('otraRed.seeTx')}</a>}
        </div>
      );
    }
    const etapas = [
      { texto: t('otraRed.stageSent', { network: r.nombre }), lista: true },
      { texto: t('otraRed.stageConfirmed'), lista: ['atestado', 'accion', 'espera', 'llego'].includes(estado) },
      { texto: t('otraRed.stageArrived'), lista: estado === 'llego' },
    ];
    return (
      <div className="space-y-4" data-testid="en-camino">
        <p className="font-headline text-3xl font-bold num">{tengo6(BigInt(i.amount))} USDC</p>
        <p role="status">{ahora - i.creado > DEMORA_MS ? t('otraRed.delayed') : t('otraRed.onTheWayText', { network: r.nombre })}</p>
        <ol className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta">
          {etapas.map((e) => (
            <li key={e.texto} className={`flex min-h-12 items-center gap-3 px-3 ${e.lista ? 'font-bold' : 'text-gris'}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-verde">{e.lista ? 'check_circle' : 'hourglass_top'}</span>
              {e.texto}
            </li>
          ))}
        </ol>
        {estado === 'accion' ? <><p role="alert">{t('otraRed.needsAction')}</p>{botonActivar}</> : null}
        <a className="flex min-h-12 items-center gap-2 font-bold text-verde underline" href={`${r.explorador}/tx/${i.tx}`} target="_blank" rel="noreferrer">
          {t('otraRed.seeTx')}<span aria-hidden="true" className="material-symbols-outlined text-base">open_in_new</span>
        </a>
        {/* Solo cuando el servicio ya tiene el envio guardado. */}
        {envio ? <p className="text-sm text-gris">{t('otraRed.canLeave')}</p> : null}
      </div>
    );
  };

  /** El dinero esta en la cuenta: recien llegado, o porque ya alcanzaba. */
  const bloquear = (r: Revision) => {
    const alcanza = r.cuenta.usdc7 >= r.total7;
    const datos = { units: tengo7(r.cuenta.usdc7), total: pago7(r.total7) };
    return (
      <div className="space-y-4">
        <p role="status" className="flex items-center gap-2 font-headline text-xl font-bold">
          <span aria-hidden="true" className="material-symbols-outlined text-verde">check_circle</span>
          {t(intencion ? 'otraRed.arrived' : 'otraRed.alreadyEnough')}
        </p>
        <p>{t(alcanza ? 'otraRed.arrivedText' : 'otraRed.rateChanged', datos)}</p>
        {p.errorBloqueo ? <p role="alert" className="rounded-sm border-2 border-tinta bg-aviso p-3 text-sm text-aviso-texto">{p.errorBloqueo} {t('otraRed.stillYours')}</p> : null}
        {alcanza ? (
          <Button type="button" block disabled={p.bloqueando} onClick={() => void p.onBloquear().then((ok) => { if (ok) borrarIntencion(); })}>
            {t(p.bloqueando ? 'otraRed.locking' : 'otraRed.lock')}
          </Button>
        ) : <Button type="button" block onClick={() => { borrarIntencion(); p.onCambiarMonto(); }}>{t('otraRed.changeAmount')}</Button>}
        {p.errorBloqueo ? (
          <Button type="button" variant="ghost" block disabled={p.bloqueando} onClick={() => { borrarIntencion(); p.onOtroAgente(); }}>{t('otraRed.otherAgent')}</Button>
        ) : null}
      </div>
    );
  };

  const preparar = (r: Revision) => {
    if (!r.cuenta.existe || r.cuenta.xlmLibre < XLM_MINIMO) return <p role="alert">{t('otraRed.noXlm')}</p>;
    if (r.operacionAbierta) return <p role="alert">{t('otraRed.openTrade')}</p>;
    if (!r.cuenta.usdcActivo) {
      return (
        <div className="space-y-4">
          <div><p className="font-bold">{t('otraRed.activateTitle')}</p><p className="text-gris">{t('otraRed.activateText')}</p></div>
          {botonActivar}
        </div>
      );
    }
    if (falta === 0n) return bloquear(r);
    if (!conectada) return <ConectarBilletera />;
    if (firma) {
      return (
        <p role="status" className="rounded-sm border-2 border-tinta bg-verde-suave p-4 font-bold">
          {t(firma === 'permiso' ? 'otraRed.step1' : firma === 'quema' ? 'otraRed.step2' : 'otraRed.preparing', { wallet: conectada.nombre })}
        </p>
      );
    }
    return (
      <div className="space-y-4">
        <ConectarBilletera mostrarSaldo={false} />
        <fieldset>
          <legend className="mb-2 text-[13px] font-bold text-gris">{t('otraRed.whichNetwork')}</legend>
          <div className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta">
            {(Object.keys(REDES) as ClaveRed[]).map((c) => {
              const saldo = conectada.saldos[c] ?? 0n;
              const alcanza = saldo >= falta;
              return (
                <label key={c} className={`flex min-h-12 items-center gap-3 px-3 ${alcanza ? 'cursor-pointer' : 'opacity-50'}`}>
                  <input type="radio" name="red-origen" value={c} checked={red === c} disabled={!alcanza} onChange={() => setRedElegida(c)} className="h-4 w-4 accent-tinta" />
                  <span className="flex-1 font-bold">{REDES[c].nombre}</span>
                  <span className="num text-[13px] text-gris">{alcanza || saldo > 0n ? `${tengo6(saldo)} USDC` : t('otraRed.insufficient')}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {red === null ? <p role="alert">{t('otraRed.noUsdc', { units: pago6(falta) })}</p> : null}
        {red && monto ? (
          <>
            <dl className="space-y-2">
              <Fila nombre={t('otraRed.leavesFrom')}>{conectada.nombre} {corta(conectada.cuenta)}</Fila>
              <Fila nombre={t('otraRed.arrivesTo')}>{t('otraRed.yourAccount')} {corta(destino)}</Fila>
              <Fila nombre={t('otraRed.youSend')}>{pago6(monto.amount)} USDC</Fila>
              <Fila nombre={t('otraRed.sendFee')}>{monto.maxFee === 0n ? t('otraRed.free') : t('otraRed.upTo', { units: comision6(monto.maxFee) })}</Fila>
            </dl>
            <p className="text-[13px] text-gris">{t('otraRed.marginNote')}</p>
            <Button type="button" block onClick={() => void enviar()}>{t('otraRed.approveIn', { wallet: conectada.nombre })}</Button>
            <p className="text-[13px] text-gris">{t('otraRed.twoApprovals')}</p>
          </>
        ) : null}
      </div>
    );
  };

  const contenido = () => {
    if (intencion?.paso === 'enviado') return enviado();
    if (porRevisar) {
      return (
        <div className="space-y-4">
          <p role="status">{t(sinRastro ? 'otraRed.notFound' : 'otraRed.reviewing')}</p>
          <Button type="button" variant="ghost" block disabled={buscando} onClick={() => void buscar()}>{t(buscando ? 'otraRed.loading' : 'otraRed.reviewAgain')}</Button>
          {sinRastro ? <Button type="button" block onClick={() => { setSinRastro(false); borrarIntencion(); }}>{t('otraRed.startOver')}</Button> : null}
        </div>
      );
    }
    if (!revision) return error ? <Button type="button" block onClick={() => void revisar()}>{t('otraRed.retry')}</Button> : <p role="status">{t('otraRed.loading')}</p>;
    return intencion?.paso === 'llego' ? bloquear(revision) : preparar(revision);
  };

  return (
    <Sheet titulo={t(intencion?.paso === 'enviado' ? 'otraRed.onTheWay' : 'otraRed.title')} onClose={p.onClose}>
      {error ? <p role="alert" className="mb-4 rounded-sm border-2 border-tinta bg-aviso p-3 text-sm text-aviso-texto">{error}</p> : null}
      {contenido()}
    </Sheet>
  );
}
