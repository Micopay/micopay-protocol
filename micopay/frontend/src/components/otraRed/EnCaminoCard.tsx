import { useTranslation } from 'react-i18next';
import { REDES } from '../../lib/cctp/redes';
import { enCurso, retiroPendiente, type Intencion } from '../../lib/cctp/intencion';
import { useSeguimiento } from '../../lib/cctp/useSeguimiento';
import { tengo6 } from './formato';

/** En Inicio: el envio que quedo a medias o ya llego, con el camino de vuelta. */
export default function EnCaminoCard({ cuenta, onVer }: { cuenta: string | null; onVer: (i: Intencion) => void }) {
  const { t } = useTranslation();
  const guardada = retiroPendiente.useValor();
  const i = enCurso(guardada) && guardada!.destino === cuenta ? guardada : null;
  const envio = useSeguimiento(i, retiroPendiente);
  if (!i) return null;
  return (
    <div role="status" className="mb-6 flex items-center gap-3 rounded-sm border-2 border-tinta bg-verde-suave p-3 text-tinta">
      <span aria-hidden="true" className="material-symbols-outlined text-verde">{i.paso === 'llego' ? 'check_circle' : 'hourglass_top'}</span>
      <p className="flex-1 text-sm font-bold">
        {i.paso === 'llego' ? t('otraRed.cardArrived')
          : i.paso === 'firmando' || envio?.estado === 'fallo' || envio?.detalle === 'sin-recibo' ? t('otraRed.cardReview')
            : t('otraRed.cardOnTheWay', { units: tengo6(BigInt(i.amount)), network: REDES[i.red].nombre })}
      </p>
      <button type="button" onClick={() => onVer(i)} className="min-h-12 min-w-12 px-3 font-bold text-verde underline">{t('otraRed.see')}</button>
    </div>
  );
}
