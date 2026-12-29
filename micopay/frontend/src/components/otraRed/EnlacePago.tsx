import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { AmountField, Button } from '../ui';
import { leerCuenta, type CuentaStellar } from '../../lib/cctp/cuentaStellar';
import { aNeto6, armarEnlace, recordarCobro, ultimoCobro } from '../../lib/cctp/enlace';
import { consultarCobro, registrarCobro, type Cobro, type CobroServicio } from '../../lib/cctp/servicio';
import { ensureTrustline } from '../../services/payment';
import { Aviso } from './piezas-base';
import { tengo6, tengo7 } from './formato';

/** Recibir · "Desde otra red": crear un enlace, compartirlo y ver cuando llega. */
export default function EnlacePago({ cuenta, usuario, onConvertir }: { cuenta: string; usuario: string; onConvertir: () => void }) {
  const { t } = useTranslation();
  const [estado, setEstado] = useState<CuentaStellar | null>(null);
  const [monto, setMonto] = useState('20');
  const [cobro, setCobro] = useState<Cobro | null>(() => ultimoCobro(cuenta));
  const [servidor, setServidor] = useState<CobroServicio | null>(null);
  const [ocupada, setOcupada] = useState(false);
  const [copiado, setCopiado] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    leerCuenta(cuenta).then((c) => { if (vivo) setEstado(c); }).catch(() => { if (vivo) setError(t('otraRed.errAccount')); });
    return () => { vivo = false; };
  }, [cuenta, t]);

  useEffect(() => {
    if (!cobro) { setServidor(null); return; }
    let vivo = true;
    const preguntar = () => consultarCobro(cobro.id).then((c) => { if (vivo) setServidor(c); }).catch(() => {});
    void preguntar();
    const reloj = setInterval(() => void preguntar(), 4000);
    return () => { vivo = false; clearInterval(reloj); };
  }, [cobro]);

  const hacer = async (f: () => Promise<void>) => {
    setOcupada(true);
    setError(null);
    try { await f(); } catch (e) { setError(e instanceof Error && e.name === 'PaymentError' ? e.message : t('otraRed.errLink')); } finally { setOcupada(false); }
  };

  if (!estado) return error ? <Aviso>{error}</Aviso> : <p role="status">{t('otraRed.loading')}</p>;
  // Sin cuenta o sin USDC activado el dinero no podria llegar: primero eso.
  if (!estado.existe) return <Aviso>{t('otraRed.noXlm')}</Aviso>;
  if (!estado.usdcActivo) {
    return (
      <div className="space-y-4">
        <div><p className="font-bold">{t('otraRed.activateTitle')}</p><p className="text-gris">{t('otraRed.activateText')}</p></div>
        <Button type="button" block disabled={ocupada} onClick={() => void hacer(async () => { await ensureTrustline('USDC'); setEstado(await leerCuenta(cuenta)); })}>
          {t(ocupada ? 'otraRed.activating' : 'otraRed.activate')}
        </Button>
        {error ? <Aviso>{error}</Aviso> : null}
      </div>
    );
  }

  if (cobro) {
    const llegaron = servidor?.pagos.filter((p) => p.estado === 'llego') ?? [];
    const total7 = llegaron.reduce((s, p) => s + BigInt(p.neto7 ?? 0), 0n);
    const otro = () => { recordarCobro(null); setCobro(null); };
    if (llegaron.length) {
      return (
        <div className="space-y-4" data-testid="cobro-recibido">
          <p role="status" className="flex items-center gap-2 font-headline text-2xl font-bold">
            <span aria-hidden="true" className="material-symbols-outlined text-verde">check_circle</span>
            {t('otraRed.received', { units: tengo7(total7) })}
          </p>
          <p className="text-gris">{t('otraRed.receivedText')}</p>
          <Button type="button" block onClick={otro}>{t('otraRed.done')}</Button>
          <Button type="button" variant="ghost" block onClick={() => { otro(); onConvertir(); }}>{t('otraRed.toCash')}</Button>
        </div>
      );
    }
    const enlace = armarEnlace(cobro);
    return (
      <div className="space-y-4">
        <p className="num text-center font-headline text-3xl font-bold">{tengo6(BigInt(cobro.neto6))} USDC</p>
        <div className="flex justify-center rounded-sm border-2 border-tinta bg-papel p-5"><QRCodeSVG value={enlace} size={200} bgColor="transparent" fgColor="#16130f" level="M" /></div>
        <p role="status" className="text-center text-sm">{t(servidor?.pagos.length ? 'otraRed.linkOnTheWay' : 'otraRed.linkWaiting')}</p>
        <Button type="button" block onClick={() => void navigator.clipboard.writeText(enlace).then(() => { setCopiado(true); setTimeout(() => setCopiado(false), 2000); }).catch(() => setError(t('otraRed.errCopy')))}>
          {t(copiado ? 'otraRed.linkCopied' : 'otraRed.copyLink')}
        </Button>
        <p className="select-all break-all text-[12px] text-gris">{enlace}</p>
        {error ? <Aviso>{error}</Aviso> : null}
        <Button type="button" variant="ghost" block onClick={otro}>{t('otraRed.newLink')}</Button>
      </div>
    );
  }

  const neto6 = aNeto6(monto);
  return (
    <div className="space-y-4">
      <p>{t('otraRed.linkIntro')}</p>
      <AmountField id="monto-enlace" divisa="USDC" etiqueta={t('otraRed.linkAmount')} value={monto} onChange={(e) => setMonto(e.target.value)}
        error={monto !== '' && neto6 === null ? t('otraRed.linkAmountError') : undefined} />
      <Button type="button" block disabled={ocupada || neto6 === null} onClick={() => void hacer(async () => {
        const azar = crypto.getRandomValues(new Uint8Array(16));
        const c: Cobro = { id: `0x${[...azar].map((b) => b.toString(16).padStart(2, '0')).join('')}`, destino: cuenta, neto6: neto6!.toString(), usuario };
        await registrarCobro(c);
        recordarCobro(c);
        setCobro(c);
      })}>
        {t('otraRed.createLink')}
      </Button>
      {error ? <Aviso>{error}</Aviso> : null}
    </div>
  );
}
