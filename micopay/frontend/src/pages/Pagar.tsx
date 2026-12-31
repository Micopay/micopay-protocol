import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Logo } from '../components/Logo';
import AyudaOtraRed from '../components/otraRed/AyudaOtraRed';
import ConectarBilletera from '../components/otraRed/ConectarBilletera';
import { Aprobar, EnCamino, FaltaPagar, Firmando, PorRevisar } from '../components/otraRed/piezas';
import { Aviso } from '../components/otraRed/piezas-base';
import { tengo6 } from '../components/otraRed/formato';
import { Button } from '../components/ui';
import { REDES } from '../lib/cctp/redes';
import { leerCuenta } from '../lib/cctp/cuentaStellar';
import { enCurso, pagoDe } from '../lib/cctp/intencion';
import { armarEnlace, enlaceMetaMask, leerEnlace, mismoCobro } from '../lib/cctp/enlace';
import { consultarCobro } from '../lib/cctp/servicio';
import { useEnvio, useMonto } from '../lib/cctp/useEnvio';
import { useSeguimiento } from '../lib/cctp/useSeguimiento';

/** Quien paga un enlace. Publica: sin cuenta ni sesion de MicoPay. */
export default function Pagar() {
  const { t } = useTranslation();
  const [q] = useSearchParams();
  const cobro = useMemo(() => leerEnlace(q), [q]);
  const [estado, setEstado] = useState<'revisando' | 'listo' | 'invalido' | 'sin-red' | 'no-recibe' | 'en-proceso' | 'pagado'>(cobro ? 'revisando' : 'invalido');
  const [intento, setIntento] = useState(0);
  /** El pago en proceso lo empezo esta persona en otro navegador. */
  const [fuiYo, setFuiYo] = useState(false);

  const almacen = pagoDe(cobro?.id ?? '');
  const guardado = almacen.useValor();
  const pago = cobro && guardado?.cobro === cobro.id && enCurso(guardado) ? guardado : null;
  const seguimiento = useSeguimiento(pago, almacen);
  const envio = useEnvio(almacen);
  const neto6 = cobro ? BigInt(cobro.neto6) : 0n;
  const monto = useMonto(neto6);

  // El enlace y el servicio tienen que decir lo mismo, y la cuenta poder recibir.
  useEffect(() => {
    if (!cobro) return;
    let vivo = true;
    setEstado('revisando');
    Promise.all([consultarCobro(cobro.id), leerCuenta(cobro.destino)])
      .then(([s, c]) => { if (vivo) setEstado(!s || !mismoCobro(s, cobro) ? 'invalido' : s.pagado ? 'pagado' : s.enProceso ? 'en-proceso' : c.usdcActivo ? 'listo' : 'no-recibe'); })
      .catch(() => { if (vivo) setEstado('sin-red'); });
    return () => { vivo = false; };
  }, [cobro, intento]);

  // Pudo pagarse en otra app o por otra persona: se pregunta al volver y cada pocos segundos.
  const atento = cobro !== null && !guardado && !envio.firma && (estado === 'listo' || estado === 'en-proceso');
  useEffect(() => {
    if (!atento || !cobro) return;
    let vivo = true;
    const mirar = () => {
      if (document.visibilityState !== 'visible') return;
      void consultarCobro(cobro.id).then((s) => { if (vivo && s) setEstado(s.pagado ? 'pagado' : s.enProceso ? 'en-proceso' : 'listo'); }).catch(() => {});
    };
    const reloj = setInterval(mirar, 5000);
    document.addEventListener('visibilitychange', mirar);
    return () => { vivo = false; clearInterval(reloj); document.removeEventListener('visibilitychange', mirar); };
  }, [atento, cobro]);

  const de = cobro ? `@${cobro.usuario}` : '';
  /** Justo antes de firmar: otra persona pudo pagarlo mientras esta pagina estaba abierta. */
  const antes = async () => {
    const s = await consultarCobro(cobro!.id).catch(() => null);
    if (!s) return t('otraRed.errService');
    if (!s.pagado) return null;
    setEstado('pagado');
    return t('otraRed.payAlready');
  };
  const yaPagado = <p role="status" className="rounded-sm border-2 border-tinta bg-verde-suave p-4 font-bold">{t('otraRed.payAlready')}</p>;
  const contenido = () => {
    if (envio.reintentando || (envio.firma && guardado?.paso === 'autorizado')) return <Firmando {...envio} />;
    // Un pago que ya salio se muestra aunque el servicio no conteste.
    if (pago?.paso === 'enviado' || pago?.paso === 'llego') {
      return (
        <>
          {pago.paso === 'llego' ? (
            <p role="status" className="mb-4 flex items-center gap-2 font-headline text-xl font-bold">
              <span aria-hidden="true" className="material-symbols-outlined text-verde">check_circle</span>
              {t('otraRed.paid', { user: de })}
            </p>
          ) : null}
          <EnCamino conMonto={false} i={pago} envio={seguimiento} llegada={t('otraRed.stagePaid', { user: de })} salir={t('otraRed.payCanLeave')} e={{ ...envio, antes }}
            texto={pago.paso === 'llego' ? t('otraRed.paidText', { user: de }) : t('otraRed.payOnTheWay', { network: REDES[pago.red].nombre, user: de })}
            accion={<p role="alert">{t('otraRed.payBlocked', { user: de })}</p>} />
        </>
      );
    }
    if (!cobro) return <Aviso>{t('otraRed.payInvalid')}</Aviso>;
    // Otra persona lo pago mientras la firma de esta quedo pendiente.
    if (pago && estado === 'pagado') return <div className="space-y-4">{yaPagado}<Aviso>{t('otraRed.payAlreadyPending')}</Aviso></div>;
    if (envio.porRevisar && pago) return <PorRevisar i={pago} e={{ ...envio, antes }} />;
    if (estado === 'invalido') return <Aviso>{t('otraRed.payInvalid')}</Aviso>;
    if (estado === 'revisando') return <p role="status">{t('otraRed.payLoading')}</p>;
    if (estado === 'pagado') return yaPagado;
    if (envio.comprobando) return <p role="status">{t('otraRed.payLoading')}</p>;
    if (envio.porPagar && guardado) return <FaltaPagar i={guardado} onPagar={() => void envio.pagar(antes)} onCambiar={envio.reiniciar} />;
    if (estado === 'en-proceso' && !fuiYo && !envio.firma && !guardado) {
      return (
        <div className="space-y-4">
          <Aviso>{t('otraRed.payInProcess')}</Aviso>
          <p>{t('otraRed.payMine')}</p>
          <Button type="button" variant="ghost" block onClick={() => setFuiYo(true)}>{t('otraRed.payMineBtn')}</Button>
        </div>
      );
    }
    if (estado === 'no-recibe') return <Aviso>{t('otraRed.payBlocked', { user: de })}</Aviso>;
    if (estado === 'sin-red') return <div className="space-y-4"><Aviso>{t('otraRed.payOffline')}</Aviso><Button type="button" block onClick={() => setIntento((n) => n + 1)}>{t('otraRed.retry')}</Button></div>;
    return (
      <div className="space-y-4">
        <Aprobar neto6={neto6} recibe={de} monto={monto} envio={envio}
          conectar={<ConectarBilletera solo enMetaMask={{ abrir: enlaceMetaMask(cobro), copiar: armarEnlace(cobro) }} />}
          onEnviar={() => {
            const { red, conectada, monto: m } = monto;
            if (red && conectada && m) void envio.enviar({ red, monto: m, destino: cobro.destino, cuenta: conectada.cuenta, extra: { cobro: cobro.id }, antes });
          }} />
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-fondo font-body text-tinta">
      <header className="flex items-center border-b-2 border-tinta bg-papel px-6 py-4 pt-[max(1rem,env(safe-area-inset-top))]"><Logo /></header>
      <main className="mx-auto max-w-md space-y-6 px-6 py-6">
        {cobro ? (
          <div>
            <div className="flex items-center justify-between gap-2">
              <h1 className="font-headline text-lg font-bold">{t('otraRed.payHeading', { user: de })}</h1>
              <AyudaOtraRed tema="pagar" />
            </div>
            <p className="num font-headline text-4xl font-bold">{tengo6(neto6)} USDC</p>
          </div>
        ) : null}
        {envio.error && estado !== 'pagado' ? <Aviso>{envio.error}</Aviso> : null}
        {contenido()}
      </main>
    </div>
  );
}
