import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getMerchantConfig } from '../services/api';

interface AgentLocationCardProps {
  token: string;
  /** Abre Ajustes en la sección de ubicación, ya editando y pidiendo el GPS. */
  onOpen: () => void;
}

/**
 * Atajo en la bandeja del agente para fijar o actualizar su ubicación sin
 * buscarla en Ajustes. Sin ubicación el agente no aparece en el mapa, así que
 * en ese caso el aviso va en ámbar.
 */
export default function AgentLocationCard({ token, onOpen }: AgentLocationCardProps) {
  const { t } = useTranslation();
  const [hasLocation, setHasLocation] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    getMerchantConfig(token)
      .then((config) => {
        if (!cancelled) setHasLocation(config.latitude != null && config.longitude != null);
      })
      .catch(() => {
        // Sin dato no se afirma nada: el atajo sigue disponible.
        if (!cancelled) setHasLocation(null);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const missing = hasLocation === false;

  return (
    <div
      className={`mb-4 rounded-sm p-4 border flex items-center gap-3 ${
        missing ? 'bg-amber-50 border-amber-200' : 'bg-papel border-slate-200'
      }`}
    >
      <span
        aria-hidden="true"
        className={`material-symbols-outlined ${missing ? 'text-amber-600' : 'text-verde'}`}
      >
        {missing ? 'location_off' : 'location_on'}
      </span>
      <div className="flex-1">
        <p className="text-sm font-bold text-on-surface">{t('inbox.locationTitle')}</p>
        {hasLocation !== null && (
          <p className={`text-xs ${missing ? 'text-amber-900' : 'text-on-surface-variant'}`}>
            {missing ? t('inbox.locationMissing') : t('inbox.locationSet')}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={onOpen}
        className={`min-h-12 px-3 rounded-sm text-xs font-bold ${
          missing ? 'bg-verde text-papel' : 'border border-primary text-verde'
        }`}
      >
        {missing ? t('inbox.locationSetNow') : t('inbox.locationUpdate')}
      </button>
    </div>
  );
}
