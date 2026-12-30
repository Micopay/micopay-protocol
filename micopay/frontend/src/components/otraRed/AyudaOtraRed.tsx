import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Sheet } from '../ui';

type Tema = 'retiro' | 'recibir' | 'pagar';
/** Titulo y claves de cada explicacion; `pasos` va como lista numerada. */
const TEMAS: Record<Tema, { titulo: string; nombre: string; pasos: string[]; bloques: string[] }> = {
  retiro: { titulo: 'otraRed.option', nombre: 'otraRed.whatIs', pasos: ['how1', 'how2', 'how3'], bloques: ['time', 'cost', 'cancel', 'only'] },
  recibir: { titulo: 'otraRed.linkTab', nombre: 'otraRed.whatIsLink', pasos: ['link1', 'link2', 'link3'], bloques: ['after', 'address'] },
  pagar: { titulo: 'otraRed.payTitle', nombre: 'otraRed.whatIsPay', pasos: [], bloques: ['payHow'] },
};
const QUE: Record<Tema, string> = { retiro: 'what', recibir: 'linkWhat', pagar: 'payWhat' };

/** El "?" junto a cada funcion: explica sin salir de la pantalla ni perder lo escrito. */
export default function AyudaOtraRed({ tema = 'retiro' }: { tema?: Tema }) {
  const { t } = useTranslation();
  const [abierta, setAbierta] = useState(false);
  const { titulo, nombre, pasos, bloques } = TEMAS[tema];
  const h = (clave: string) => t(`otraRed.help.${clave}`);
  return (
    <>
      <button type="button" onClick={() => setAbierta(true)} aria-label={t(nombre)} className="flex min-h-12 min-w-12 items-center justify-center text-verde">
        <span aria-hidden="true" className="material-symbols-outlined">help</span>
      </button>
      {abierta ? (
        <Sheet titulo={t(titulo)} onClose={() => setAbierta(false)}>
          <div className="space-y-4 text-left text-[15px] leading-relaxed">
            <section>
              <h3 className="font-bold">{h('whatTitle')}</h3>
              <p className="text-gris">{h(QUE[tema])}</p>
            </section>
            {pasos.length ? (
              <section>
                <h3 className="font-bold">{h('howTitle')}</h3>
                <ol className="list-decimal space-y-1 pl-5 text-gris">{pasos.map((p) => <li key={p}>{h(p)}</li>)}</ol>
              </section>
            ) : null}
            {bloques.map((b) => (
              <section key={b}>
                <h3 className="font-bold">{h(`${b}Title`)}</h3>
                <p className="text-gris">{h(b)}</p>
              </section>
            ))}
          </div>
        </Sheet>
      ) : null}
    </>
  );
}
