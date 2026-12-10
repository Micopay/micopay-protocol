/** WP6 · en testnet el selector dice qué USDC usa el escrow. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import profiles from '../../network-profiles.json';

const ISSUER = profiles.TESTNET.usdcIssuer;

describe('AssetSelector · USDC de pruebas', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'TESTNET');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('shows the escrow USDC issuer when USDC is selected on testnet', async () => {
    const { default: AssetSelector } = await import('../components/AssetSelector');
    render(
      <AssetSelector flow="cashout" amountMxn={500} value="stellar:USDC" onChange={() => {}} fetchRate={async () => ({ rate: 18 })} />,
    );
    expect(screen.getByTestId('usdc-testnet-note')).toHaveTextContent(ISSUER);
  });

  it('says nothing for XLM', async () => {
    const { default: AssetSelector } = await import('../components/AssetSelector');
    render(
      <AssetSelector flow="cashout" amountMxn={500} value="stellar:XLM" onChange={() => {}} fetchRate={async () => ({ rate: 3 })} />,
    );
    expect(screen.queryByTestId('usdc-testnet-note')).toBeNull();
  });

  it('says nothing on mainnet, where USDC is the real one', async () => {
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    const { default: AssetSelector } = await import('../components/AssetSelector');
    render(
      <AssetSelector flow="cashout" amountMxn={500} value="stellar:USDC" onChange={() => {}} fetchRate={async () => ({ rate: 18 })} />,
    );
    expect(screen.queryByTestId('usdc-testnet-note')).toBeNull();
  });
});
