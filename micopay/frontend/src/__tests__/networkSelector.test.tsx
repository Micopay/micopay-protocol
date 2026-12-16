/**
 * Fase 3 de testnet: un solo APK y una sola web con las dos redes.
 *
 * Fija los huecos que abre tener dos redes en la misma app:
 *   - la red elegida decide TODO el perfil (API, Horizon, passphrase, SEP-10);
 *   - una sesion de una red no se lee en la otra (llaves con sufijo), pero la
 *     llave Stellar y el respaldo si se comparten;
 *   - un servidor que contesta como de otra red (o que no dice su red) corta
 *     la peticion antes de que alguien use la respuesta;
 *   - en el APK el plugin nativo cambia primero; si se niega, no cambia nada;
 *   - el cambio pide confirmacion;
 *   - Friendbot solo existe en testnet;
 *   - un aviso push de la otra red no abre su pantalla aqui.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Networks } from '@stellar/stellar-sdk';
import i18n from '../i18n';
import profiles from '../../network-profiles.json';

const native = vi.hoisted(() => ({
  isNative: false,
  getNetwork: vi.fn(),
  setNetwork: vi.fn(),
}));
vi.mock('@capacitor/core', async (importOriginal) => {
  const real = await importOriginal<typeof import('@capacitor/core')>();
  return { ...real, Capacitor: { ...real.Capacitor, isNativePlatform: () => native.isNative } };
});
vi.mock('../lib/nativeKeyVault', () => ({
  StellarKeyVault: { getNetwork: native.getNetwork, setNetwork: native.setNetwork },
}));

beforeEach(async () => {
  localStorage.clear();
  native.isNative = false;
  native.getNetwork.mockReset();
  native.setNetwork.mockReset();
  vi.resetModules();
  await i18n.changeLanguage('es');
});
afterEach(() => vi.unstubAllEnvs());

describe('perfil de red', () => {
  it('sin eleccion guardada arranca en la del build; la guardada manda', async () => {
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    expect((await import('../network/profile')).ACTIVE_NETWORK).toBe('PUBLIC');

    vi.resetModules();
    localStorage.setItem('micopay_network', 'TESTNET');
    const p = await import('../network/profile');
    expect(p.ACTIVE_NETWORK).toBe('TESTNET');
    expect(p.PROFILE.apiUrl).toBe('https://api-testnet.micopay.app');
    expect(p.PROFILE.passphrase).toBe(Networks.TESTNET);
    expect(p.PROFILE.sep10SigningKey).toBe(profiles.TESTNET.sep10SigningKey);
  });

  it('un valor guardado que no es red no se adivina: cae a la del build', async () => {
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    localStorage.setItem('micopay_network', 'FUTURENET');
    expect((await import('../network/profile')).ACTIVE_NETWORK).toBe('PUBLIC');
  });

  it('el perfil de mainnet es el de produccion y no tiene Friendbot', async () => {
    const { profileFor } = await import('../network/profile');
    const main = profileFor('PUBLIC');
    expect(main.passphrase).toBe(Networks.PUBLIC);
    expect(main.horizonUrl).toBe('https://horizon.stellar.org');
    expect(main.sep10WebAuthDomain).toBe('api.micopay.app');
    expect(main.friendbotUrl).toBeNull();
    expect(profileFor('TESTNET').sep10WebAuthDomain).toBe('api-testnet.micopay.app');
  });
});

describe('almacenamiento por red', () => {
  it('mainnet conserva el nombre de siempre y testnet lleva sufijo', async () => {
    const { networkScopedKey } = await import('../network/profile');
    expect(networkScopedKey('micopay_user', 'PUBLIC')).toBe('micopay_user');
    expect(networkScopedKey('micopay_user', 'TESTNET')).toBe('micopay_user@testnet');
  });

  it('en testnet la sesion es propia, pero la llave y el respaldo son los mismos', async () => {
    localStorage.setItem('micopay_network', 'TESTNET');
    const { storageKeyFor } = await import('../services/secureStorage');
    expect(storageKeyFor('micopay_user')).toBe('micopay_user@testnet');
    expect(storageKeyFor('stellar_keypair')).toBe('stellar_keypair');
    expect(storageKeyFor('backup_confirmed')).toBe('backup_confirmed');
  });
});

describe('red que anuncia el servidor', () => {
  it('la misma red pasa; otra red o ninguna se rechaza fuera de desarrollo', async () => {
    const { backendNetworkMismatch } = await import('../network/backendNetwork');
    expect(backendNetworkMismatch('PUBLIC', 'PUBLIC', true)).toBeNull();
    expect(backendNetworkMismatch('TESTNET', 'PUBLIC', true)).toEqual({ expected: 'PUBLIC', actual: 'TESTNET' });
    expect(backendNetworkMismatch(undefined, 'PUBLIC', true)).toEqual({ expected: 'PUBLIC', actual: 'desconocida' });
    // En desarrollo, un backend local que no dice su red se deja pasar; otra red no.
    expect(backendNetworkMismatch(undefined, 'PUBLIC', false)).toBeNull();
    expect(backendNetworkMismatch('TESTNET', 'PUBLIC', false)).not.toBeNull();
  });

  it('axios: la respuesta de otra red no llega a quien la pidio, ni siquiera un error', async () => {
    localStorage.setItem('micopay_network', 'PUBLIC');
    const { installNetworkCheck, BackendNetworkMismatchError } = await import('../network/backendNetwork');
    let onOk!: (r: unknown) => unknown;
    let onErr!: (e: unknown) => unknown;
    const client = { interceptors: { response: { use: (a: typeof onOk, b: typeof onErr) => { onOk = a; onErr = b; } } } };
    installNetworkCheck(client as never);

    const ok = { headers: { 'x-micopay-network': 'PUBLIC' }, data: 1 };
    expect(onOk(ok)).toBe(ok);
    expect(() => onOk({ headers: { 'x-micopay-network': 'TESTNET' } })).toThrow(BackendNetworkMismatchError);
    expect(() => onErr({ response: { headers: { 'x-micopay-network': 'TESTNET' } } })).toThrow(BackendNetworkMismatchError);
    await expect(onErr({ response: { headers: { 'x-micopay-network': 'PUBLIC' } } })).rejects.toBeTruthy();
  });

  it('fetch: lee el encabezado de un Headers real', async () => {
    localStorage.setItem('micopay_network', 'TESTNET');
    const { assertResponseNetwork } = await import('../network/backendNetwork');
    expect(() => assertResponseNetwork({ headers: new Headers({ 'X-Micopay-Network': 'TESTNET' }) })).not.toThrow();
    expect(() => assertResponseNetwork({ headers: new Headers({ 'X-Micopay-Network': 'PUBLIC' }) })).toThrow();
  });
});

describe('cambiar de red', () => {
  it('en el APK cambia primero el plugin y despues la WebView', async () => {
    native.isNative = true;
    const order: string[] = [];
    native.setNetwork.mockImplementation(async () => { order.push('native'); });
    const { switchNetwork } = await import('../network/switchNetwork');
    await switchNetwork('TESTNET', () => order.push(`reload:${localStorage.getItem('micopay_network')}`));
    expect(native.setNetwork).toHaveBeenCalledWith({ network: 'TESTNET' });
    expect(order).toEqual(['native', 'reload:TESTNET']);
  });

  it('si el plugin se niega (firma en curso), no cambia nada ni recarga', async () => {
    native.isNative = true;
    native.setNetwork.mockRejectedValue(Object.assign(new Error('busy'), { code: 'NETWORK_BUSY' }));
    const reload = vi.fn();
    const { switchNetwork } = await import('../network/switchNetwork');
    await expect(switchNetwork('TESTNET', reload)).rejects.toThrow();
    expect(localStorage.getItem('micopay_network')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('al arrancar, si la WebView y el plugin no coinciden, gana el plugin', async () => {
    native.isNative = true;
    localStorage.setItem('micopay_network', 'PUBLIC');
    native.getNetwork.mockResolvedValue({ network: 'TESTNET' });
    const reload = vi.fn();
    const { syncNativeNetwork } = await import('../network/switchNetwork');
    expect(await syncNativeNetwork(reload)).toBe(true);
    expect(localStorage.getItem('micopay_network')).toBe('TESTNET');
    expect(reload).toHaveBeenCalledOnce();
  });

  it('al arrancar, un plugin sin red guardada recibe la de la WebView', async () => {
    native.isNative = true;
    localStorage.setItem('micopay_network', 'TESTNET');
    native.getNetwork.mockResolvedValue({ network: null });
    native.setNetwork.mockResolvedValue({ network: 'TESTNET' });
    const reload = vi.fn();
    const { syncNativeNetwork } = await import('../network/switchNetwork');
    expect(await syncNativeNetwork(reload)).toBe(false);
    expect(native.setNetwork).toHaveBeenCalledWith({ network: 'TESTNET' });
    expect(reload).not.toHaveBeenCalled();
  });

  it('en web no hay plugin: no se toca nada', async () => {
    const { syncNativeNetwork } = await import('../network/switchNetwork');
    expect(await syncNativeNetwork(vi.fn())).toBe(false);
    expect(native.getNetwork).not.toHaveBeenCalled();
  });
});

describe('NetworkSelector', () => {
  it('pide confirmacion antes de cambiar; cancelar no cambia', async () => {
    localStorage.setItem('micopay_network', 'PUBLIC');
    const { default: NetworkSelector } = await import('../components/NetworkSelector');
    const onSwitch = vi.fn(async () => {});
    render(<NetworkSelector onSwitch={onSwitch} />);

    fireEvent.click(screen.getByRole('radio', { name: 'Testnet' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('¿Cambiar a Testnet?');
    expect(onSwitch).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('button', { name: 'Cancelar' }).at(-1)!);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onSwitch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'Testnet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar a Testnet' }));
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith('TESTNET'));
  });

  it('tocar la red activa no hace nada; si el cambio falla, lo dice', async () => {
    localStorage.setItem('micopay_network', 'PUBLIC');
    const { default: NetworkSelector } = await import('../components/NetworkSelector');
    const onSwitch = vi.fn(async () => { throw new Error('busy'); });
    render(<NetworkSelector onSwitch={onSwitch} />);

    expect(screen.getByRole('radio', { name: 'Mainnet' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: 'Mainnet' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'Testnet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar a Testnet' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cambiar de red');
  });
});

describe('Friendbot', () => {
  const testnet = () => ({ ...profiles.TESTNET, network: 'TESTNET' as const, escrowAssets: profiles.TESTNET.escrowAssets });
  const mainnet = () => ({ ...profiles.PUBLIC, network: 'PUBLIC' as const, escrowAssets: profiles.PUBLIC.escrowAssets });

  it('en testnet fondea solo la cuenta que no existe', async () => {
    const { ensureFundedOnTestnet } = await import('../network/friendbot');
    const fetchImpl = vi.fn(async (url: string) => new Response('', { status: url.includes('/accounts/') ? 404 : 200 }));
    expect(await ensureFundedOnTestnet('GABC', testnet() as never, fetchImpl as never)).toBe(true);
    expect(fetchImpl).toHaveBeenLastCalledWith('https://friendbot.stellar.org/?addr=GABC');

    const exists = vi.fn(async () => new Response('{}', { status: 200 }));
    expect(await ensureFundedOnTestnet('GABC', testnet() as never, exists as never)).toBe(true);
    expect(exists).toHaveBeenCalledOnce();
  });

  it('en mainnet no llama a nada', async () => {
    const { ensureFundedOnTestnet } = await import('../network/friendbot');
    const fetchImpl = vi.fn();
    expect(await ensureFundedOnTestnet('GABC', mainnet() as never, fetchImpl as never)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('avisos push de la otra red', () => {
  it('se reconocen; los de esta red y los viejos sin red se abren como siempre', async () => {
    const { otherNetworkOf } = await import('../lib/push');
    expect(otherNetworkOf({ type: 'trade_update', network: 'testnet' }, 'public')).toBe('testnet');
    expect(otherNetworkOf({ type: 'trade_update', network: 'public' }, 'public')).toBeNull();
    expect(otherNetworkOf({ type: 'trade_update' }, 'public')).toBeNull();
  });
});
