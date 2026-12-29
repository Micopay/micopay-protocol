import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui';
import { REDES } from '../../lib/cctp/redes';
import { buscarBilleteras, conectar, desconectar, rechazo, redConMas, useConectada, useOpciones } from '../../lib/cctp/billeteraEvm';
import { corta, tengo6 } from './formato';

/** Conectar la billetera de origen. Conectada, dice cual es y cuanto tiene. */
export default function ConectarBilletera({ mostrarSaldo = true }: { mostrarSaldo?: boolean }) {
  const { t } = useTranslation();
  const opciones = useOpciones();
  const conectada = useConectada();
  const [ocupada, setOcupada] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { buscarBilleteras(); }, []);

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

  return (
    <div className="space-y-2 text-[13px]">
      <p className="text-gris">{t(opciones.length ? 'otraRed.connectHint' : 'otraRed.noWallet')}</p>
      {opciones.map((o) => (
        <Button key={o.uuid} type="button" variant="ghost" block disabled={ocupada} onClick={() => void elegir(o.uuid)}>
          {/^data:image\//.test(o.icono) ? <img src={o.icono} alt="" className="h-6 w-6" /> : null}
          {ocupada ? t('otraRed.connecting') : t('otraRed.connectWith', { wallet: o.nombre })}
        </Button>
      ))}
      {error ? <p role="alert" className="text-rojo">{error}</p> : null}
    </div>
  );
}
