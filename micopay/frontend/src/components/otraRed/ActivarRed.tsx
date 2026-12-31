import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { REDES, type ClaveRed } from '../../lib/cctp/redes';
import { IS_TESTNET } from '../../network/profile';

/**
 * Datos para agregar una red a mano. Por WalletConnect la billetera solo comparte
 * las que ya tiene; las de prueba casi nunca vienen puestas, y algunas reales tampoco.
 */
export default function ActivarRed({ red }: { red: ClaveRed }) {
  const { t } = useTranslation();
  const [copiado, setCopiado] = useState<string | null>(null);
  const [falla, setFalla] = useState(false);
  const r = REDES[red];
  const datos: [string, string][] = [
    ['otraRed.netName', r.nombre],
    ['otraRed.netRpc', r.rpc],
    ['otraRed.netId', String(r.chainId)],
    ['otraRed.netSymbol', r.gas],
    ['otraRed.netExplorer', r.explorador],
  ];
  const copiar = (clave: string, valor: string) => {
    setFalla(false);
    void Promise.resolve().then(() => navigator.clipboard.writeText(valor)).then(() => setCopiado(clave)).catch(() => setFalla(true));
  };
  return (
    <div className="rounded-sm border-2 border-tinta bg-papel p-3 text-[13px]" data-testid="activar-red">
      <p className="font-bold">{t('otraRed.addTitle', { network: r.nombre })}</p>
      <p className="mt-1 text-gris">{t(IS_TESTNET ? 'otraRed.addText' : 'otraRed.addTextMain')}</p>
      <dl className="mt-2 divide-y divide-tinta/20">
        {datos.map(([clave, valor]) => (
          <div key={clave} className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <dt className="text-gris">{t(clave)}</dt>
              <dd className="break-all font-bold">{valor}</dd>
            </div>
            <button type="button" onClick={() => copiar(clave, valor)} aria-label={t('otraRed.copyValue', { name: t(clave) })}
              className="min-h-12 shrink-0 px-2 font-bold text-verde underline">{t(copiado === clave ? 'otraRed.copied' : 'otraRed.copy')}</button>
          </div>
        ))}
      </dl>
      {falla ? <p role="alert" className="text-rojo">{t('otraRed.errCopyValue')}</p> : null}
      <p className="mt-2">{t('otraRed.addThen')}</p>
    </div>
  );
}
