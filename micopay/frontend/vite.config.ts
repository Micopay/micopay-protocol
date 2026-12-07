import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { readFileSync } from 'node:fs'
import { networkForPassphrase, networkPassphraseFor, parseEscrowCatalog } from './src/constants/escrowCatalogCore'

// https://vitejs.dev/config/
export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');

  if (mode !== 'development' && env.VITE_DEMO_MODE === 'true') {
    throw new Error(
      `CRITICAL SECURITY ERROR: VITE_DEMO_MODE cannot be enabled in non-development builds (mode: ${mode}). ` +
      `Ensure VITE_DEMO_MODE is disabled or unset for production/testnet release builds to avoid exposing mock/demo behaviors in the APK.`
    );
  }

  // La lista fija de escrows entra al build tal cual: si la de esta red no es
  // valida (contrato, emisor o SAC que no corresponden), no hay build.
  const passphrase = env.VITE_NETWORK_PASSPHRASE
    || networkPassphraseFor(['PUBLIC', 'MAINNET'].includes((env.VITE_STELLAR_NETWORK || 'TESTNET').toUpperCase()) ? 'PUBLIC' : 'TESTNET');
  const network = networkForPassphrase(passphrase);
  const extra = network === 'TESTNET' && env.VITE_ESCROW_CATALOG_EXTRA ? JSON.parse(env.VITE_ESCROW_CATALOG_EXTRA) : [];
  const catalog = parseEscrowCatalog(JSON.parse(readFileSync('./escrow-contracts.json', 'utf8')), network, extra);
  if (command === 'build') {
    console.log(`[escrow] ${network}: ${catalog.map((e) => `${e.asset}=${e.contract}${e.create ? '' : ' (cierra)'}`).join(', ')}`);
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
