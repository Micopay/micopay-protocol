/**
 * Mientras se bloquea, la pantalla dice en que paso va.
 *
 * El 2026-12-07 un bloqueo de USDC en la web tardo 7 s en responder: el tiempo
 * de que Stellar cerrara el ledger y el servidor lo confirmara. El boton solo
 * decia "Creando operación…" y parecia que el servidor no respondia.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import TradeConfirmationPage from '../pages/TradeConfirmation';

function renderPage(loadingPhase: 'signing' | 'confirming' | null) {
  render(
    <TradeConfirmationPage
      merchantName="Agente"
      merchantId="agent-1"
      receiveMxn={300}
      amountMxn={300}
      commissionPct={1}
      flow="cashout"
      nearbyCount={1}
      onBack={() => {}}
      onConfirm={async () => true}
      loading
      loadingPhase={loadingPhase}
    />,
  );
}

describe('mensaje del bloqueo por paso', () => {
  it('antes del bloqueo sigue diciendo que crea la operación', () => {
    renderPage(null);
    expect(screen.getByRole('button', { name: 'Creando operación…' })).toBeTruthy();
  });

  it('mientras se firma pide la firma', () => {
    renderPage('signing');
    expect(screen.getByRole('button', { name: 'Esperando tu firma…' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('mientras Stellar confirma lo dice y avisa que tarda unos segundos', () => {
    renderPage('confirming');
    expect(screen.getByRole('button', { name: 'Confirmando en Stellar…' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Suele tardar unos segundos. No cierres esta pantalla.');
  });
});
