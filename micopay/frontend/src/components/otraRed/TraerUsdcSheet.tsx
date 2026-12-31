import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Sheet } from '../ui';
import { REDES } from '../../lib/cctp/redes';
import { faltante6, totalEscrow7 } from '../../lib/cctp/calculo';
import { leerCuenta, type CuentaStellar } from '../../lib/cctp/cuentaStellar';
import { enCurso, retiroPendiente, type Intencion } from '../../lib/cctp/intencion';
import { useEnvio, useMonto } from '../../lib/cctp/useEnvio';
import { useSeguimiento } from '../../lib/cctp/useSeguimiento';
import { ensureTrustline } from '../../services/payment';
import { getActiveTrades, getEscrowAssetRate } from '../../services/api';
import { Aprobar, EnCamino, Firmando, PorRevisar } from './piezas';
import { Aviso } from './piezas-base';
import { corta, pago7, tengo7 } from './formato';

/* Traer USDC para un retiro. Orden: comprobar todo → pedir las firmas → esperar
   → ofrecer el bloqueo. El bloqueo nunca se dispara solo: crear la operacion
   avisa al agente, y tiene que haber alguien para firmarla. */

/** XLM libre para activar USDC (0.5 de reserva) y pagar el bloqueo. */
const XLM_MINIMO = 1.5;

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

export default function TraerUsdcSheet(p: TraerUsdcSheetProps) {
  const { t } = useTranslation();
  const { retiro, destino, token } = p;
  const guardada = retiroPendiente.useValor();
  const intencion = guardada?.destino === destino && enCurso(guardada) ? guardada : null;
  const seguimiento = useSeguimiento(intencion, retiroPendiente);
  const envio = useEnvio(retiroPendiente);
  const { setError } = envio;

  const [revision, setRevision] = useState<Revision | null>(null);
  const [activando, setActivando] = useState(false);
  const falta = revision ? faltante6(revision.total7, revision.cuenta.usdc7) : 0n;
  const monto = useMonto(falta);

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
      setError(t('otraRed.errAccount'));
    }
  }, [destino, token, retiro.merchantId, retiro.amountMxn, retiro.providerFeeMxn, retiro.platformFeeMxn, setError, t]);

  // Al abrir y otra vez al llegar: tasa, saldo y operaciones pueden haber cambiado.
  const llego = intencion?.paso === 'llego';
  useEffect(() => { setRevision(null); void revisar(); }, [revisar, llego]);

  const activar = async () => {
    setActivando(true);
    setError(null);
    try { await ensureTrustline('USDC'); await revisar(); } catch (e) {
      setError(e instanceof Error ? e.message : t('otraRed.errGeneric'));
    } finally { setActivando(false); }
  };
  const botonActivar = (
    <Button type="button" block disabled={activando} onClick={() => void activar()}>{t(activando ? 'otraRed.activating' : 'otraRed.activate')}</Button>
  );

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
        {p.errorBloqueo ? <Aviso>{p.errorBloqueo} {t('otraRed.stillYours')}</Aviso> : null}
        {alcanza ? (
          <Button type="button" block disabled={p.bloqueando} onClick={() => void p.onBloquear().then((ok) => { if (ok) retiroPendiente.borrar(); })}>
            {t(p.bloqueando ? 'otraRed.locking' : 'otraRed.lock')}
          </Button>
        ) : <Button type="button" block onClick={() => { retiroPendiente.borrar(); p.onCambiarMonto(); }}>{t('otraRed.changeAmount')}</Button>}
        {p.errorBloqueo ? (
          <Button type="button" variant="ghost" block disabled={p.bloqueando} onClick={() => { retiroPendiente.borrar(); p.onOtroAgente(); }}>{t('otraRed.otherAgent')}</Button>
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
    return (
      <Aprobar
        neto6={falta}
        llegaA={`${t('otraRed.yourAccount')} ${corta(destino)}`}
        nota={t('otraRed.marginNote')}
        monto={monto}
        envio={envio}
        onEnviar={() => {
          const { red, conectada, monto: m } = monto;
          if (red && conectada && m) void envio.enviar({ red, monto: m, destino, cuenta: conectada.cuenta, extra: { retiro } });
        }}
      />
    );
  };

  const contenido = () => {
    if (envio.reintentando) return <Firmando firma={envio.firma} />;
    if (intencion?.paso === 'enviado') {
      return (
        <EnCamino
          i={intencion}
          envio={seguimiento}
          texto={t('otraRed.onTheWayText', { network: REDES[intencion.red].nombre })}
          llegada={t('otraRed.stageArrived')}
          salir={t('otraRed.canLeave')}
          e={envio}
          onDescartar={envio.reiniciar}
          accion={<><p role="alert">{t('otraRed.needsAction')}</p>{botonActivar}</>}
        />
      );
    }
    // Va a la cuenta propia: descartarlo no le paga dos veces a nadie.
    if (envio.porRevisar && intencion) return <PorRevisar i={intencion} e={envio} onDescartar={envio.reiniciar} />;
    if (!revision) return envio.error ? <Button type="button" block onClick={() => void revisar()}>{t('otraRed.retry')}</Button> : <p role="status">{t('otraRed.loading')}</p>;
    return llego ? bloquear(revision) : preparar(revision);
  };

  return (
    <Sheet titulo={t(intencion?.paso === 'enviado' ? 'otraRed.onTheWay' : 'otraRed.title')} onClose={p.onClose}>
      {envio.error ? <div className="mb-4"><Aviso>{envio.error}</Aviso></div> : null}
      {contenido()}
    </Sheet>
  );
}
