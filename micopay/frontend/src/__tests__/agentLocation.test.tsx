/** Ubicación del agente: actualizarla desde el GPS sin arrastrar el pin a mano. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import MerchantSettings from '../pages/MerchantSettings';
import AgentLocationCard from '../components/AgentLocationCard';
import * as api from '../services/api';

const gps = vi.hoisted(() => ({
  result: 'granted' as 'granted' | 'denied' | 'permanently_denied',
  coords: { lat: 19.5, lng: -99.2 },
  openSettings: vi.fn(),
}));

vi.mock('../services/api', () => ({
  getMerchantConfig: vi.fn(),
  getCurrentUser: vi.fn().mockResolvedValue({ id: 'u', username: 'u', stellar_address: 'G', availability: 'online' }),
  updateMerchantConfigWithOfflineSupport: vi.fn(),
  updateMerchantLocation: vi.fn(),
  setAvailability: vi.fn(),
}));
vi.mock('../hooks/useOfflineQueue', () => ({ useOfflineQueue: () => ({ queueMutationAsync: vi.fn() }) }));
vi.mock('../hooks/useGeolocation', async () => {
  const React = await import('react');
  return {
    useGeolocation: () => {
      const [s, set] = React.useState({ lat: null as number | null, lng: null as number | null, loading: false, error: null });
      return {
        ...s,
        permState: 'unknown',
        requestPermission: async () => {
          if (gps.result === 'granted') set({ ...gps.coords, loading: false, error: null });
          return gps.result;
        },
        openSettings: gps.openSettings,
      };
    },
  };
});
vi.mock('../components/MapReal', () => ({
  default: ({ pickerPosition }: { pickerPosition?: { lat: number; lng: number } }) =>
    <div data-testid="pin">{pickerPosition ? `${pickerPosition.lat},${pickerPosition.lng}` : ''}</div>,
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) };
});

const SAVED = {
  rate_percent: 1, min_trade_mxn: 100, max_trade_mxn: 50000, daily_cap_mxn: 250000, max_provider_fee_percent: 5.2,
  latitude: 19.4, longitude: -99.1, area_label: null, meeting_point: 'Afuera del OXXO', publish_storefront: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  gps.result = 'granted';
  vi.mocked(api.getMerchantConfig).mockResolvedValue(SAVED as any);
  vi.mocked(api.updateMerchantLocation).mockImplementation(async (input: any) => ({ ...SAVED, ...input }));
});

describe('ubicación del agente', () => {
  it('con ubicación guardada, "usar mi ubicación actual" mueve el pin y guarda sin perder el punto ni el consentimiento', async () => {
    render(<MerchantSettings token="tok" onBack={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'merchantSettings.location.change' }));
    expect(screen.getByTestId('pin').textContent).toBe('19.4,-99.1');

    fireEvent.click(screen.getByRole('button', { name: /merchantSettings\.location\.useCurrent/ }));
    await waitFor(() => expect(screen.getByTestId('pin').textContent).toBe('19.5,-99.2'));

    fireEvent.click(screen.getByRole('button', { name: 'merchantSettings.location.save' }));
    await waitFor(() => expect(api.updateMerchantLocation).toHaveBeenCalled());
    expect(vi.mocked(api.updateMerchantLocation).mock.calls[0][0]).toEqual({
      latitude: 19.5,
      longitude: -99.2,
      meeting_point: 'Afuera del OXXO',
      publish_storefront: true,
    });
  });

  it('sin permiso de ubicación lo dice y ofrece abrir los ajustes', async () => {
    gps.result = 'permanently_denied';
    render(<MerchantSettings token="tok" onBack={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'merchantSettings.location.change' }));
    fireEvent.click(screen.getByRole('button', { name: /merchantSettings\.location\.useCurrent/ }));
    expect(await screen.findByText('merchantSettings.location.permissionDenied')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'merchantSettings.location.openSettings' }));
    expect(gps.openSettings).toHaveBeenCalled();
  });

  it('cancelar regresa el pin a la ubicación guardada', async () => {
    render(<MerchantSettings token="tok" onBack={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'merchantSettings.location.change' }));
    fireEvent.click(screen.getByRole('button', { name: /merchantSettings\.location\.useCurrent/ }));
    await waitFor(() => expect(screen.getByTestId('pin').textContent).toBe('19.5,-99.2'));
    fireEvent.click(screen.getByRole('button', { name: 'merchantSettings.location.cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'merchantSettings.location.change' }));
    expect(screen.getByTestId('pin').textContent).toBe('19.4,-99.1');
  });

  it('desde el atajo de la bandeja abre la ubicación y pide el GPS sola', async () => {
    render(<MerchantSettings token="tok" onBack={() => {}} focusLocation />);
    await waitFor(() => expect(screen.getByTestId('pin').textContent).toBe('19.5,-99.2'));
    expect(screen.getByRole('button', { name: 'merchantSettings.location.save' })).toBeInTheDocument();
  });
});

describe('atajo de ubicación en la bandeja', () => {
  it('sin ubicación avisa y el botón abre la edición', async () => {
    vi.mocked(api.getMerchantConfig).mockResolvedValue({ ...SAVED, latitude: null, longitude: null } as any);
    const onOpen = vi.fn();
    render(<AgentLocationCard token="tok" onOpen={onOpen} />);
    expect(await screen.findByText('inbox.locationMissing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'inbox.locationSetNow' }));
    expect(onOpen).toHaveBeenCalled();
  });

  it('con ubicación ofrece actualizarla', async () => {
    render(<AgentLocationCard token="tok" onOpen={() => {}} />);
    expect(await screen.findByText('inbox.locationSet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'inbox.locationUpdate' })).toBeInTheDocument();
  });
});
