import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getPublicKey } from '../../lib/keystore';
import { leerCuenta } from '../../lib/cctp/cuentaStellar';
import { tengo7 } from './formato';

/** "Tienes 12.40 USDC" junto a "tu saldo en MicoPay". Si no se puede leer, no dice nada. */
export default function SaldoMicopay() {
  const { t } = useTranslation();
  const [saldo, setSaldo] = useState<bigint | null>(null);
  useEffect(() => {
    let vivo = true;
    void getPublicKey().then((g) => (g ? leerCuenta(g) : null)).then((c) => { if (vivo && c) setSaldo(c.usdc7); }).catch(() => {});
    return () => { vivo = false; };
  }, []);
  return saldo === null ? null : <span className="num text-[13px] text-gris">{t('otraRed.youHave', { units: tengo7(saldo) })}</span>;
}
