import { IS_PUBLIC, IS_TESTNET, PROFILE } from '../network/profile';
import { STELLAR } from '../lib/cctp/redes';
/**
 * Que funciones estan abiertas en este build. Un solo sitio: Explorar, las
 * rutas, la barra inferior y el regreso del KYC leen de aqui.
 *
 * CETES y Blend se muestran como "Proximamente" cuando estan apagados, en vez
 * de esconderse (decision de Eric, 2026-10-19, rumbo a Play Store): la persona
 * sabe que vienen, pero no puede entrar a una pantalla que todavia no mueve su
 * dinero de verdad.
 *
 *   VITE_ENABLE_DEFI_TRADING=true  compra/venta de CETES y Blend (builds internos)
 *   VITE_ENABLE_SPEI_RAMP=true     rampa SPEI de Etherfuse (necesita su KYC)
 *
 * El build de Play (`npm run build:play`, `.env.play`) apaga las dos.
 *
 * Ademas, las funciones de mainnet (CETES, SPEI, Blend y retiro a banco) se
 * ocultan en testnet (plan de testnet §6.4): el backend de testnet no tiene
 * Etherfuse, y la bandera del build vale para las dos redes.
 */
export const DEFI_TRADING_ENABLED = IS_PUBLIC && import.meta.env.VITE_ENABLE_DEFI_TRADING === 'true';
export const SPEI_RAMP_ENABLED = IS_PUBLIC && import.meta.env.VITE_ENABLE_SPEI_RAMP === 'true';
/**
 * VITE_ENABLE_BANK_WITHDRAW: boton "Retirar a banco" (SPEI via Etherfuse v2).
 * Prendido en el APK de testnet, apagado en Play hasta tener la organizacion
 * de produccion aprobada y la cuenta de Play de organizacion.
 */
export const BANK_WITHDRAW_ENABLED = IS_PUBLIC && import.meta.env.VITE_ENABLE_BANK_WITHDRAW === 'true';

/** CETES abre si hay algo que hacer ahi: comprar desde la billetera o por SPEI. */
export const CETES_AVAILABLE = DEFI_TRADING_ENABLED || SPEI_RAMP_ENABLED;
/**
 * Blend hoy es solo simulacion (pools fijos, hashes `mock_blend_*`). Tiene su
 * propia bandera, separada de CETES: `VITE_ENABLE_BLEND=true`. Apagada en web.
 */
export const BLEND_AVAILABLE = IS_PUBLIC && import.meta.env.VITE_ENABLE_BLEND === 'true';

/**
 * VITE_ENABLE_ASSISTANT: asistente con chat y voz (#532). Apagado en todos los
 * builds hasta revisarlo: la voz manda audio a Google y el plugin de voz no se
 * ha probado en el APK con Capacitor 8. Sin la bandera no hay boton ni ruta.
 */
export const ASSISTANT_ENABLED = import.meta.env.VITE_ENABLE_ASSISTANT === 'true';

/**
 * "USDC desde otra red": en el retiro y en los enlaces de pago. Una bandera por
 * red, VITE_ENABLE_EVM_FUNDING (testnet) y VITE_ENABLE_EVM_FUNDING_PUBLIC. En
 * mainnet ademas depende de la cuenta (`useOtraRed`). Y en las dos, solo si el USDC del perfil es el de Circle: es el unico que entrega CCTP. Con
 * otro emisor el dinero llegaria como un token que el escrow no acepta.
 */
export const EVM_FUNDING_ENABLED = (IS_PUBLIC ? import.meta.env.VITE_ENABLE_EVM_FUNDING_PUBLIC : import.meta.env.VITE_ENABLE_EVM_FUNDING) === 'true'
  && PROFILE.usdcIssuer === STELLAR.usdcEmisor;
