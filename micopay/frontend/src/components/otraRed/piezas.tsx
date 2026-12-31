import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui';
import { REDES, type ClaveRed } from '../../lib/cctp/redes';
import type { EnvioGuardado } from '../../lib/cctp/intencion';
import type { EnvioServicio } from '../../lib/cctp/servicio';
import type { useEnvio, useMonto } from '../../lib/cctp/useEnvio';
import { desconectar, redQueAlcanza, useConectada } from '../../lib/cctp/billeteraEvm';
import ActivarRed from './ActivarRed';
import ConectarBilletera from './ConectarBilletera';
import { Aviso } from './piezas-base';
import { esCelular } from '../../lib/cctp/walletConnectEvm';
import { comision6, exacto6, pago6, tengo6 } from './formato';

/* Lo que comparten el retiro y la pagina de pago. */

const DEMORA_MS = 2 * 60_000;
/** Para entonces una firma pendiente ya no deberia entrar. */
const DESCARTAR_MS = 60 * 60_000;

type EnvioEnMarcha = Pick<ReturnType<typeof useEnvio>, 'firma' | 'total6'>;
/** Pagarle a alguien, o traer el dinero a la cuenta propia. */
export type Tipo = 'pagar' | 'traer';

/** Lo que hay que aprobar ahora mismo en la billetera. */
export function Firmando({ firma, total6, tipo = 'pagar' }: EnvioEnMarcha & { tipo?: Tipo }) {
  const { t } = useTranslation();
  const conectada = useConectada();
  // Se desconecto a media firma: que se sepa que sigue en marcha.
  if (!conectada) return <p role="status">{t('otraRed.reviewing')}</p>;
  const datos = { wallet: conectada.nombre, total: exacto6(total6 ?? 0n) };
  const [titulo, texto] = firma === 'permiso' ? [t('otraRed.step1', datos), t(`otraRed.step1Text.${tipo}`, datos)]
    : firma === 'autorizando' ? [t('otraRed.authorizing'), t(`otraRed.authorizingText.${tipo}`)]
      : firma === 'quema' ? [t(`otraRed.step2.${tipo}`, datos), t('otraRed.step2Text', datos)]
        : [t('otraRed.preparing'), ''];
  // Por WalletConnect la billetera es otra app: hay que regresar.
  const regreso = conectada.redes && esCelular() ? (firma === 'permiso' ? t('otraRed.comeBack') : firma === 'quema' ? t('otraRed.comeBackPay') : null) : null;
  return (
    <div className="space-y-4">
      <div role="status" className="space-y-1 rounded-sm border-2 border-tinta bg-papel p-4">
        <p className="font-headline text-lg font-bold">{titulo}</p>
        {texto ? <p>{texto}</p> : null}
        {regreso ? <p className="font-bold">{regreso}</p> : null}
      </div>
      {conectada.app && (firma === 'permiso' || firma === 'quema') && esCelular() ? (
        <a href={conectada.app} className="flex min-h-12 items-center justify-center rounded-sm border-2 border-tinta bg-papel px-4 text-base font-bold">{t('otraRed.openNamed', { wallet: conectada.nombre })}</a>
      ) : null}
    </div>
  );
}

/** Entre los dos pasos. Es donde la persona cree que ya pago. */
export function FaltaPagar({ i, tipo = 'pagar', onPagar, onCambiar }: { i: EnvioGuardado; tipo?: Tipo; onPagar: () => void; onCambiar: () => void }) {
  const { t } = useTranslation();
  const conectada = useConectada();
  const total = exacto6(BigInt(i.amount));
  return (
    <div className="space-y-4" data-testid="falta-pagar">
      <div role="alert" className="space-y-1 rounded-sm border-2 border-tinta bg-aviso p-4 text-aviso-texto">
        <p className="font-headline text-xl font-bold">{t(`otraRed.missing.${tipo}`)}</p>
        <p>{t('otraRed.missingText')}</p>
      </div>
      {conectada ? <Button type="button" block onClick={onPagar}>{t(`otraRed.payNow.${tipo}`, { total })}</Button> : <ConectarBilletera />}
      <button type="button" onClick={onCambiar} className="min-h-12 font-bold text-verde underline">{t('otraRed.startOver')}</button>
    </div>
  );
}

