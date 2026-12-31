import type { Address } from 'viem';
import { RED_ACTIVA } from './redActiva.js';

/**
 * Las cinco redes de origen, en mainnet y en testnet. Unica tabla: la usan el
 * script, el servicio y la app. Cual de las dos vale lo decide `redActiva.ts`,
 * que es lo unico distinto en cada lado; no se mezclan en un mismo proceso.
 */
export type RedStellar = 'PUBLIC' | 'TESTNET';
export type ClaveRed = 'base' | 'ethereum' | 'avalanche' | 'arbitrum' | 'polygon';

export interface Red {
  clave: ClaveRed;
  nombre: string;
  dominio: number;
  chainId: number;
  rpc: string;
  /** Segundo RPC. publicnode contesta con error, y no "no esta", por un hash que no conoce. */
  respaldo?: string;
  usdc: Address;
  gas: 'ETH' | 'AVAX' | 'POL';
  explorador: string;
  /** 1000 = rapido (con comision); 2000 = normal. Avalanche y Polygon ya son rapidas en normal. */
  umbral: 1000 | 2000;
  /** Bloques por consulta de eventos que acepta su RPC publico. */
  tramo: bigint;
}

export const DOMINIO_STELLAR = 27;
/** El mismo en las cinco redes de cada ambiente. */
const MESSENGERS: Record<RedStellar, Address> = {
  PUBLIC: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
  TESTNET: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
};

interface LadoStellar {
  /** El segundo, si hay, es de respaldo. */
  rpcs: readonly string[];
  horizon: string;
  passphrase: string;
  iris: string;
  forwarder: string;
  tokenMessengerMinter: string;
  messageTransmitter: string;
  usdcEmisor: string;
  usdcSac: string;
  /** Explorador, para los mensajes de la consola. */
  explorador: string;
}

const LADOS: Record<RedStellar, LadoStellar> = {
  PUBLIC: {
    rpcs: ['https://mainnet.sorobanrpc.com', 'https://soroban-rpc.mainnet.stellar.gateway.fm'],
    horizon: 'https://horizon.stellar.org',
    passphrase: 'Public Global Stellar Network ; September 2015',
    iris: 'https://iris-api.circle.com',
    forwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T',
    tokenMessengerMinter: 'CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL',
    messageTransmitter: 'CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV',
    usdcEmisor: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    usdcSac: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    explorador: 'https://stellar.expert/explorer/public',
  },
  TESTNET: {
    rpcs: ['https://soroban-testnet.stellar.org'],
    horizon: 'https://horizon-testnet.stellar.org',
    passphrase: 'Test SDF Network ; September 2015',
    iris: 'https://iris-api-sandbox.circle.com',
    forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
    tokenMessengerMinter: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
    messageTransmitter: 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY',
    usdcEmisor: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    usdcSac: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    explorador: 'https://stellar.expert/explorer/testnet',
  },
};

/** En orden de propuesta: las rapidas y baratas primero, Ethereum al final. */
const TABLAS: Record<RedStellar, Record<ClaveRed, Red>> = {
  PUBLIC: {
    base: {
      clave: 'base', nombre: 'Base', dominio: 6, chainId: 8453, gas: 'ETH', umbral: 1000, tramo: 10000n,
      rpc: 'https://base-rpc.publicnode.com', respaldo: 'https://base.gateway.tenderly.co',
      usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      explorador: 'https://basescan.org',
    },
    arbitrum: {
      clave: 'arbitrum', nombre: 'Arbitrum', dominio: 3, chainId: 42161, gas: 'ETH', umbral: 1000, tramo: 100000n,
      rpc: 'https://arb1.arbitrum.io/rpc',
      usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      explorador: 'https://arbiscan.io',
    },
    polygon: {
      clave: 'polygon', nombre: 'Polygon', dominio: 7, chainId: 137, gas: 'POL', umbral: 2000, tramo: 10000n,
      rpc: 'https://polygon-bor-rpc.publicnode.com', respaldo: 'https://polygon.gateway.tenderly.co',
      usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      explorador: 'https://polygonscan.com',
    },
    avalanche: {
      clave: 'avalanche', nombre: 'Avalanche', dominio: 1, chainId: 43114, gas: 'AVAX', umbral: 2000, tramo: 10000n,
      rpc: 'https://avalanche-c-chain-rpc.publicnode.com',
      usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
      explorador: 'https://snowtrace.io',
    },
    ethereum: {
      clave: 'ethereum', nombre: 'Ethereum', dominio: 0, chainId: 1, gas: 'ETH', umbral: 1000, tramo: 1500n,
      rpc: 'https://ethereum-rpc.publicnode.com', respaldo: 'https://mainnet.gateway.tenderly.co',
      usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      explorador: 'https://etherscan.io',
    },
  },
  TESTNET: {
    base: {
      clave: 'base', nombre: 'Base Sepolia', dominio: 6, chainId: 84532, gas: 'ETH', umbral: 1000, tramo: 200n,
      rpc: 'https://sepolia.base.org',
      usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      explorador: 'https://sepolia.basescan.org',
    },
    arbitrum: {
      clave: 'arbitrum', nombre: 'Arbitrum Sepolia', dominio: 3, chainId: 421614, gas: 'ETH', umbral: 1000, tramo: 2000n,
      rpc: 'https://sepolia-rollup.arbitrum.io/rpc',
      usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
      explorador: 'https://sepolia.arbiscan.io',
    },
    polygon: {
      clave: 'polygon', nombre: 'Polygon Amoy', dominio: 7, chainId: 80002, gas: 'POL', umbral: 2000, tramo: 2000n,
      rpc: 'https://polygon-amoy-bor-rpc.publicnode.com',
      usdc: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582',
      explorador: 'https://amoy.polygonscan.com',
    },
    avalanche: {
      clave: 'avalanche', nombre: 'Avalanche Fuji', dominio: 1, chainId: 43113, gas: 'AVAX', umbral: 2000, tramo: 100n,
      rpc: 'https://api.avax-test.network/ext/bc/C/rpc',
      usdc: '0x5425890298aed601595a70AB815c96711a31Bc65',
      explorador: 'https://testnet.snowtrace.io',
    },
    ethereum: {
      clave: 'ethereum', nombre: 'Ethereum Sepolia', dominio: 0, chainId: 11155111, gas: 'ETH', umbral: 1000, tramo: 2000n,
      rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
      usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
      explorador: 'https://sepolia.etherscan.io',
    },
  },
};

export const EN_MAINNET = RED_ACTIVA === 'PUBLIC';
export const TOKEN_MESSENGER = MESSENGERS[RED_ACTIVA];
export const STELLAR = LADOS[RED_ACTIVA];

/** `RPC_BASE`, `RPC_ETHEREUM`… cambian el RPC en la consola; en el navegador no hay `process.env`. */
const env = (clave: string): string | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[`RPC_${clave.toUpperCase()}`];
export const REDES = Object.fromEntries(
  Object.values(TABLAS[RED_ACTIVA]).map((r) => [r.clave, env(r.clave) ? { ...r, rpc: env(r.clave), respaldo: undefined } : r]),
) as Record<ClaveRed, Red>;

export const redPorDominio = (dominio: number): Red | undefined =>
  Object.values(REDES).find((r) => r.dominio === dominio);
