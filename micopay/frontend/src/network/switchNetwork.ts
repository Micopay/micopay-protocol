import { Capacitor } from '@capacitor/core';
import { StellarKeyVault } from '../lib/nativeKeyVault';
import { ACTIVE_NETWORK, NETWORK_STORAGE_KEY, parseNetwork, type StellarNetwork } from './profile';

/**
 * Cambiar de red (§6.0 y §6.1). En el APK la red con la que firma el plugin
 * nativo manda: se cambia ahi primero y despues la de la WebView. Si el nativo
 * se niega (p. ej. hay una firma en curso), no se cambia nada.
 *
 * Despues se recarga la app entera: las firmas pendientes, la sesion y todo lo
 * que se leyo del perfil anterior mueren con la pagina.
 */
export async function switchNetwork(target: StellarNetwork, reload: () => void = () => window.location.reload()): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    await StellarKeyVault.setNetwork({ network: target });
  }
  localStorage.setItem(NETWORK_STORAGE_KEY, target);
  reload();
}

/**
 * Al arrancar en el APK:
 * - si el plugin todavia no tiene red (primer arranque, o recien actualizado
 *   desde un APK de una sola red), se le fija la de la WebView;
 * - si las dos no coinciden (datos de la WebView borrados), gana la del plugin
 *   y se recarga.
 * Devuelve true si va a recargar; quien llama no debe pintar la app.
 */
export async function syncNativeNetwork(reload: () => void = () => window.location.reload()): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  let native: StellarNetwork | null = null;
  try {
    native = parseNetwork((await StellarKeyVault.getNetwork()).network);
  } catch {
    // Un plugin anterior a la fase 3 no tiene el metodo: firma solo en la red
    // de su build y rechaza las demas (NETWORK_MISMATCH).
    return false;
  }
  if (!native) {
    await StellarKeyVault.setNetwork({ network: ACTIVE_NETWORK }).catch(() => {});
    return false;
  }
  if (native === ACTIVE_NETWORK) return false;
  localStorage.setItem(NETWORK_STORAGE_KEY, native);
  reload();
  return true;
}
