import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { QRCodeSVG } from 'qrcode.react';
import { AmountField, Button } from '../ui';
import { leerCuenta, type CuentaStellar } from '../../lib/cctp/cuentaStellar';
import { aNeto6, armarEnlace, recordarCobro, ultimoCobro } from '../../lib/cctp/enlace';
import { ErrorServicio, consultarCobro, crearCobro, type Cobro, type CobroServicio } from '../../lib/cctp/servicio';
import { ensureTrustline } from '../../services/payment';
import { Aviso } from './piezas-base';
import { tengo6, tengo7 } from './formato';

// Aqui y no en `walletConnectEvm`, para no descargar el codigo de las otras redes.
const EN_CELULAR = /Android|iPhone|iPad/i.test(navigator.userAgent);
/** El menu del telefono. En el APK no existe, y ahi se abre WhatsApp. */
async function compartir(text: string): Promise<void> {
  if (!navigator.share) { window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener'); return; }
  await navigator.share({ text }).catch(() => { /* cerro el menu */ });
}

/** Recibir · "Desde otra red": crear un enlace, compartirlo y ver cuando llega. */
export default function EnlacePago({ cuenta, token, onConvertir }: { cuenta: string; token: string; onConvertir: () => void }) {
  const { t } = useTranslation();
  const [estado, setEstado] = useState<CuentaStellar | null>(null);
  const [monto, setMonto] = useState('');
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
    try { await f(); } catch (e) { setError(e instanceof Error && e.name === 'PaymentError' ? e.message
      : t(e instanceof ErrorServicio && e.codigo === 'sobre-tope' ? 'otraRed.errLinkLimit' : e instanceof ErrorServicio && e.status === 401 ? 'otraRed.errSession' : e instanceof ErrorServicio && e.status === 403 ? 'otraRed.errNotOpen' : 'otraRed.errLink')); } finally { setOcupada(false); }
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
        <p className="text-center text-sm text-gris">{t('otraRed.linkWeTell')}</p>
        {EN_CELULAR ? <Button type="button" block onClick={() => void compartir(t('otraRed.shareText', { units: tengo6(BigInt(cobro.neto6)), link: enlace }))}>{t('otraRed.shareLink')}</Button> : null}
        <Button type="button" variant={EN_CELULAR ? 'ghost' : 'primary'} block onClick={() => void navigator.clipboard.writeText(enlace).then(() => { setCopiado(true); setTimeout(() => setCopiado(false), 2000); }).catch(() => setError(t('otraRed.errCopy')))}>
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
        // El enlace se arma con lo que quedo guardado, y tiene que ser para esta cuenta.
        const s = await crearCobro(neto6!.toString(), token);
        if (!s || s.destino !== cuenta || s.neto6 !== neto6!.toString()) throw new Error('El servicio guardo otra cosa');
        const c: Cobro = { id: s.id, destino: s.destino, neto6: s.neto6, usuario: s.usuario };
        recordarCobro(c);
        setCobro(c);
      })}>
        {t('otraRed.createLink')}
      </Button>
      {error ? <Aviso>{error}</Aviso> : null}
    </div>
  );
}
