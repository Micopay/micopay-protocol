import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ACTIVE_NETWORK, NETWORKS, type StellarNetwork } from '../network/profile';
import { switchNetwork } from '../network/switchNetwork';

/**
 * Selector Testnet / Mainnet (plan de testnet §6.4). Lo ve todo el mundo
 * (decision de Eric, 2026-12-05). Cambiar pide confirmacion y recarga la app:
 * la sesion y las firmas pendientes son de la red que se deja.
 */
export default function NetworkSelector({
  compact = false,
  onSwitch = switchNetwork,
}: {
  compact?: boolean;
  onSwitch?: (target: StellarNetwork) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<StellarNetwork | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = (n: StellarNetwork) => (n === 'PUBLIC' ? t('networkSwitch.mainnet') : t('networkSwitch.testnet'));

  const confirm = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await onSwitch(target);
    } catch {
      setError(t('networkSwitch.error'));
      setBusy(false);
    }
  };

  return (
    <>
      {!compact && (
        <p className="text-xs font-bold uppercase tracking-[0.15em] text-gris mb-3">{t('networkSwitch.title')}</p>
      )}
      <div className="flex gap-2" role="radiogroup" aria-label={t('networkSwitch.title')}>
        {NETWORKS.map((n) => (
          <button
            key={n}
            role="radio"
            aria-checked={n === ACTIVE_NETWORK}
            onClick={() => (n === ACTIVE_NETWORK ? undefined : setTarget(n))}
            className={`flex-1 ${compact ? 'h-9 text-xs' : 'h-11 text-sm'} rounded-sm font-bold border transition-all active:translate-x-[2px] active:translate-y-[2px] ${
              n === ACTIVE_NETWORK
                ? n === 'PUBLIC'
                  ? 'bg-verde text-papel border-transparent'
                  : 'bg-testnet text-papel border-transparent'
                : 'bg-papel text-gris border-linea'
            }`}
          >
            {label(n)}
          </button>
        ))}
      </div>
      {!compact && <p className="mt-3 text-[13px] leading-snug text-gris">{t('networkSwitch.description')}</p>}

      {target && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center px-4">
          <button
            type="button"
            aria-label={t('networkSwitch.cancel')}
            className="absolute inset-0 bg-slate-950/60"
            onClick={() => !busy && setTarget(null)}
          />
          <div role="dialog" aria-modal="true" aria-labelledby="network-switch-title" className="relative w-full max-w-md rounded-sm bg-papel p-6 border-2 border-tinta">
            <h2 id="network-switch-title" className="text-xl font-extrabold text-tinta leading-tight">
              {t('networkSwitch.confirmTitle', { network: label(target) })}
            </h2>
            <p className="mt-3 text-sm text-gris leading-relaxed">
              {target === 'TESTNET' ? t('networkSwitch.confirmToTestnet') : t('networkSwitch.confirmToMainnet')}
            </p>
            <p className="mt-2 text-sm text-gris leading-relaxed">{t('networkSwitch.confirmSession')}</p>
            {error && (
              <p role="alert" className="mt-3 rounded-sm border-2 border-tinta bg-[#FFECEF] px-4 py-3 text-sm text-rojo font-medium">
                {error}
              </p>
            )}
            <div className="mt-5 flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setTarget(null)}
                className="flex-1 h-11 rounded-sm font-bold text-sm border-2 border-tinta bg-papel text-tinta disabled:opacity-50"
              >
                {t('networkSwitch.cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void confirm()}
                className="flex-1 h-11 rounded-sm font-bold text-sm border-2 border-tinta bg-tinta text-papel disabled:opacity-50"
              >
                {busy ? t('networkSwitch.switching') : t('networkSwitch.confirm', { network: label(target) })}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** En testnet, en toda la app (§6.4): que nadie lea una cifra de prueba como dinero real. */
export function TestnetStripe() {
  const { t } = useTranslation();
  return (
    <div role="status" className="bg-testnet text-papel text-xs font-bold text-center py-1 px-4">
      {t('networkSwitch.stripe')}
    </div>
  );
}