/** Conectar, ver cuanto sale y de que red, y empezar. */
export function Aprobar({ neto6, recibe, nota, tipo = 'pagar', monto: m, envio, onEnviar, conectar }: {
  neto6: bigint; recibe: string; nota?: string; tipo?: Tipo;
  monto: ReturnType<typeof useMonto>; envio: EnvioEnMarcha; onEnviar: () => void; conectar?: ReactNode;
}) {
  const { t } = useTranslation();
  const [eligiendo, setEligiendo] = useState(false);
  const { conectada, red, setRed, monto } = m;
  if (!conectada) return conectar ?? <ConectarBilletera />;
  if (envio.firma) return <Firmando {...envio} tipo={tipo} />;
  if (m.buscando || (red && !monto && !m.falla)) return <div className="space-y-4"><ConectarBilletera mostrarSaldo={false} /><p role="status">{t('otraRed.lookingForUsdc')}</p></div>;
  // Tiene el USDC, pero la billetera no compartio esa red.
  const porActivar = red === null ? redQueAlcanza(conectada.saldos, neto6) : null;
  const sinGas = red !== null && conectada.gas?.[red] === false;
  const sinLeer = Object.keys(REDES).some((c) => conectada.saldos[c as ClaveRed] === undefined);
  const redes = (
    <fieldset>
      <legend className="mb-2 font-bold">{t('otraRed.whichNetwork')}</legend>
      <div className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta bg-papel">
        {(Object.keys(REDES) as ClaveRed[]).map((c) => {
          const saldo = conectada.saldos[c];
          const activa = conectada.redes?.includes(c) ?? true;
          const alcanza = activa && saldo !== undefined && saldo >= neto6;
          return (
            <label key={c} className={`flex min-h-12 items-center gap-3 px-3 ${alcanza ? 'cursor-pointer' : 'text-gris'}`}>
              <input type="radio" name="red-origen" value={c} checked={red === c} disabled={!alcanza} onChange={() => { setRed(c); setEligiendo(false); }} className="h-4 w-4 accent-tinta" />
              <span className="flex-1 font-bold">{REDES[c].nombre}</span>
              <span className="num text-right text-sm text-gris">
                {saldo === undefined ? t('otraRed.unread') : saldo > 0n ? `${tengo6(saldo)} USDC` : t('otraRed.insufficient')}
                {saldo && !activa ? <span className="block">{t('otraRed.notActive')}</span> : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
  return (
    <div className="space-y-4">
      <ConectarBilletera mostrarSaldo={false} />
      {m.falla ? <><Aviso>{t('otraRed.errFee')}</Aviso><Button type="button" block onClick={m.reintentar}>{t('otraRed.retry')}</Button></> : null}
      {porActivar && !m.falla ? (
        <>
          <p role="alert" className="font-bold">{t('otraRed.activateNetwork', { units: tengo6(conectada.saldos[porActivar]!), network: REDES[porActivar].nombre })}</p>
          <ActivarRed red={porActivar} />
          <Button type="button" block onClick={desconectar}>{t('otraRed.reconnect')}</Button>
        </>
      ) : null}
      {red === null && !porActivar && !m.falla ? (
        <>
          <p role="alert">{t(sinLeer ? 'otraRed.noUsdcUnread' : 'otraRed.noUsdc', { units: pago6(neto6) })}</p>
          {sinLeer ? redes : null}
          <Button type="button" variant="ghost" block onClick={desconectar}>{t('otraRed.otherWallet')}</Button>
        </>
      ) : null}
      {red && monto ? (
        <>
          <dl className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta bg-papel">
            <div className="p-3">
              <dt className="text-sm text-gris">{t(`otraRed.youPay.${tipo}`)}</dt>
              <dd>
                <span className="num block font-headline text-2xl font-bold">{exacto6(monto.amount)} USDC</span>
                <span className="flex items-center justify-between gap-2">
                  {t('otraRed.fromNetwork', { network: REDES[red].nombre })}
                  <button type="button" onClick={() => setEligiendo(!eligiendo)} aria-expanded={eligiendo} aria-label={t('otraRed.changeNetwork')} className="min-h-12 min-w-12 px-2 font-bold text-verde underline">{t('otraRed.change')}</button>
                </span>
              </dd>
            </div>
            <div className="p-3">
              <dt className="text-sm text-gris">{t(`otraRed.gets.${tipo}`, { user: recibe })}</dt>
              <dd className="num font-bold">{exacto6(monto.amount - monto.maxFee)} USDC</dd>
              {monto.maxFee > 0n ? <dd className="text-sm text-gris">{t('otraRed.feeUpTo', { units: comision6(monto.maxFee) })}</dd> : null}
            </div>
          </dl>
          {eligiendo ? redes : null}
          {nota ? <p className="text-sm text-gris">{nota}</p> : null}
          {sinGas ? <Aviso>{t('otraRed.errNoGas', { gas: REDES[red].gas, network: REDES[red].nombre })}</Aviso> : (
            <>
              <div>
                <p>{t('otraRed.twoSteps', { wallet: conectada.nombre })}</p>
                <ol className="list-decimal pl-5 font-bold"><li>{t('otraRed.twoSteps1')}</li><li>{t(`otraRed.twoSteps2.${tipo}`)}</li></ol>
              </div>
              <Button type="button" block onClick={onEnviar}>{t('otraRed.continue')}</Button>
            </>
          )}
        </>
      ) : null}
    </div>
  );
}

type Reintento = Pick<ReturnType<typeof useEnvio>, 'reintentar'> & { antes?: () => Promise<string | null> };

/** Volver a pedir el mismo envio, desde la misma billetera. */
function Reintentar({ i, e }: { i: EnvioGuardado; e: Reintento }) {
  const { t } = useTranslation();
  const conectada = useConectada();
  return (
    <div className="space-y-4">
      <p>{t('otraRed.retryText', { network: REDES[i.red].nombre, units: tengo6(BigInt(i.amount)) })}</p>
      <ConectarBilletera mostrarSaldo={false} />
      {conectada ? <Button type="button" block onClick={() => void e.reintentar(e.antes)}>{t('otraRed.retrySend')}</Button> : null}
    </div>
  );
}

/** `onDescartar`: solo en envios a la cuenta propia, donde no se le paga dos veces a nadie. */
function Descartar({ ya, i, onDescartar }: { ya: boolean; i: EnvioGuardado; onDescartar?: () => void }) {
  const { t } = useTranslation();
  if (!onDescartar || !(ya || Date.now() - (i.intento ?? i.creado) > DESCARTAR_MS)) return null;
  return <Button type="button" variant="ghost" block onClick={onDescartar}>{t('otraRed.discard')}</Button>;
}

/** Se pidio la firma y no hay rastro. */
export function PorRevisar({ i, e, onDescartar }: {
  i: EnvioGuardado; e: Pick<ReturnType<typeof useEnvio>, 'sinRastro' | 'buscando' | 'buscar'> & Reintento; onDescartar?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      <p role="status">{t(e.sinRastro ? 'otraRed.notFound' : 'otraRed.reviewing')}</p>
      <Button type="button" variant="ghost" block disabled={e.buscando} onClick={() => void e.buscar()}>{t(e.buscando ? 'otraRed.checking' : 'otraRed.reviewAgain')}</Button>
      {e.sinRastro ? <Reintentar i={i} e={e} /> : null}
      {e.sinRastro ? <Descartar ya={false} i={i} onDescartar={onDescartar} /> : null}
    </div>
  );
}

/** El envio ya salio: por donde va, cuanto suele tardar y el enlace para verlo. */
export function EnCamino({ conMonto = true, i, envio, texto, llegada, salir, e, accion, onDescartar }: {
  /** La pagina de pago ya lo muestra arriba. */
  conMonto?: boolean;
  i: EnvioGuardado; envio: EnvioServicio | null; texto: string; llegada: string; salir: string;
  e: Reintento; accion?: ReactNode; onDescartar?: () => void;
}) {
  const { t } = useTranslation();
  const [ahora, setAhora] = useState(Date.now());
  useEffect(() => { const reloj = setInterval(() => setAhora(Date.now()), 5000); return () => clearInterval(reloj); }, []);
  const r = REDES[i.red];
  const estado = envio?.estado ?? 'esperando';
  const verEnvio = (
    <a className="flex min-h-12 items-center gap-2 font-bold text-verde underline" href={`${r.explorador}/tx/${i.tx}`} target="_blank" rel="noreferrer">
      {t('otraRed.seeTx')}<span aria-hidden="true" className="material-symbols-outlined text-base">open_in_new</span>
    </a>
  );
  // Fallo, o lleva mucho sin aparecer en su red: el mismo envio se puede pedir otra vez.
  if (i.paso !== 'llego' && (estado === 'fallo' || (estado === 'esperando' && envio?.detalle === 'sin-recibo'))) {
    return (
      <div className="space-y-4">
        <p role="alert">{envio?.detalle === 'revertida' ? t('otraRed.errFailed', { network: r.nombre }) : t('otraRed.notFound')}</p>
        {verEnvio}
        <Reintentar i={i} e={e} />
        <Descartar ya={envio?.detalle === 'revertida'} i={i} onDescartar={onDescartar} />
      </div>
    );
  }
  // La app puede saber de la llegada antes que el servicio, y ya no preguntarle mas.
  const llego = estado === 'llego' || i.paso === 'llego';
  const etapas = [
    { texto: t('otraRed.stageSent', { network: r.nombre }), lista: true },
    { texto: t('otraRed.stageConfirmed'), lista: llego || ['atestado', 'accion', 'espera'].includes(estado) },
    { texto: llegada, lista: llego },
  ];
  return (
    <div className="space-y-4" data-testid="en-camino">
      {conMonto ? <p className="num font-headline text-3xl font-bold">{tengo6(BigInt(i.amount))} USDC</p> : null}
      <p role="status">{!llego && ahora - (i.intento ?? i.creado) > DEMORA_MS ? t('otraRed.delayed') : llego || envio ? texto : t('otraRed.dontClose')}</p>
      <ol className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta bg-papel">
        {etapas.map((x) => (
          <li key={x.texto} className={`flex min-h-12 items-center gap-3 px-3 ${x.lista ? 'font-bold' : 'text-gris'}`}>
            <span aria-hidden="true" className="material-symbols-outlined text-verde">{x.lista ? 'check_circle' : 'hourglass_top'}</span>
            {x.texto}
          </li>
        ))}
      </ol>
      {estado === 'accion' ? accion : null}
      {verEnvio}
      {/* Solo cuando el servicio ya tiene el envio guardado. */}
      {envio ? <p className="text-sm text-gris">{salir}</p> : null}
    </div>
  );
}
