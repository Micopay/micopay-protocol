import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '../ui';
import { REDES } from '../../lib/cctp/redes';
import { buscarBilleteras, conectar, conectarCelular, desconectar, rechazo, recuperarCelular, redConMas, useConectada, useOpciones } from '../../lib/cctp/billeteraEvm';
import { HAY_WALLETCONNECT, SinRedes, esCelular, hayPorRecuperar } from '../../lib/cctp/walletConnectEvm';
import { IS_TESTNET } from '../../network/profile';
import ActivarRed from './ActivarRed';
import { corta, tengo6 } from './formato';
import { Nota } from './piezas-base';

/** Conectar la billetera de origen. Conectada, dice cual es y cuanto tiene. */
export default function ConectarBilletera({ mostrarSaldo = true, enMetaMask, solo = false }: {
  mostrarSaldo?: boolean;
  /** El mismo cobro, para abrirlo dentro de MetaMask. Solo en la pagina de pago: ahi no hace falta sesion. */
  enMetaMask?: { abrir: string; copiar: string };
  /** Dentro del navegador de una billetera, pedir la conexion sin otro toque. */
  solo?: boolean;
}) {
  const { t } = useTranslation();
  const opciones = useOpciones();
  const conectada = useConectada();
  const [ocupada, setOcupada] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** La billetera no tiene ninguna de las redes. */
  const [sinRedes, setSinRedes] = useState(false);
  /** Codigo de WalletConnect mientras se espera la aprobacion. */
  const [enlace, setEnlace] = useState<string | null>(null);
  const intento = useRef(0);
  const [reconectando, setReconectando] = useState(hayPorRecuperar);
  const [enOtraApp, setEnOtraApp] = useState(false);
  const [copiado, setCopiado] = useState(false);
  const pedida = useRef(false);
  useEffect(() => {
    buscarBilleteras();
    // No se queda ahi si la conexion no vuelve.
    const limite = setTimeout(() => setReconectando(false), 12_000);
    void recuperarCelular().finally(() => setReconectando(false));
    return () => clearTimeout(limite);
  }, []);
  const elegir = async (uuid: string) => {
    setOcupada(true);
    setError(null);
    try { await conectar(uuid); } catch (e) {
      setError(t(rechazo(e) ? 'otraRed.cancelled' : 'otraRed.errGeneric'));
    } finally { setOcupada(false); }
  };

  const unica = solo && esCelular() && !conectada ? opciones[0]?.uuid : undefined;
  useEffect(() => {
    if (!unica || pedida.current) return;
    pedida.current = true;
    void elegir(unica);
  });

  if (conectada) {
    const mejor = redConMas(conectada.saldos);
    return (
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <span>
          <span className="block font-bold">{conectada.nombre}</span>
          <span className="num block text-gris">{corta(conectada.cuenta)}</span>
          {mostrarSaldo ? (
            <span className="num block text-gris">
              {conectada.pendientes?.length && !mejor ? t('otraRed.lookingForUsdc') : mejor ? t('otraRed.youHaveIn', { units: tengo6(conectada.saldos[mejor]!), network: REDES[mejor].nombre }) : t('otraRed.emptyWallet')}
            </span>
          ) : null}
        </span>
        <button type="button" onClick={desconectar} aria-label={t('otraRed.changeWallet')} className="min-h-12 shrink-0 px-2 font-bold text-verde underline">{t('otraRed.change')}</button>
      </div>
    );
  }

  const porCelular = async () => {
    const este = ++intento.current;
    const vigente = () => intento.current === este;
    setOcupada(true);
    setError(null);
    setSinRedes(false);
    try { await conectarCelular((uri) => { if (vigente()) setEnlace(uri); }); } catch (e) {
      if (vigente()) {
        setSinRedes(e instanceof SinRedes);
        setError(t(rechazo(e) ? 'otraRed.cancelled' : e instanceof SinRedes ? (IS_TESTNET ? 'otraRed.errNetworks' : 'otraRed.errNetworksMain') : 'otraRed.errConnect'));
      }
    } finally { if (vigente()) { setEnlace(null); setOcupada(false); } }
  };

  if (enlace) {
    return (
      <div className="space-y-3 text-[13px]">
        {esCelular() ? (
          <>
            {/* Directo a MetaMask: `wc:` lo abre la app que el telefono tenga como predeterminada. */}
            <a href={`https://metamask.app.link/wc?uri=${encodeURIComponent(enlace)}`} className="flex min-h-12 items-center justify-center rounded-sm border-2 border-tinta bg-verde px-4 text-base font-bold text-papel">{t('otraRed.openMetaMask')}</a>
            <a href={enlace} className="flex min-h-12 items-center justify-center rounded-sm border-2 border-tinta bg-papel px-4 text-base font-bold">{t('otraRed.openOther')}</a>
          </>
        ) : (
          <>
            <p className="text-gris">{t('otraRed.scanWallet')}</p>
            <div className="flex justify-center rounded-sm border-2 border-tinta bg-papel p-4" data-testid="qr-billetera"><QRCodeSVG value={enlace} size={220} bgColor="transparent" fgColor="#16130f" level="L" /></div>
          </>
        )}
        <p role="status" className="text-base">{t('otraRed.waitingWallet')}</p>
        <button type="button" onClick={() => { intento.current++; setEnlace(null); setOcupada(false); }} className="min-h-12 font-bold text-verde underline">{t('otraRed.back')}</button>
      </div>
    );
  }

  // Ya dentro de una billetera no se manda a otra.
  const directo = enMetaMask && esCelular() && !opciones.length ? enMetaMask : null;
  return (
    <div className="space-y-3 text-sm">
      {reconectando && !ocupada ? <p role="status" className="text-base font-bold">{t('otraRed.reconnecting')}</p> : null}
      {directo ? null : <p className="text-gris">{t(opciones.length || HAY_WALLETCONNECT ? 'otraRed.connectHint' : 'otraRed.noWallet')}</p>}
      {IS_TESTNET ? <Nota><strong className="block">{t('otraRed.testTitle')}</strong>{t('otraRed.testText')}</Nota> : null}
      {directo ? (
        <>
          {enOtraApp ? <p role="status" className="rounded-sm border-2 border-tinta bg-papel p-3 text-base font-bold">{t('otraRed.continueInMetaMask')}</p> : null}
          <a href={directo.abrir} onClick={() => setEnOtraApp(true)} className="flex min-h-12 items-center justify-center rounded-sm border-2 border-tinta bg-naranja px-4 py-3 text-[17px] font-bold text-papel shadow-solida">{t('otraRed.payWithMetaMask')}</a>
          <p className="text-gris">{t('otraRed.noMetaMask')}</p>
        </>
      ) : null}
      {opciones.map((o) => (
        <Button key={o.uuid} type="button" block disabled={ocupada} onClick={() => void elegir(o.uuid)}>
          {/^data:image\//.test(o.icono) ? <img src={o.icono} alt="" className="h-6 w-6" /> : null}
          {ocupada ? t('otraRed.connecting') : t('otraRed.connectWith', { wallet: o.nombre })}
        </Button>
      ))}
      {HAY_WALLETCONNECT ? (
        <Button type="button" variant="ghost" block disabled={ocupada} onClick={() => void porCelular()}>
          {t(ocupada ? 'otraRed.connecting' : directo ? 'otraRed.otherWallet' : esCelular() ? 'otraRed.connectPhone' : 'otraRed.connectQr')}
        </Button>
      ) : null}
      {directo ? (
        <button type="button" onClick={() => void navigator.clipboard.writeText(directo.copiar).then(() => setCopiado(true)).catch(() => setError(t('otraRed.errCopy')))} className="min-h-12 w-full font-bold text-verde underline">
          {t(copiado ? 'otraRed.linkCopied' : 'otraRed.copyForWallet')}
        </button>
      ) : null}
      {error ? <p role="alert" className="text-base text-rojo">{error}</p> : null}
      <p>{t('otraRed.trust')}</p>
      {sinRedes ? <ActivarRed red="base" /> : null}
    </div>
  );
}
