import { StellarWalletsKit } from '@creit.tech/stellar-wallets-kit';
import { KitEventType, Networks, type ModuleInterface } from '@creit.tech/stellar-wallets-kit/types';
import { VarialModule } from '@creit.tech/stellar-wallets-kit/modules/varial';
import type { WalletBackend } from './externalSigner';
import { waitForModule } from './waitForModule';
import i18n from '../../i18n';
import { IS_PUBLIC, networkScopedKey } from '../../network/profile';

const tr = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

const PROJECT_ID = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined;
const OFFICIAL_ORIGIN = (import.meta.env.VITE_WALLET_OFFICIAL_ORIGIN as string | undefined) || 'https://app.micopay.com.mx';

let walletConnectModule: ModuleInterface | null = null;

/** Solo estos modulos: `defaultModules` traeria Ledger, Trezor y otras dependencias. */
async function walletModules(): Promise<ModuleInterface[]> {
  const modules: ModuleInterface[] = [new VarialModule()];
  if (PROJECT_ID) {
    const { WalletConnectModule, WalletConnectTargetChain } = await import(
      '@creit.tech/stellar-wallets-kit/modules/wallet-connect'
    );
    walletConnectModule = new WalletConnectModule({
      projectId: PROJECT_ID,
      metadata: {
        name: 'MicoPay',
        description: tr('signerErrors.walletDescription'),
        url: OFFICIAL_ORIGIN,
        icons: [],
      },
      allowedChains: [IS_PUBLIC ? WalletConnectTargetChain.PUBLIC : WalletConnectTargetChain.TESTNET],
      // Prefijo propio: sin el, el SignClient del Kit y el del modal de AppKit
      // comparten el mismo Core global y el del modal se queda con la
      // aprobacion de la billetera ("No matching key"), asi que la web nunca
      // se entera de que la APK aprobo.
      // Y uno por red (§6.3): al cambiar de red no se reusa la sesion de la otra.
      signClientOptions: { customStoragePrefix: networkScopedKey('micopay-kit') },
    });
    // En la lista del Kit sale como "WalletConnect"; quien usa la APK no sabe
    // que esa es la opcion de MicoPay.
    walletConnectModule.productName = tr('walletLogin.apkOption');
    modules.push(walletConnectModule);
  }
  return modules;
}

export async function createKitBackend(): Promise<WalletBackend> {
  StellarWalletsKit.init({
    modules: await walletModules(),
    network: IS_PUBLIC ? Networks.PUBLIC : Networks.TESTNET,
  });

  return {
    connect: async () => {
      await waitForModule(walletConnectModule);
      return (await StellarWalletsKit.authModal()).address;
    },
    // Con WalletConnect, `fetchAddress` abre una conexion nueva (otro QR) en
    // vez de leer la actual, y la firma se quedaba esperando. La sesion ya
    // esta atada a una cuenta y `assertSameTransaction` comprueba que firmo
    // esa cuenta, asi que aqui no se pregunta.
    currentAddress: async () => {
      try {
        if (walletConnectModule && StellarWalletsKit.selectedModule === walletConnectModule) return null;
        return (await StellarWalletsKit.fetchAddress()).address;
      } catch {
        return null;
      }
    },
    networkPassphrase: () => StellarWalletsKit.getNetwork()
      .then(({ networkPassphrase }) => networkPassphrase)
      .catch(() => null),
    sign: async (xdr, options) => (await StellarWalletsKit.signTransaction(xdr, options)).signedTxXdr,
    disconnect: () => StellarWalletsKit.disconnect(),
    onChange: (listener) => {
      StellarWalletsKit.on(KitEventType.STATE_UPDATED, ({ payload }) => listener(payload));
      StellarWalletsKit.on(KitEventType.DISCONNECT, () => listener({ disconnected: true }));
    },
  };
}
