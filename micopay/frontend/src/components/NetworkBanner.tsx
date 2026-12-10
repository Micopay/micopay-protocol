import i18n from '../i18n';
import { IS_PUBLIC } from '../network/profile';

const tr = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);


/** Siempre visible en la web: firmar en la red equivocada es el error que importa aqui. */
export default function NetworkBanner() {
  return (
    <div role="status" className="bg-tinta text-papel text-xs font-bold text-center py-1 px-4">
      {IS_PUBLIC ? tr('networkBanner.mainnet') : tr('networkBanner.testnet')}
    </div>
  );
}
