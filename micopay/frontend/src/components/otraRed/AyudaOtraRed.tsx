import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sheet } from '../ui';

/** El "?" junto a la opcion: explica sin salir de la pantalla ni perder lo escrito. */
export default function AyudaOtraRed() {
  const { t } = useTranslation();
  const [abierta, setAbierta] = useState(false);
  const bloque = (titulo: string, texto: string) => (
    <section>
      <h3 className="font-bold">{t(titulo)}</h3>
      <p className="text-gris">{t(texto)}</p>
    </section>
  );
  return (
    <>
      <button type="button" onClick={() => setAbierta(true)} aria-label={t('otraRed.whatIs')} className="flex min-h-12 min-w-12 items-center justify-center text-verde">
        <span aria-hidden="true" className="material-symbols-outlined">help</span>
      </button>
      {abierta ? (
        <Sheet titulo={t('otraRed.option')} onClose={() => setAbierta(false)}>
          <div className="space-y-4 text-[15px] leading-relaxed">
            {bloque('otraRed.help.whatTitle', 'otraRed.help.what')}
            <section>
              <h3 className="font-bold">{t('otraRed.help.howTitle')}</h3>
              <ol className="list-decimal space-y-1 pl-5 text-gris">
                <li>{t('otraRed.help.how1')}</li>
                <li>{t('otraRed.help.how2')}</li>
                <li>{t('otraRed.help.how3')}</li>
              </ol>
            </section>
            {bloque('otraRed.help.timeTitle', 'otraRed.help.time')}
            {bloque('otraRed.help.costTitle', 'otraRed.help.cost')}
            {bloque('otraRed.help.cancelTitle', 'otraRed.help.cancel')}
            {bloque('otraRed.help.onlyTitle', 'otraRed.help.only')}
          </div>
        </Sheet>
      ) : null}
    </>
  );
}
