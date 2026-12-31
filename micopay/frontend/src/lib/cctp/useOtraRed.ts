import { useEffect, useState } from 'react';
import { EVM_FUNDING_ENABLED } from '../../constants/features';
import { IS_TESTNET } from '../../network/profile';
import { consultarCondiciones } from './servicio';

/**
 * Si a esta cuenta se le ofrece "USDC desde otra red". En testnet, a todas. En
 * mainnet, a las que el servicio acepta como destino: si no contesta no se
 * ofrece, porque un envio a una cuenta que no acepta no se entregaria solo.
 */
export function useOtraRed(cuenta: string | null): boolean {
  const [permitida, setPermitida] = useState<string | null>(null);
  const preguntar = EVM_FUNDING_ENABLED && !IS_TESTNET && cuenta !== null;
  useEffect(() => {
    if (!preguntar) return;
    let vivo = true;
    consultarCondiciones(cuenta!).then((c) => { if (vivo && c?.permitido) setPermitida(cuenta); }).catch(() => {});
    return () => { vivo = false; };
  }, [preguntar, cuenta]);
  return EVM_FUNDING_ENABLED && (IS_TESTNET || (cuenta !== null && permitida === cuenta));
}
