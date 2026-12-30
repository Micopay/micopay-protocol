import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui';
import { REDES, type ClaveRed } from '../../lib/cctp/redes';
import type { EnvioGuardado } from '../../lib/cctp/intencion';
import type { EnvioServicio } from '../../lib/cctp/servicio';
import type { useEnvio, useMonto } from '../../lib/cctp/useEnvio';
import { desconectar, redQueAlcanza } from '../../lib/cctp/billeteraEvm';
import ActivarRed from './ActivarRed';
import ConectarBilletera from './ConectarBilletera';
import { Aviso } from './piezas-base';
import { esCelular } from '../../lib/cctp/walletConnectEvm';
import { comision6, corta, pago6, tengo6 } from './formato';

/* Lo que comparten el retiro y la pagina de pago. */

const DEMORA_MS = 2 * 60_000;

function Fila({ nombre, children }: { nombre: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 text-sm">
      <dt className="text-gris">{nombre}</dt>
      <dd className="num text-right font-bold">{children}</dd>
    </div>
  );
}

/** Conectar, elegir red, ver el costo y aprobar. */
export function Aprobar({ neto6, llegaA, nota, monto: m, envio, onEnviar }: {
  neto6: bigint; llegaA: string; nota?: string;
  monto: ReturnType<typeof useMonto>; envio: Pick<ReturnType<typeof useEnvio>, 'firma'>; onEnviar: () => void;
}) {
  const { t } = useTranslation();
  const { conectada, red, setRed, monto } = m;
  if (!conectada) return <ConectarBilletera />;
  if (envio.firma) {
    return (
      <div className="space-y-4">
        <p role="status" className="rounded-sm border-2 border-tinta bg-verde-suave p-4 font-bold">
          {t(envio.firma === 'permiso' ? 'otraRed.step1' : envio.firma === 'quema' ? 'otraRed.step2' : 'otraRed.preparing', { wallet: conectada.nombre })}
        </p>
        {conectada.app && envio.firma !== 'preparando' && esCelular() ? (
          <a href={conectada.app} className="flex min-h-12 items-center justify-center rounded-sm border-2 border-tinta bg-papel px-4 text-base font-bold">{t('otraRed.openNamed', { wallet: conectada.nombre })}</a>
        ) : null}
      </div>
    );
  }
  // Tiene el USDC, pero la billetera no compartio esa red.
  const porActivar = red === null ? redQueAlcanza(conectada.saldos, neto6) : null;
  return (
    <div className="space-y-4">
      <ConectarBilletera mostrarSaldo={false} />
      <fieldset>
        <legend className="mb-2 text-[13px] font-bold text-gris">{t('otraRed.whichNetwork')}</legend>
        <div className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta bg-papel">
          {(Object.keys(REDES) as ClaveRed[]).map((c) => {
            const saldo = conectada.saldos[c];
            const activa = conectada.redes?.includes(c) ?? true;
            const alcanza = activa && saldo !== undefined && saldo >= neto6;
            return (
              <label key={c} className={`flex min-h-12 items-center gap-3 px-3 ${alcanza ? 'cursor-pointer' : 'opacity-50'}`}>
                <input type="radio" name="red-origen" value={c} checked={red === c} disabled={!alcanza} onChange={() => setRed(c)} className="h-4 w-4 accent-tinta" />
                <span className="flex-1 font-bold">{REDES[c].nombre}</span>
                <span className="num text-right text-[13px] text-gris">
                  {saldo === undefined ? t('otraRed.unread') : saldo > 0n ? `${tengo6(saldo)} USDC` : t('otraRed.insufficient')}
                  {saldo && !activa ? <span className="block">{t('otraRed.notActive')}</span> : null}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {m.falla ? <Aviso>{t('otraRed.errGeneric')}</Aviso> : null}
      {porActivar ? (
        <>
          <p role="alert" className="font-bold">{t('otraRed.activateNetwork', { units: tengo6(conectada.saldos[porActivar]!), network: REDES[porActivar].nombre })}</p>
          <ActivarRed red={porActivar} />
          <Button type="button" block onClick={desconectar}>{t('otraRed.reconnect')}</Button>
        </>
      ) : red === null ? <p role="alert">{t('otraRed.noUsdc', { units: pago6(neto6) })}</p> : null}
      {red && monto ? (
        <>
          <dl className="space-y-2">
            <Fila nombre={t('otraRed.leavesFrom')}>{conectada.nombre} {corta(conectada.cuenta)}</Fila>
            <Fila nombre={t('otraRed.arrivesTo')}>{llegaA}</Fila>
            <Fila nombre={t('otraRed.youSend')}>{pago6(monto.amount)} USDC</Fila>
            <Fila nombre={t('otraRed.sendFee')}>{monto.maxFee === 0n ? t('otraRed.free') : t('otraRed.upTo', { units: comision6(monto.maxFee) })}</Fila>
          </dl>
          {nota ? <p className="text-[13px] text-gris">{nota}</p> : null}
          <Button type="button" block onClick={onEnviar}>{t('otraRed.approveIn', { wallet: conectada.nombre })}</Button>
          <p className="text-[13px] text-gris">{t('otraRed.twoApprovals')}</p>
        </>
      ) : null}
    </div>
  );
}

export function PorRevisar({ e }: { e: Pick<ReturnType<typeof useEnvio>, 'sinRastro' | 'buscando' | 'buscar' | 'reiniciar'> }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      <p role="status">{t(e.sinRastro ? 'otraRed.notFound' : 'otraRed.reviewing')}</p>
      <Button type="button" variant="ghost" block disabled={e.buscando} onClick={() => void e.buscar()}>{t(e.buscando ? 'otraRed.checking' : 'otraRed.reviewAgain')}</Button>
      {e.sinRastro ? <Button type="button" block onClick={e.reiniciar}>{t('otraRed.startOver')}</Button> : null}
    </div>
  );
}

/** El envio ya salio: por donde va, cuanto suele tardar y el enlace para verlo. */
export function EnCamino({ i, envio, texto, llegada, salir, onReiniciar, accion }: {
  i: EnvioGuardado; envio: EnvioServicio | null; texto: string; llegada: string; salir: string;
  onReiniciar: () => void; accion?: ReactNode;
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
  if (estado === 'fallo') {
    const revertida = envio?.detalle === 'revertida';
    return (
      <div className="space-y-4">
        <p role="alert">{revertida ? t('otraRed.errFailed', { network: r.nombre }) : t('otraRed.reviewing')}</p>
        {revertida ? <Button type="button" block onClick={onReiniciar}>{t('otraRed.startOver')}</Button> : verEnvio}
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
      <p className="num font-headline text-3xl font-bold">{tengo6(BigInt(i.amount))} USDC</p>
      <p role="status">{!llego && ahora - i.creado > DEMORA_MS ? t('otraRed.delayed') : texto}</p>
      <ol className="divide-y-2 divide-tinta rounded-sm border-2 border-tinta bg-papel">
        {etapas.map((e) => (
          <li key={e.texto} className={`flex min-h-12 items-center gap-3 px-3 ${e.lista ? 'font-bold' : 'text-gris'}`}>
            <span aria-hidden="true" className="material-symbols-outlined text-verde">{e.lista ? 'check_circle' : 'hourglass_top'}</span>
            {e.texto}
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
