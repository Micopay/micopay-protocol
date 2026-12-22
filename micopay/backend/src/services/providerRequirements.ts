/**
 * RED-1 · Lo que se exige para ser agente, sin tocar la base.
 *
 * Lo usan el alta (providerEnrollment.service.ts) y el veredicto de la consola
 * (agentReadiness.service.ts), así las dos dicen lo mismo: un agente con la
 * verificación vencida no puede salir «Listo» en la consola mientras la app le
 * pide renovarla.
 */

/**
 * Nivel de KYC general exigido para operar como agente. Configurable sin tocar
 * codigo; el suelo de 1 no es una preferencia de producto sino la regla
 * verificada: identificacion desde el primer peso en activos virtuales.
 */
export const REQUIRED_PROVIDER_KYC_LEVEL = Math.max(
  1,
  parseInt(process.env.PROVIDER_REQUIRED_KYC_LEVEL || "1", 10) || 1,
);

export interface ReadinessItem {
  /** Identificador estable para que la app no dependa del texto. */
  key: "kyc" | "location" | "limits";
  done: boolean;
  /** Por que falta, cuando falta. */
  detail: string | null;
}

/** Los hechos que decide el alta, ya leidos. */
export interface ProviderFacts {
  /** C0: nivel vigente calculado desde las sesiones del entorno; no es la columna. */
  effectiveKycLevel: number;
  /** `users.kyc_provider`, solo para explicar por que no cuenta otro tramite. */
  kycProvider: string | null;
  hasLocation: boolean;
  termsConfirmed: boolean;
}

/**
 * Solo el KYC general de MicoPay (Didit) habilita la Red. La aprobacion de
 * Etherfuse es para CETES/SPEI y no dice nada sobre manejar efectivo ajeno:
 * aceptarla aqui seria dar por verificada a una persona por un tramite distinto.
 */
function kycSatisfied(f: ProviderFacts): boolean {
  // C0: el nivel vigente solo sale de sesiones aprobadas de Didit en el
  // entorno de este backend, asi que ya es "de MicoPay" por construccion.
  return f.effectiveKycLevel >= REQUIRED_PROVIDER_KYC_LEVEL;
}

export function providerChecklist(f: ProviderFacts): ReadinessItem[] {
  const level = f.effectiveKycLevel;

  const kycDetail = (() => {
    if (kycSatisfied(f)) return null;
    if (f.kycProvider && f.kycProvider !== "didit" && level === 0) {
      return `La verificacion de ${f.kycProvider} no habilita Red MicoPay; falta la de MicoPay.`;
    }
    return `Se necesita verificacion de identidad nivel ${REQUIRED_PROVIDER_KYC_LEVEL} (actual: ${level}).`;
  })();

  return [
    { key: "kyc", done: kycSatisfied(f), detail: kycDetail },
    {
      key: "location",
      done: f.hasLocation,
      detail: f.hasLocation ? null : "Falta la zona donde puedes entregar o recibir efectivo.",
    },
    {
      key: "limits",
      done: f.termsConfirmed,
      detail: f.termsConfirmed
        ? null
        : "Revisa y confirma tu comision, tus montos minimo y maximo y tu tope diario.",
    },
  ];
}
