import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { readFileSync } from 'node:fs'
import { networkPassphraseFor, parseEscrowCatalog } from './src/constants/escrowCatalogCore'

// https://vitejs.dev/config/
export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');

  if (mode !== 'development' && env.VITE_DEMO_MODE === 'true') {
    throw new Error(
      `CRITICAL SECURITY ERROR: VITE_DEMO_MODE cannot be enabled in non-development builds (mode: ${mode}). ` +
      `Ensure VITE_DEMO_MODE is disabled or unset for production/testnet release builds to avoid exposing mock/demo behaviors in the APK.`
    );
  }

  // Fase 3 de testnet: la app trae las dos redes. La lista fija de escrows y los
  // perfiles entran al build tal cual: si alguno no es valido (contrato, emisor,
  // SAC, passphrase o llave SEP-10 que no corresponden), no hay build.
  const catalogFile = JSON.parse(readFileSync('./escrow-contracts.json', 'utf8'));
  const profiles = JSON.parse(readFileSync('./network-profiles.json', 'utf8'));
  for (const network of ['PUBLIC', 'TESTNET'] as const) {
    const profile = profiles[network];
    if (!profile || profile.passphrase !== networkPassphraseFor(network)) {
      throw new Error(`network-profiles.json: ${network} sin perfil o con la passphrase de otra red`);
    }
    if (!/^G[A-Z2-7]{55}$/.test(profile.sep10SigningKey ?? '')) {
      throw new Error(`network-profiles.json: ${network} sin llave SEP-10 valida`);
    }
    if (profile.cctpUrl !== `${profile.apiUrl}/cctp`) {
      throw new Error(`network-profiles.json: ${network} usa el servicio de envios de otro servidor`);
    }
    if (network === 'PUBLIC' && profile.friendbotUrl) {
      throw new Error('network-profiles.json: mainnet no tiene Friendbot');
    }
    const extra = network === 'TESTNET' && env.VITE_ESCROW_CATALOG_EXTRA ? JSON.parse(env.VITE_ESCROW_CATALOG_EXTRA) : [];
    const catalog = parseEscrowCatalog(catalogFile, network, extra);
    for (const asset of profile.escrowAssets) {
      if (!catalog.some((e) => e.create && e.asset === asset)) {
        throw new Error(`network-profiles.json: ${network} ofrece ${asset} sin escrow que cree operaciones`);
      }
    }
    if (command === 'build') {
      console.log(`[escrow] ${network}: ${catalog.map((e) => `${e.asset}=${e.contract}${e.create ? '' : ' (cierra)'}`).join(', ')}`);
    }
  }
  const defaultNetwork = (env.VITE_DEFAULT_NETWORK || 'PUBLIC').toUpperCase();
  if (defaultNetwork !== 'PUBLIC' && defaultNetwork !== 'TESTNET') {
    throw new Error(`VITE_DEFAULT_NETWORK debe ser PUBLIC o TESTNET (es ${defaultNetwork})`);
  }

  return {
    base: './',
    plugins: [
      react(),
      nodePolyfills({ include: ['buffer', 'process'] }),
    ],
    server: {
      port: 5181,
      strictPort: true,
    },
  };
})
