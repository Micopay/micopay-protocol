/** WP6 · en testnet el selector dice qué USDC usa el escrow. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

/** El USDC de pruebas anterior, propio de MicoPay. */
const ISSUER = 'GADK7SUS7NHIGERQBKF7R67A5DNIEFWG4YKNHLTQM5JN4KP2QISMJSHG';

describe('AssetSelector · USDC de pruebas', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'TESTNET');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('says nothing on testnet now that the escrow uses Circle USDC', async () => {
    const { default: AssetSelector } = await import('../components/AssetSelector');
    render(
      <AssetSelector flow="cashout" amountMxn={500} value="stellar:USDC" onChange={() => {}} fetchRate={async () => ({ rate: 18 })} />,
    );
    expect(screen.queryByTestId('usdc-testnet-note')).toBeNull();
  });

  it('shows the issuer when testnet uses a USDC that is not Circle', async () => {
    vi.stubEnv('VITE_DEV_USDC_ISSUER', ISSUER);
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
