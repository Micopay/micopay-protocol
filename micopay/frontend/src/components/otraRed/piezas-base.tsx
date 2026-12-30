import type { ReactNode } from 'react';

/** Aparte de `piezas` para que Recibir no descargue el codigo de las otras redes. */
export const Aviso = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="rounded-sm border-2 border-tinta bg-aviso p-3 text-sm text-aviso-texto">{children}</p>
);

/** Igual, pero siempre visible: no interrumpe a los lectores de pantalla. */
export const Nota = ({ children }: { children: ReactNode }) => (
  <p className="rounded-sm border-2 border-tinta bg-aviso p-3 text-[13px] text-aviso-texto">{children}</p>
);
