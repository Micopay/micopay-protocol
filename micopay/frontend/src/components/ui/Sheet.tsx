import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/* Hoja que sube desde abajo (en PC, tarjeta centrada). Atrapa el foco, cierra
   con Escape y devuelve el foco a quien la abrio. */

interface SheetProps { titulo: string; onClose: () => void; children: ReactNode }

const ENFOCABLES = 'button:not([disabled]), a[href], input:not([disabled]), summary';

export default function Sheet({ titulo, onClose, children }: SheetProps) {
  const { t } = useTranslation();
  const id = useId();
  const caja = useRef<HTMLDivElement>(null);
  const cerrar = useRef(onClose);
  cerrar.current = onClose;

  useEffect(() => {
    const previo = document.activeElement as HTMLElement | null;
    caja.current?.focus();
    const tecla = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); cerrar.current(); return; }
      if (e.key !== 'Tab' || !caja.current) return;
      const f = [...caja.current.querySelectorAll<HTMLElement>(ENFOCABLES)];
      const primero = f[0];
      const ultimo = f[f.length - 1];
      if (!primero || !ultimo) return;
      const activo = document.activeElement;
      if (e.shiftKey && (activo === primero || activo === caja.current)) { e.preventDefault(); ultimo.focus(); }
      else if (!e.shiftKey && activo === ultimo) { e.preventDefault(); primero.focus(); }
    };
    document.addEventListener('keydown', tecla);
    return () => { document.removeEventListener('keydown', tecla); previo?.focus(); };
  }, []);

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/50 md:items-center">
      <div
        ref={caja}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        className="w-full max-h-[90vh] max-w-md overflow-y-auto border-t-2 border-tinta bg-papel px-5 pt-4 pb-[max(2rem,calc(env(safe-area-inset-bottom)+1.5rem))] text-tinta outline-none md:rounded-sm md:border-2 md:pb-6 md:shadow-solida"
      >
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 id={id} className="font-headline text-lg font-bold">{titulo}</h2>
          <button type="button" onClick={onClose} aria-label={t('otraRed.close')} className="-mr-2 flex min-h-12 min-w-12 items-center justify-center">
            <span aria-hidden="true" className="material-symbols-outlined">close</span>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
