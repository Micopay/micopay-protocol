/**
 * Escrows por red (fase 3 de testnet): los activos que se pueden bloquear y el
 * de por defecto salen del perfil de la red elegida (network-profiles.json),
 * no de variables del .env. Fija que cada red ofrece solo lo suyo y que un
 * activo sin contrato que cree operaciones en la lista fija no se ofrece
 * aunque el perfil lo pida (despues no se firmaria).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('../network/profile');
  vi.resetModules();
});

describe('perfil PUBLIC', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
  });

  it('habilita USDC y XLM, con USDC por defecto', async () => {
    const m = await import('../constants/escrowAssets');
    expect(m.ESCROW_ASSET_OPTIONS.filter((o) => o.enabled).map((o) => o.key)).toEqual(['stellar:XLM', 'stellar:USDC']);
    expect(m.DEFAULT_ESCROW_ASSET_KEY).toBe('stellar:USDC');
    expect(m.getDefaultEscrowAsset().code).toBe('USDC');
  });

  it('el guard deja bloquear ambos y detiene MXNe', async () => {
    const { assertNoClientPreparationForLock, EscrowAssetNotLockableError } = await import('../utils/escrowLock');
    expect(() => assertNoClientPreparationForLock('USDC')).not.toThrow();
    expect(() => assertNoClientPreparationForLock('XLM')).not.toThrow();
    expect(() => assertNoClientPreparationForLock('MXNe')).toThrow(EscrowAssetNotLockableError);
  });

  it('las variables viejas del .env ya no cambian los activos', async () => {
    vi.stubEnv('VITE_ESCROW_ASSETS', 'XLM');
    vi.stubEnv('VITE_ESCROW_ASSET_CODE', 'XLM');
    const m = await import('../constants/escrowAssets');
    expect(m.DEFAULT_ESCROW_ASSET_KEY).toBe('stellar:USDC');
  });
});

describe('perfil que pide un activo sin contrato', () => {
  it('no lo ofrece y cae al siguiente con contrato', async () => {
    vi.resetModules();
    vi.doMock('../network/profile', async (importOriginal) => {
      const real = await importOriginal<typeof import('../network/profile')>();
      return { ...real, PROFILE: { ...real.PROFILE, escrowAssets: ['MXNE', 'XLM'] } };
    });
    const m = await import('../constants/escrowAssets');
    expect(m.ESCROW_ASSET_OPTIONS.filter((o) => o.enabled).map((o) => o.key)).toEqual(['stellar:XLM']);
    expect(m.DEFAULT_ESCROW_ASSET_KEY).toBe('stellar:XLM');
  });
});
