import type { Address } from 'viem';

/** Las cinco redes de origen. Unica tabla: la usan el script, el servicio y la app. */
export type ClaveRed = 'base' | 'ethereum' | 'avalanche' | 'arbitrum' | 'polygon';

export interface Red {
  clave: ClaveRed;
  nombre: string;
  dominio: number;
  chainId: number;
  rpc: string;
  usdc: Address;
  gas: 'ETH' | 'AVAX' | 'POL';
  explorador: string;
  /** 1000 = rapido (con comision); 2000 = normal. Avalanche y Polygon ya son rapidas en normal. */
  umbral: 1000 | 2000;
  /** Bloques por consulta de eventos que acepta su RPC publico. */
  tramo: bigint;
}

export const DOMINIO_STELLAR = 27;
/** El mismo en las cinco redes de prueba. */
export const TOKEN_MESSENGER: Address = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';

export const STELLAR = {
  rpc: 'https://soroban-testnet.stellar.org',
  horizon: 'https://horizon-testnet.stellar.org',
  passphrase: 'Test SDF Network ; September 2015',
  iris: 'https://iris-api-sandbox.circle.com',
  forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
  tokenMessengerMinter: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
  messageTransmitter: 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY',
  usdcEmisor: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  usdcSac: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
} as const;

/** `RPC_BASE`, `RPC_ETHEREUM`… cambian el RPC en la consola; en el navegador no hay `process.env`. */
const env = (clave: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[`RPC_${clave.toUpperCase()}`];

const red = (r: Red): Red => ({ ...r, rpc: env(r.clave) ?? r.rpc });

export const REDES: Record<ClaveRed, Red> = {
  base: red({
    clave: 'base', nombre: 'Base Sepolia', dominio: 6, chainId: 84532, gas: 'ETH', umbral: 1000, tramo: 200n,
    rpc: 'https://sepolia.base.org',
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    explorador: 'https://sepolia.basescan.org',
  }),
  ethereum: red({
    clave: 'ethereum', nombre: 'Ethereum Sepolia', dominio: 0, chainId: 11155111, gas: 'ETH', umbral: 1000, tramo: 2000n,
    rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    explorador: 'https://sepolia.etherscan.io',
  }),
  avalanche: red({
    clave: 'avalanche', nombre: 'Avalanche Fuji', dominio: 1, chainId: 43113, gas: 'AVAX', umbral: 2000, tramo: 100n,
    rpc: 'https://api.avax-test.network/ext/bc/C/rpc',
    usdc: '0x5425890298aed601595a70AB815c96711a31Bc65',
    explorador: 'https://testnet.snowtrace.io',
  }),
  arbitrum: red({
    clave: 'arbitrum', nombre: 'Arbitrum Sepolia', dominio: 3, chainId: 421614, gas: 'ETH', umbral: 1000, tramo: 2000n,
    rpc: 'https://sepolia-rollup.arbitrum.io/rpc',
    usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
    explorador: 'https://sepolia.arbiscan.io',
  }),
  polygon: red({
    clave: 'polygon', nombre: 'Polygon Amoy', dominio: 7, chainId: 80002, gas: 'POL', umbral: 2000, tramo: 2000n,
    rpc: 'https://polygon-amoy-bor-rpc.publicnode.com',
    usdc: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582',
    explorador: 'https://amoy.polygonscan.com',
  }),
};

export const redPorDominio = (dominio: number): Red | undefined =>
  Object.values(REDES).find((r) => r.dominio === dominio);
