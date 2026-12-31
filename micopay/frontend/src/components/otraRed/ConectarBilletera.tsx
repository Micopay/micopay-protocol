import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '../ui';
import { REDES } from '../../lib/cctp/redes';
import { buscarBilleteras, conectar, conectarCelular, desconectar, rechazo, recuperarCelular, redConMas, useConectada, useOpciones } from '../../lib/cctp/billeteraEvm';
import { HAY_WALLETCONNECT, SinRedes, esCelular } from '../../lib/cctp/walletConnectEvm';
import { IS_TESTNET } from '../../network/profile';
import ActivarRed from './ActivarRed';
import { corta, tengo6 } from './formato';
import { Nota } from './piezas-base';

/** Conectar la billetera de origen. Conectada, dice cual es y cuanto tiene. */
export default function ConectarBilletera({ mostrarSaldo = true }: { mostrarSaldo?: boolean }) {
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
  useEffect(() => { buscarBilleteras(); void recuperarCelular(); }, []);

  if (conectada) {
    const mejor = redConMas(conectada.saldos);
    return (
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <span>
          <span className="block font-bold">{conectada.nombre}</span>
          <span className="num block text-gris">{corta(conectada.cuenta)}</span>
          {mostrarSaldo ? (
            <span className="num block text-gris">
              {mejor ? t('otraRed.youHaveIn', { units: tengo6(conectada.saldos[mejor]!), network: REDES[mejor].nombre }) : t('otraRed.emptyWallet')}
            </span>
          ) : null}
        </span>
        <button type="button" onClick={desconectar} aria-label={t('otraRed.changeWallet')} className="min-h-12 shrink-0 px-2 font-bold text-verde underline">{t('otraRed.change')}</button>
      </div>
    );
  }

  const elegir = async (uuid: string) => {
    setOcupada(true);
    setError(null);
    try { await conectar(uuid); } catch (e) {
      setError(t(rechazo(e) ? 'otraRed.cancelled' : 'otraRed.errGeneric'));
    } finally { setOcupada(false); }
  };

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
        <p role="status" className="text-gris">{t('otraRed.waitingWallet')}</p>
        <button type="button" onClick={() => { intento.current++; setEnlace(null); setOcupada(false); }} className="min-h-12 font-bold text-verde underline">{t('otraRed.back')}</button>
      </div>
    );
  }

  return (
    <div className="space-y-2 text-[13px]">
      <p className="text-gris">{t(opciones.length || HAY_WALLETCONNECT ? 'otraRed.connectHint' : 'otraRed.noWallet')}</p>
      <div className="rounded-sm border-2 border-tinta bg-verde-suave p-3">
        <p className="font-bold">{t('otraRed.trustTitle')}</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>{t('otraRed.trust1')}</li>
          <li>{t('otraRed.trust2')}</li>
          <li>{t('otraRed.trust3')}</li>
        </ul>
      </div>
      {IS_TESTNET ? <Nota><strong className="block">{t('otraRed.testTitle')}</strong>{t('otraRed.testText')}</Nota> : null}
      {opciones.map((o) => (
        <Button key={o.uuid} type="button" variant="ghost" block disabled={ocupada} onClick={() => void elegir(o.uuid)}>
          {/^data:image\//.test(o.icono) ? <img src={o.icono} alt="" className="h-6 w-6" /> : null}
          {ocupada ? t('otraRed.connecting') : t('otraRed.connectWith', { wallet: o.nombre })}
        </Button>
      ))}
      {HAY_WALLETCONNECT ? (
        <Button type="button" variant="ghost" block disabled={ocupada} onClick={() => void porCelular()}>
          {t(ocupada ? 'otraRed.connecting' : esCelular() ? 'otraRed.connectPhone' : 'otraRed.connectQr')}
        </Button>
      ) : null}
      {error ? <p role="alert" className="text-rojo">{error}</p> : null}
      {sinRedes ? <ActivarRed red="base" /> : null}
    </div>
  );
}
