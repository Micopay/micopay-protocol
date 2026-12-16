import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/__tests__/setup.ts'],
    globals: true,
    // Las pruebas corren con el perfil de testnet, como siempre lo supusieron
    // (antes era el default sin VITE_STELLAR_NETWORK). Las de mainnet lo piden
    // con vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC') + vi.resetModules().
    env: { VITE_DEFAULT_NETWORK: 'TESTNET' },
  },
});
