/**
 * USDC desde otra red: lo que no se puede romper sin perder dinero o confundir
 * a la persona. La opcion solo existe con el USDC de Circle, el monto alcanza
 * para el escrow, el avance se guarda antes de firmar y nunca se envia dos veces.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { faltante6, montoTraer, totalEscrow7 } from '../lib/cctp/calculo';
import { a7 } from '../lib/cctp/cuentaStellar';

const CIRCLE = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const G = 'GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T';
const TX = `0x${'ab'.repeat(32)}`;

function encender() {
  vi.stubEnv('VITE_DEFAULT_NETWORK', 'TESTNET');
  vi.stubEnv('VITE_DEV_USDC_ISSUER', CIRCLE);
  vi.stubEnv('VITE_ENABLE_EVM_FUNDING', 'true');
}

/** El servicio de envios: condiciones antes de firmar, y lo demas. */
const CONDICIONES = { red: 'TESTNET', permitido: true, operativo: true, minimo6: '500000', tope6: '10000000000', redes: ['base', 'arbitrum', 'polygon', 'avalanche', 'ethereum'] };
const servicio = (condiciones: object, resto: object | null, anuncio: (cuerpo: { paso?: string }) => Response = () => new Response('{"ok":true}', { status: 201 })) => vi.fn(async (url: string, o?: RequestInit) =>
  (String(url).includes('/anuncios') ? anuncio(JSON.parse(String(o?.body ?? '{}'))) :
  (String(url).includes('/condiciones/') ? new Response(JSON.stringify({ ...CONDICIONES, ...condiciones }), { status: 200 })
    : new Response(JSON.stringify(resto ?? {}), { status: resto ? 200 : 404 }))));

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  const { default: i18n } = await import('../i18n');
  await i18n.changeLanguage('es');
});
afterEach(() => { vi.restoreAllMocks(); delete (navigator as { locks?: unknown }).locks; vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.doUnmock('../services/api'); vi.doUnmock('../lib/cctp/quema'); vi.doUnmock('../lib/cctp/useOtraRed'); vi.doUnmock('../services/payment'); vi.doUnmock('../lib/cctp/billeteraEvm'); vi.doUnmock('../lib/cctp/cuentaStellar'); vi.doUnmock('@walletconnect/sign-client'); });

describe('copias del motor', () => {
  it.each(['redes', 'mensaje', 'quema'])('%s.ts es igual al de cctp/src', (f) => {
    const leer = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n');
    expect(leer(`src/lib/cctp/${f}.ts`)).toBe(leer(`../../cctp/src/${f}.ts`));
  });
});

describe('cuanto se trae', () => {
  const retiro = { amountMxn: 200, providerFeeMxn: 2, platformFeeMxn: 2, rate: 18.1234567 };
  it('cubre el total del escrow con 1 % de margen, aun con la comision maxima', () => {
    const total = totalEscrow7(retiro);
    for (const bps of [0, 1, 1.3]) {
      const m = montoTraer(total, 0n, bps)!;
      expect((m.amount - m.maxFee) * 10n * 100n >= total * 101n).toBe(true);
    }
  });
  it('trae solo lo que falta, y nada si ya alcanza', () => {
    const total = totalEscrow7(retiro);
    expect(faltante6(total, a7('5.0000000'))).toBe(faltante6(total, 0n) - 5_000_000n);
    expect(montoTraer(total, total * 2n, 1)).toBeNull();
  });
  it('lee los saldos de Horizon sin coma flotante', () => {
    expect(a7('922337203685.4775807')).toBe(9223372036854775807n);
    expect(a7('3')).toBe(30_000_000n);
  });
});

describe('opcion en el retiro', () => {
  const pintar = async (props: Record<string, unknown> = {}) => {
    const { default: AssetSelector } = await import('../components/AssetSelector');
    render(<AssetSelector flow="cashout" amountMxn={200} value="stellar:USDC" onChange={() => {}} onOrigenChange={() => {}} fetchRate={async () => ({ rate: 18 })} {...props} />);
  };
  it('apagada por defecto', async () => {
    await pintar();
    expect(screen.queryByDisplayValue('externa')).toBeNull();
  });
  it('no aparece si el USDC del perfil no es el de Circle', async () => {
    encender();
    vi.stubEnv('VITE_DEV_USDC_ISSUER', 'GADK7SUS7NHIGERQBKF7R67A5DNIEFWG4YKNHLTQM5JN4KP2QISMJSHG');
    await pintar();
    expect(screen.queryByDisplayValue('externa')).toBeNull();
  });
  it('trae al menos el minimo que entrega el servicio', () => {
    expect(faltante6(10_000_000n, 10_099_999n)).toBe(500_000n);
  });
  it('en mainnet tiene su propia bandera, y no aparece en un deposito', async () => {
    encender();
    await pintar({ flow: 'deposit' });
    expect(screen.queryByDisplayValue('externa')).toBeNull();
    vi.resetModules();
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    expect((await import('../constants/features')).EVM_FUNDING_ENABLED).toBe(false);
    vi.resetModules();
    vi.stubEnv('VITE_ENABLE_EVM_FUNDING_PUBLIC', 'true');
    expect((await import('../constants/features')).EVM_FUNDING_ENABLED).toBe(true);
    const { REDES } = await import('../lib/cctp/redes');
    expect(REDES.base.chainId).toBe(8453);
  });
  it.each([[true, 'si'], [false, 'no'], [null, 'no']])('en mainnet se ofrece solo a las cuentas que el servicio acepta (%s)', async (permitido, texto) => {
    encender();
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    vi.stubEnv('VITE_ENABLE_EVM_FUNDING_PUBLIC', 'true');
    const f = permitido === null ? vi.fn(async () => { throw new Error('caido'); }) : servicio({ permitido }, null);
    vi.stubGlobal('fetch', f);
    const { useOtraRed } = await import('../lib/cctp/useOtraRed');
    const Prueba = () => <p>{useOtraRed(G) ? 'si' : 'no'}</p>;
    render(<Prueba />);
    expect(screen.getByText('no')).toBeInTheDocument();
    await waitFor(() => expect(f).toHaveBeenCalled());
    expect(await screen.findByText(texto as string)).toBeInTheDocument();
  });
  it('dice de que redes viene, no se preselecciona y se elige aparte del activo', async () => {
    encender();
    const onChange = vi.fn();
    const onOrigenChange = vi.fn();
    await pintar({ onChange, onOrigenChange });
    expect(screen.getByText('Base, Ethereum, Avalanche, Arbitrum o Polygon')).toBeInTheDocument();
    const radio = screen.getByDisplayValue('externa') as HTMLInputElement;
    expect(radio.checked).toBe(false);
    fireEvent.click(radio);
    expect(onChange).toHaveBeenCalledWith('stellar:USDC');
    expect(onOrigenChange).toHaveBeenCalledWith('externa');
  });
  it('el "?" explica sin elegir la opcion y se cierra con Escape', async () => {
    encender();
    const onOrigenChange = vi.fn();
    await pintar({ onOrigenChange });
    fireEvent.click(screen.getByRole('button', { name: 'Qué es USDC desde otra red' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('No regresan a la otra red');
    expect(onOrigenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('hoja de traer USDC', () => {
  const retiro = { merchantId: 'agente', amountMxn: 200, providerFeeMxn: 2, platformFeeMxn: 2 };
  const cuenta = { existe: true, usdcActivo: true, usdc7: 0n, xlmLibre: 100 };

  async function abrir(o: { quemar?: ReturnType<typeof vi.fn>; autorizar?: ReturnType<typeof vi.fn>; permiso?: bigint; anuncio?: (c: { paso?: string }) => Response; cuenta?: object; abiertas?: object[]; buscar?: string | null; condiciones?: object; envio?: object } = {}) {
    encender();
    const quemar = o.quemar ?? vi.fn();
    const autorizar = o.autorizar ?? vi.fn();
    const buscarQuema = vi.fn(async (): Promise<string | null> => o.buscar ?? null);
    vi.doMock('../services/api', () => ({ getEscrowAssetRate: async () => ({ rate: 18 }), getActiveTrades: async () => o.abiertas ?? [] }));
    vi.doMock('../services/payment', () => ({ ensureTrustline: vi.fn() }));
    vi.doMock('../lib/cctp/cuentaStellar', async (real) => ({ ...(await real<object>()), leerCuenta: async () => o.cuenta ?? cuenta }));
    vi.doMock('../lib/cctp/quema', async (real) => ({ ...(await real<object>()), quemar, autorizar, leerPermiso: async () => o.permiso ?? 0n, buscarQuema, comisionBps: async () => 1, cliente: () => ({ getBlockNumber: async () => 7n }) }));
    const conectada = { nombre: 'MetaMask', cuenta: '0x8E02CEb46daF88b0c2fcc180cf618b74E0bDD6E2', saldos: { base: 20_000_000n } };
    vi.doMock('../lib/cctp/billeteraEvm', async (real) => ({ ...(await real<object>()), useConectada: () => conectada, useOpciones: () => [], buscarBilleteras: () => {}, firmarEn: async () => ({}), refrescarSaldos: async () => {} }));
    vi.stubGlobal('fetch', servicio({ ...o.condiciones }, { estado: 'quemado', ...o.envio }, o.anuncio));
    const { default: Hoja } = await import('../components/otraRed/TraerUsdcSheet');
    const intencion = await import('../lib/cctp/intencion');
    const onBloquear = vi.fn(async () => true);
    const pintar = () => render(<Hoja retiro={retiro} destino={G} token="t" onClose={() => {}} onBloquear={onBloquear} bloqueando={false} errorBloqueo={null} onOtroAgente={() => {}} onCambiarMonto={() => {}} />);
    return { quemar, autorizar, buscarQuema, onBloquear, intencion, pintar };
  }
  const base = { id: `0x${'11'.repeat(16)}` as `0x${string}`, destino: G, red: 'base' as const, cuenta: '0x8E02CEb46daF88b0c2fcc180cf618b74E0bDD6E2' as const, amount: '11445000', maxFee: '1374', desdeBloque: '7', retiro };

  it('guarda el avance antes de cada firma y no bloquea sola', async () => {
    const vistos: (string | undefined)[] = [];
    const paso = () => JSON.parse(localStorage.getItem('micopay_traer_usdc@testnet')!).paso;
    const autorizar = vi.fn(async (_r, _w, _m, avisar) => { avisar('permiso'); vistos.push(paso()); });
    const quemar = vi.fn(async (_r, _w, _e, avisar) => {
      vistos.push(paso());
      avisar('quema'); vistos.push(paso());
      avisar('quema', TX); vistos.push(paso());
      return TX;
    });
    const { pintar, onBloquear } = await abrir({ quemar, autorizar });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByTestId('en-camino')).toBeInTheDocument();
    expect(vistos).toEqual(['permiso', 'autorizado', 'firmando', 'enviado']);
    expect(onBloquear).not.toHaveBeenCalled();
  });

  const NO = Object.assign(new Error('x'), { cause: { code: 4001 } });
  it('si no autoriza, no queda nada y suelta el enlace', async () => {
    const { pintar, intencion, quemar } = await abrir({ autorizar: vi.fn(async (_r, _w, _m, avisar) => { avisar('permiso'); throw NO; }) });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText('No autorizaste el monto. No se movió tu USDC.')).toBeInTheDocument();
    expect(intencion.retiroPendiente.leer()).toBeNull();
    expect(quemar).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.map((c) => String(c[0])).some((u) => /\/anuncios\/0x/.test(u))).toBe(true);
    expect(screen.getByRole('button', { name: 'Continuar' })).toBeEnabled();
  });
  it('si cancela el pago, conserva lo autorizado y pide solo ese paso', async () => {
    const quemar = vi.fn(async (_r, _w, _e, avisar) => { avisar('quema'); throw NO; });
    const { pintar, intencion, autorizar } = await abrir({ quemar });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/Cancelaste el pago. Tu USDC no salió/)).toBeInTheDocument();
    expect(intencion.retiroPendiente.leer()).toMatchObject({ paso: 'autorizado' });
    fireEvent.click(await screen.findByRole('button', { name: /^Traer 11\.\d+ USDC$/ }));
    await waitFor(() => expect(quemar).toHaveBeenCalledTimes(2));
    expect(autorizar).toHaveBeenCalledTimes(1);
    // El mismo envio las dos veces, y siempre buscando antes el anterior.
    expect(quemar.mock.calls[1]![2]).toEqual(quemar.mock.calls[0]![2]);
    expect(quemar.mock.calls[1]![4]).toEqual({ desdeBloque: 7n });
  });
  it('en el celular se detiene entre los dos pasos y dice que falta', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    const { pintar, quemar } = await abrir({ permiso: 1n });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText('Falta enviarlo')).toBeInTheDocument();
    expect(quemar).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Traer/ }));
    await waitFor(() => expect(quemar).toHaveBeenCalledTimes(1));
  });
  it('al volver, "falta" solo si la red confirma el permiso', async () => {
    const con = await abrir({ permiso: 11_445_000n });
    con.intencion.retiroPendiente.guardar({ ...base, paso: 'permiso', creado: Date.now() });
    const { unmount } = con.pintar();
    expect(await screen.findByTestId('falta-pagar')).toBeInTheDocument();
    unmount();
    vi.resetModules();
    const sin = await abrir({ permiso: 5n });
    sin.intencion.retiroPendiente.guardar({ ...base, paso: 'autorizado', creado: Date.now() });
    sin.pintar();
    expect(await screen.findByRole('button', { name: 'Continuar' })).toBeInTheDocument();
    expect(screen.queryByTestId('falta-pagar')).toBeNull();
  });
  it('si entre los dos pasos cambio la tasa, no pide el pago', async () => {
    const { pintar, intencion, quemar } = await abrir({ permiso: 5_000_000n });
    intencion.retiroPendiente.guardar({ ...base, amount: '5000000', paso: 'autorizado', creado: Date.now() });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Traer 5.00 USDC' }));
    expect(await screen.findByText(/La tasa cambió y ese monto ya no alcanza/)).toBeInTheDocument();
    expect(quemar).not.toHaveBeenCalled();
  });
  it.each([[503, {}, /no responde/], [409, { error: 'en-proceso' }, /Ya hay un pago en proceso/], [409, { error: 'pagado' }, /ya se pagó/]])('sin apartar el envio no pide ninguna firma (%s %j)', async (status, cuerpo, texto) => {
    const { pintar, autorizar, quemar } = await abrir({ anuncio: () => new Response(JSON.stringify(cuerpo), { status }) });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(texto)).toBeInTheDocument();
    expect(autorizar).not.toHaveBeenCalled();
    expect(quemar).not.toHaveBeenCalled();
  });
  it.each(['permiso', 'quema'])('empezado en otro navegador (%s): sigue con el mismo envio', async (paso) => {
    const adoptar = { id: base.id, amount: '11445000', maxFee: '1374', desdeBloque: '3', paso };
    const { pintar, autorizar, quemar } = await abrir({ anuncio: (c) => new Response(JSON.stringify(c.paso === 'permiso' ? { adoptar } : { ok: true }), { status: 200 }) });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    await waitFor(() => expect(quemar).toHaveBeenCalledTimes(1));
    expect(quemar.mock.calls[0]![2]).toEqual({ amount: 11_445_000n, maxFee: 1374n, destino: G, id: base.id });
    expect(quemar.mock.calls[0]![4]).toEqual({ desdeBloque: 3n });
    expect(autorizar).toHaveBeenCalledTimes(paso === 'permiso' ? 1 : 0);
  });

  it('si no se sabe si el envio salio, no ofrece enviar otra vez', async () => {
    const { pintar, intencion, buscarQuema } = await abrir();
    intencion.retiroPendiente.guardar({ ...base, paso: 'firmando', creado: Date.now() });
    pintar();
    expect(await screen.findByText('Estamos revisando tu envío. No lo envíes otra vez.')).toBeInTheDocument();
    await waitFor(() => expect(buscarQuema).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Continuar|Empezar/ })).toBeNull();
  });

  it('si la quema se mina con la pagina abierta, la encuentra sola', async () => {
    const { pintar, intencion, buscarQuema } = await abrir();
    intencion.retiroPendiente.guardar({ ...base, paso: 'firmando', creado: Date.now() });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      pintar();
      await vi.waitFor(() => expect(buscarQuema).toHaveBeenCalledTimes(1));
      buscarQuema.mockResolvedValue(TX);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(intencion.retiroPendiente.leer()).toMatchObject({ paso: 'enviado', tx: TX });
    } finally { vi.useRealTimers(); }
  });

  it('recupera el hash perdido buscandolo en la cadena', async () => {
    const { pintar, intencion } = await abrir({ buscar: TX });
    intencion.retiroPendiente.guardar({ ...base, paso: 'firmando', creado: Date.now() });
    pintar();
    expect(await screen.findByTestId('en-camino')).toBeInTheDocument();
    expect(intencion.retiroPendiente.leer()).toMatchObject({ paso: 'enviado', tx: TX });
  });

  it.each([
    [{ permitido: false }, /todavía no está abierta/], [{ operativo: false }, /están en pausa/], [{ redes: ['polygon'] }, /desde Base Sepolia están en pausa/],
    [{ tope6: '1000000' }, /máximo es de 1.00 USDC/], [{ red: 'PUBLIC' }, /no responde/],
  ])('no pide firmas si el servicio no lo va a entregar %#', async (condiciones, texto) => {
    const { pintar, quemar, intencion } = await abrir({ condiciones });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(texto)).toBeInTheDocument();
    expect(quemar).not.toHaveBeenCalled();
    expect(intencion.retiroPendiente.leer()).toBeNull();
  });

  const viejo = { ...base, paso: 'firmando' as const, creado: Date.now() - 11 * 60_000 };
  it('sin rastro, pide el MISMO envio y nunca olvida el primero', async () => {
    const quemar = vi.fn(async (_r, _w, _e, avisar) => { avisar('permiso'); avisar('quema'); avisar('quema', TX); return TX; });
    const { pintar, intencion } = await abrir({ quemar });
    intencion.retiroPendiente.guardar(viejo);
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Pedir el envío otra vez' }));
    expect(await screen.findByTestId('en-camino')).toBeInTheDocument();
    expect(quemar.mock.calls[0]![2]).toEqual({ amount: 11445000n, maxFee: 1374n, destino: G, id: base.id });
    expect(quemar.mock.calls[0]![4]).toEqual({ desdeBloque: 7n });
    expect(intencion.retiroPendiente.leer()).toMatchObject({ id: base.id, paso: 'enviado', tx: TX });
  });
  it('si cancela o falla el reintento, el registro sigue ahi', async () => {
    const no = Object.assign(new Error('x'), { cause: { code: 4001 } });
    const quemar = vi.fn(async (_r, _w, _e, avisar) => { avisar('quema'); throw no; });
    const { pintar, intencion } = await abrir({ quemar });
    intencion.retiroPendiente.guardar(viejo);
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Pedir el envío otra vez' }));
    expect(await screen.findByText('Cancelaste este intento.')).toBeInTheDocument();
    expect(intencion.retiroPendiente.leer()).toEqual(viejo);
    expect(await screen.findByRole('button', { name: 'Pedir el envío otra vez' })).toBeInTheDocument();
  });
  it('solo reintenta desde la misma billetera', async () => {
    const { pintar, intencion, quemar } = await abrir();
    intencion.retiroPendiente.guardar({ ...viejo, cuenta: '0x617BAcF3Ef38B1591220BFfdb031d09855A3E476' });
    pintar();
    fireEvent.click(await screen.findByRole('button', { name: 'Pedir el envío otra vez' }));
    expect(await screen.findByText(/misma billetera con la que empezaste/)).toBeInTheDocument();
    expect(quemar).not.toHaveBeenCalled();
  });
  it('un envio que nunca aparecio en su red se puede pedir otra vez', async () => {
    const { pintar, intencion } = await abrir({ envio: { estado: 'esperando', detalle: 'sin-recibo' } });
    intencion.retiroPendiente.guardar({ ...base, paso: 'enviado', tx: TX, creado: Date.now() });
    pintar();
    expect(await screen.findByRole('button', { name: 'Pedir el envío otra vez' })).toBeInTheDocument();
  });

  it.each([['revertida', 0, true], ['sin-recibo', 0, false], ['sin-recibo', 2 * 3_600_000, true]])('un envio muerto (%s) hacia la cuenta propia se puede descartar', async (detalle, edad, se) => {
    const { pintar, intencion } = await abrir({ envio: { estado: detalle === 'revertida' ? 'fallo' : 'esperando', detalle } });
    intencion.retiroPendiente.guardar({ ...base, paso: 'enviado', tx: TX, creado: Date.now() - (edad as number) });
    pintar();
    await screen.findByRole('button', { name: 'Pedir el envío otra vez' });
    const boton = screen.queryByRole('button', { name: /descartarlo/ });
    expect(boton !== null).toBe(se);
    if (!boton) return;
    fireEvent.click(boton);
    expect(intencion.retiroPendiente.leer()).toBeNull();
  });

  it('al llegar, bloquear es una decision de la persona', async () => {
    const { pintar, intencion, onBloquear } = await abrir({ cuenta: { ...cuenta, usdc7: 114_500_000n } });
    intencion.retiroPendiente.guardar({ ...base, paso: 'llego', creado: Date.now() });
    pintar();
    const boton = await screen.findByRole('button', { name: 'Bloquear y avisar al agente' });
    expect(onBloquear).not.toHaveBeenCalled();
    fireEvent.click(boton);
    await waitFor(() => expect(intencion.retiroPendiente.leer()).toBeNull());
    expect(onBloquear).toHaveBeenCalledTimes(1);
  });

  it('no deja mover dinero sin XLM ni con una operacion abierta con ese agente', async () => {
    const a = await abrir({ cuenta: { ...cuenta, xlmLibre: 0 } });
    const { unmount } = a.pintar();
    expect(await screen.findByText(/Necesita un poco de XLM/)).toBeInTheDocument();
    unmount();
    vi.resetModules();
    const b = await abrir({ abiertas: [{ seller_id: 'yo', buyer_id: 'agente' }] });
    b.pintar();
    expect(await screen.findByText(/Ya tienes una operación abierta/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continuar/ })).toBeNull();
  });
});

describe('enlace de pago', () => {
  const cobro = { id: `0x${'22'.repeat(16)}` as `0x${string}`, destino: G, neto6: '20000000', usuario: 'ana_mx' };

  it('lleva la cuenta y el monto despues del #, y se lee igual', async () => {
    const { armarEnlace, leerEnlace } = await import('../lib/cctp/enlace');
    const url = new URL(armarEnlace(cobro));
    expect(url.search).toBe('');
    expect(leerEnlace(new URLSearchParams(url.hash.split('?')[1]))).toEqual(cobro);
  });
  it('acepta coma o punto y rechaza montos raros', async () => {
    const { aNeto6 } = await import('../lib/cctp/enlace');
    expect(aNeto6('20,5')).toBe(20_500_000n);
    expect(aNeto6('0.50')).toBe(500_000n);
    for (const malo of ['0', '0.49', '-5', '1e3', '1.234', '', 'abc']) expect(aNeto6(malo)).toBeNull();
  });

  async function pagar(servidor: object | null) {
    encender();
    vi.doMock('../lib/cctp/cuentaStellar', async (real) => ({ ...(await real<object>()), leerCuenta: async () => ({ existe: true, usdcActivo: true, usdc7: 0n, xlmLibre: 5 }) }));
    vi.stubGlobal('fetch', servicio({}, servidor));
    const { MemoryRouter } = await import('react-router-dom');
    const { default: Pagar } = await import('../pages/Pagar');
    const q = new URLSearchParams({ id: cobro.id, a: cobro.destino, m: cobro.neto6, de: cobro.usuario });
    render(<MemoryRouter initialEntries={[`/pagar?${q}`]}><Pagar /></MemoryRouter>);
  }
  it('dice a quien y cuanto, y pide conectar la billetera', async () => {
    await pagar({ ...cobro, pagos: [] });
    expect(screen.getByRole('heading', { name: 'Págale a @ana_mx' })).toBeInTheDocument();
    expect(screen.getByText('20.00 USDC')).toBeInTheDocument();
    expect(await screen.findByText(/No encontramos una billetera/)).toBeInTheDocument();
    expect(screen.getByText(/MicoPay no puede mover tu dinero/)).toBeInTheDocument();
    expect(screen.getByText(/No uses dinero real/)).toBeInTheDocument();
  });
  it.each(['llego', 'enviado'])('un pago anterior (%s) de otro enlace no impide pagar este', async (paso) => {
    const cuenta = '0x617BAcF3Ef38B1591220BFfdb031d09855A3E476' as const;
    const { networkScopedKey } = await import('../network/profile');
    const viejo = { id: `0x${'33'.repeat(16)}`, cobro: `0x${'44'.repeat(16)}`, destino: G, red: 'base', cuenta, amount: '1000157', maxFee: '157', paso, tx: TX, desdeBloque: '1', creado: 1 };
    const quemar = vi.fn(async (_r: unknown, _w: unknown, _e: unknown, avisar: (p: string, h?: string) => void) => { avisar('quema'); avisar('quema', TX); return TX; });
    vi.doMock('../lib/cctp/quema', async (real) => ({ ...(await real<object>()), quemar, autorizar: async () => {}, comisionBps: async () => 1, cliente: () => ({ getBlockNumber: async () => 7n }) }));
    const conectada = { nombre: 'MetaMask', cuenta, saldos: { base: 30_000_000n } };
    vi.doMock('../lib/cctp/billeteraEvm', async (real) => ({ ...(await real<object>()), useConectada: () => conectada, useOpciones: () => [], buscarBilleteras: () => {}, firmarEn: async () => ({}), refrescarSaldos: async () => {} }));
    encender();
    localStorage.setItem(networkScopedKey('micopay_pago_usdc'), JSON.stringify(viejo));
    localStorage.setItem('micopay_pago_usdc', JSON.stringify(viejo));
    await pagar({ ...cobro, pagos: [] });
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    await waitFor(() => expect(quemar).toHaveBeenCalledTimes(1));
    const { pagoDe } = await import('../lib/cctp/intencion');
    expect(pagoDe(cobro.id).leer()).toMatchObject({ cobro: cobro.id, tx: TX });
    // El id firmado lleva la marca del enlace: el servicio no le cree a nadie mas.
    expect(pagoDe(cobro.id).leer()!.id.slice(0, 18)).toBe(cobro.id.slice(0, 18));
    // El anterior se conserva y se recupera al abrir su enlace.
    expect(pagoDe(viejo.cobro).leer()).toMatchObject({ paso, tx: TX });
  });
  it('dos pestanas a la vez: una firma y la otra se detiene', async () => {
    let libre = true;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_n: string, _o: object, f: (l: object | null) => Promise<unknown>) => {
      if (!libre) return f(null);
      libre = false;
      try { return await f({}); } finally { libre = true; }
    } } });
    let soltar = () => {};
    const autorizar = vi.fn(async (_r: unknown, _w: unknown, _m: unknown, avisar: (p: string) => void) => { avisar('permiso'); await new Promise<void>((r) => { soltar = r; }); });
    const quemar = vi.fn(async (_r: unknown, _w: unknown, _e: unknown, avisar: (p: string, h?: string) => void) => { avisar('quema'); avisar('quema', TX); return TX; });
    vi.doMock('../lib/cctp/quema', async (real) => ({ ...(await real<object>()), quemar, autorizar, leerPermiso: async () => 0n, comisionBps: async () => 1, cliente: () => ({ getBlockNumber: async () => 7n }) }));
    const conectada = { nombre: 'MetaMask', cuenta: '0x617BAcF3Ef38B1591220BFfdb031d09855A3E476', saldos: { base: 30_000_000n } };
    vi.doMock('../lib/cctp/billeteraEvm', async (real) => ({ ...(await real<object>()), useConectada: () => conectada, useOpciones: () => [], buscarBilleteras: () => {}, firmarEn: async () => ({}), refrescarSaldos: async () => {} }));
    await pagar({ ...cobro, pagos: [] });
    await pagar({ ...cobro, pagos: [] });
    const botones = await waitFor(() => { const b = screen.getAllByRole('button', { name: 'Continuar' }); expect(b).toHaveLength(2); return b; });
    fireEvent.click(botones[0]!);
    await waitFor(() => expect(autorizar).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText(/otro envío sin terminar/)).toBeInTheDocument();
    soltar();
    await waitFor(() => expect(screen.getAllByTestId('en-camino')).toHaveLength(2));
    expect(quemar).toHaveBeenCalledTimes(1);
  });
  it('un pago ya enviado se sigue viendo aunque el servicio no conozca el enlace', async () => {
    encender();
    const { pagoDe } = await import('../lib/cctp/intencion');
    pagoDe(cobro.id).guardar({ id: cobro.id, cobro: cobro.id, destino: G, red: 'base', cuenta: '0x617BAcF3Ef38B1591220BFfdb031d09855A3E476', amount: '1000157', maxFee: '157', paso: 'enviado', tx: TX, desdeBloque: '1', creado: 1 });
    await pagar(null);
    expect(await screen.findByTestId('en-camino')).toBeInTheDocument();
    expect(screen.queryByText(/No se movió tu dinero/)).toBeNull();
  });
  it('un pago en proceso se dice, y quien lo empezo puede seguir', async () => {
    await pagar({ ...cobro, enProceso: true, pagos: [] });
    expect(await screen.findByText(/Ya hay un pago en proceso/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continuar$|Conectar/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Fui yo, continuar' }));
    expect(await screen.findByText(/No encontramos una billetera/)).toBeInTheDocument();
  });
  it('en el celular ofrece abrirlo en MetaMask, sin # y con los mismos datos', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    vi.stubEnv('VITE_PAYMENT_LINK_BASE', 'https://app.micopay.com.mx');
    await pagar({ ...cobro, pagos: [] });
    const abrir = (await screen.findByRole('link', { name: 'Pagar con MetaMask' })).getAttribute('href')!;
    expect(abrir).toMatch(/^https:\/\/link\.metamask\.io\/dapp\/app\.micopay\.com\.mx\/p\?/);
    expect(abrir).not.toContain('#');
    const { default: worker } = await import('../../web/worker.js' as string) as { default: { fetch: (r: Request, e: object) => Promise<Response> } };
    const x = await worker.fetch(new Request(`https://${abrir.split('/dapp/')[1]}&otro=1`), {});
    expect(x.status).toBe(302);
    const { leerEnlace } = await import('../lib/cctp/enlace');
    const destino = x.headers.get('location')!;
    expect(destino.startsWith('/#/pagar?')).toBe(true);
    expect(destino).not.toContain('otro');
    expect(leerEnlace(new URLSearchParams(destino.split('?')[1]))).toEqual(cobro);
  });
  it('un enlace ya pagado lo dice y no deja pagar', async () => {
    await pagar({ ...cobro, pagado: true, pagos: [] });
    expect(await screen.findByText(/ya se pagó/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continuar|Conectar/ })).toBeNull();
  });
  it('un enlace de una red no se lee en la otra', async () => {
    const q = new URLSearchParams({ id: cobro.id, a: cobro.destino, m: cobro.neto6, de: cobro.usuario });
    const enMain = new URLSearchParams([...q, ['n', 'public']]);
    encender();
    let { leerEnlace } = await import('../lib/cctp/enlace');
    expect([leerEnlace(q), leerEnlace(enMain)]).toEqual([cobro, null]);
    vi.resetModules();
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    ({ leerEnlace } = await import('../lib/cctp/enlace'));
    const { armarEnlace } = await import('../lib/cctp/enlace');
    expect([leerEnlace(q), leerEnlace(enMain)]).toEqual([null, cobro]);
    expect(armarEnlace(cobro)).toContain('n=public');
  });
  it('crear uno manda solo el monto y la sesion, y rechaza una respuesta para otra cuenta', async () => {
    encender();
    vi.doMock('../lib/cctp/cuentaStellar', async (real) => ({ ...(await real<object>()), leerCuenta: async () => ({ existe: true, usdcActivo: true, usdc7: 0n, xlmLibre: 5 }) }));
    vi.doMock('../services/payment', () => ({ ensureTrustline: vi.fn() }));
    let destino = 'GOTRA';
    const f = vi.fn(async (_url: string, _o?: RequestInit) => new Response(JSON.stringify({ ...cobro, destino, pagado: false, pagos: [] }), { status: 201 }));
    vi.stubGlobal('fetch', f);
    const { default: EnlacePago } = await import('../components/otraRed/EnlacePago');
    render(<EnlacePago cuenta={G} token="sesion" onConvertir={() => {}} />);
    fireEvent.change(await screen.findByLabelText(/Cuánto quieres recibir/), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear enlace de pago' }));
    expect(await screen.findByText(/No pudimos crear el enlace/)).toBeInTheDocument();
    destino = G;
    fireEvent.click(screen.getByRole('button', { name: 'Crear enlace de pago' }));
    expect(await screen.findByText(/#\/pagar\?id=/)).toBeInTheDocument();
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({ neto6: '20000000' });
    expect(f.mock.calls[0]![1]!.headers).toMatchObject({ authorization: 'Bearer sesion' });
  });
  it('se detiene si el enlace no coincide con el servicio', async () => {
    await pagar({ ...cobro, neto6: '5000000', pagos: [] });
    expect(await screen.findByText(/no es válido o fue modificado/)).toBeInTheDocument();
  });
  it('se detiene si el servicio no conoce el enlace', async () => {
    await pagar(null);
    expect(await screen.findByText(/no es válido o fue modificado/)).toBeInTheDocument();
  });
});

describe('billetera del celular (WalletConnect)', () => {
  const CUENTA = '0x8E02CEb46daF88b0c2fcc180cf618b74E0bDD6E2';
  async function conectar(cuentas: string[], request = vi.fn(async () => TX as unknown)) {
    vi.stubEnv('VITE_WALLETCONNECT_PROJECT_ID', 'prueba');
    const oyentes: Record<string, (e: { topic: string }) => void> = {};
    const disconnect = vi.fn(async () => {});
    vi.doMock('@walletconnect/sign-client', () => ({ SignClient: { init: async () => ({
      connect: async () => ({ uri: 'wc:prueba', approval: async () => ({ topic: 'T', peer: { metadata: { name: 'MetaMask' } }, namespaces: { eip155: { accounts: cuentas } } }) }),
      request, disconnect, on: (e: string, f: (x: { topic: string }) => void) => { oyentes[e] = f; },
    }) } }));
    const { conectarWc } = await import('../lib/cctp/walletConnectEvm');
    const alEnlace = vi.fn(); const alCerrarse = vi.fn();
    return { sesion: conectarWc(alEnlace, alCerrarse), alEnlace, alCerrarse, request, disconnect, oyentes };
  }
  const pedir = (s: { provider: { request: unknown } }, method: string, params?: unknown) => (s.provider.request as (a: object) => Promise<unknown>)({ method, params });

  it('firma en la red elegida y solo ofrece las redes aprobadas', async () => {
    const { sesion, alEnlace, request, oyentes, alCerrarse } = await conectar([`eip155:84532:${CUENTA}`, `eip155:80002:${CUENTA}`]);
    const s = await sesion;
    expect(alEnlace).toHaveBeenCalledWith('wc:prueba');
    expect(s.redes).toEqual(['base', 'polygon']);
    await pedir(s, 'wallet_switchEthereumChain', [{ chainId: '0x13882' }]);
    await pedir(s, 'eth_sendTransaction', [{}]);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ topic: 'T', chainId: 'eip155:80002' }));
    await expect(pedir(s, 'wallet_switchEthereumChain', [{ chainId: '0xaa36a7' }])).rejects.toMatchObject({ code: 4901 });
    oyentes.session_delete!({ topic: 'otra' });
    expect(alCerrarse).not.toHaveBeenCalled();
    oyentes.session_delete!({ topic: 'T' });
    expect(alCerrarse).toHaveBeenCalled();
  });
  it('solo un no explicito cuenta como cancelado; un corte no', async () => {
    const request = vi.fn().mockRejectedValueOnce({ code: 5000 }).mockRejectedValueOnce(new Error('Request expired'));
    const s = await (await conectar([`eip155:84532:${CUENTA}`], request)).sesion;
    const { rechazo } = await import('../lib/cctp/billeteraEvm');
    expect(rechazo(await pedir(s, 'eth_sendTransaction', [{}]).catch((e) => e))).toBe(true);
    expect(rechazo(await pedir(s, 'eth_sendTransaction', [{}]).catch((e) => e))).toBe(false);
  });
  it('al volver de la billetera reabre la conexion, y con la pagina recargada la retoma', async () => {
    localStorage.clear();
    vi.stubEnv('VITE_WALLETCONNECT_PROJECT_ID', 'prueba');
    const oyentes: Record<string, (e: object) => void> = {};
    const restartTransport = vi.fn(async () => {});
    const sesion = { topic: 'T', expiry: Date.now() / 1000 + 999, peer: { metadata: { name: 'MetaMask' } }, namespaces: { eip155: { accounts: [`eip155:84532:${CUENTA}`] } } };
    vi.doMock('@walletconnect/sign-client', () => ({ SignClient: { init: async () => ({
      connect: async () => ({ uri: 'wc:prueba', approval: () => new Promise(() => {}) }), disconnect: async () => {},
      core: { relayer: { restartTransport } }, session: { getAll: () => [] }, on: (e: string, f: (x: object) => void) => { oyentes[e] = f; },
    }) } }));
    let wc = await import('../lib/cctp/walletConnectEvm');
    expect(await wc.recuperarWc(() => {})).toBeNull();
    void wc.conectarWc(() => {}, () => {});
    await waitFor(() => expect(localStorage.getItem('micopay-origen-wc')).not.toBeNull());
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(restartTransport).toHaveBeenCalled());
    vi.resetModules();
    wc = await import('../lib/cctp/walletConnectEvm');
    const retomada = wc.recuperarWc(() => {});
    await new Promise((r) => setTimeout(r, 20));
    oyentes.session_connect!({ session: sesion });
    const s = await retomada;
    expect(s?.redes).toEqual(['base']);
    s!.cerrar();
    expect(localStorage.getItem('micopay-origen-wc')).toBeNull();
  });
  it('sin ninguna de las cinco redes, cierra la sesion', async () => {
    const { sesion, disconnect } = await conectar([`eip155:1:${CUENTA}`]);
    await expect(sesion).rejects.toThrow('Ninguna');
    expect(disconnect).toHaveBeenCalled();
  });
});

describe('la billetera no compartio la red', () => {
  async function pintar(conectada: object) {
    vi.doMock('../lib/cctp/billeteraEvm', async (real) => ({ ...(await real<object>()), useConectada: () => conectada, useOpciones: () => [], buscarBilleteras: () => {} }));
    const { Aprobar } = await import('../components/otraRed/piezas');
    const { useMonto } = await import('../lib/cctp/useEnvio');
    const Prueba = () => <Aprobar neto6={1_000_000n} recibe="x" monto={useMonto(1_000_000n)} envio={{ firma: null, total6: null }} onEnviar={() => {}} />;
    render(<Prueba />);
  }
  const cuenta = '0x617BAcF3Ef38B1591220BFfdb031d09855A3E476';
  it('dice cuanto tiene y como activarla, sin dejar elegirla', async () => {
    await pintar({ nombre: 'MetaMask', cuenta, saldos: { base: 3_000_000n, ethereum: 0n }, redes: ['ethereum'] });
    expect(screen.getByRole('alert')).toHaveTextContent('Tienes 3.00 USDC, pero falta activar Base Sepolia');
    expect(screen.getByTestId('activar-red')).toHaveTextContent('84532');
    expect(screen.queryByText(/no tiene suficiente USDC/)).toBeNull();
  });
  it('un saldo que no se pudo leer no se presenta como que no alcanza', async () => {
    await pintar({ nombre: 'MetaMask', cuenta, saldos: { ethereum: 0n, avalanche: 0n, arbitrum: 0n, polygon: 0n } });
    expect(screen.getAllByText('No pudimos leer tu saldo')).toHaveLength(1);
    expect(screen.queryByTestId('activar-red')).toBeNull();
  });
});

describe('billetera sin redes de prueba', () => {
  it('lo distingue de una conexion fallida', async () => {
    vi.stubEnv('VITE_WALLETCONNECT_PROJECT_ID', 'prueba');
    vi.doMock('@walletconnect/sign-client', () => ({ SignClient: { init: async () => ({
      connect: async () => ({ uri: 'wc:x', approval: async () => { throw { code: 5100 }; } }), on: () => {},
    }) } }));
    const { conectarWc, SinRedes } = await import('../lib/cctp/walletConnectEvm');
    await expect(conectarWc(() => {}, () => {})).rejects.toBeInstanceOf(SinRedes);
  });
});

describe('la pagina de pago usa la red del enlace', () => {
  afterEach(() => { window.location.hash = ''; });
  it('aunque la app arranque en mainnet, y sin cambiar lo que eligio la persona', async () => {
    vi.stubEnv('VITE_DEFAULT_NETWORK', 'PUBLIC');
    localStorage.setItem('micopay_network', 'PUBLIC');
    window.location.hash = '#/pagar?id=1';
    const { ACTIVE_NETWORK } = await import('../network/profile');
    expect(ACTIVE_NETWORK).toBe('TESTNET');
    expect(localStorage.getItem('micopay_network')).toBe('PUBLIC');
    window.location.hash = '#/pagar?id=1&n=public';
    localStorage.setItem('micopay_network', 'TESTNET');
    vi.resetModules();
    expect((await import('../network/profile')).ACTIVE_NETWORK).toBe('PUBLIC');
    localStorage.setItem('micopay_network', 'PUBLIC');
    window.location.hash = '#/pagarotro';
    vi.resetModules();
    expect((await import('../network/profile')).ACTIVE_NETWORK).toBe('PUBLIC');
  });
});

describe('un envio que ya llego', () => {
  it('no deja etapas pendientes ni dice que tarda, aunque el servicio vaya atras', async () => {
    const { EnCamino } = await import('../components/otraRed/piezas');
    const i = { id: '0x1', red: 'base', destino: 'G', amount: '1000000', maxFee: '0', paso: 'llego', desdeBloque: '0', tx: '0x2', creado: Date.now() - 86_400_000 };
    render(<EnCamino i={i as never} envio={{ estado: 'quemado' }} texto="Listo" llegada="En tu cuenta" salir="" e={{ reintentar: async () => {} }} />);
    expect(screen.getByTestId('en-camino').textContent).not.toContain('hourglass_top');
    expect(screen.getByRole('status')).toHaveTextContent('Listo');
  });
});

describe('la red que se propone', () => {
  const con = async (c: object, neto = 1_000_000n, sin: string[] = []) => {
    const { proponerRed } = await import('../lib/cctp/useEnvio');
    return proponerRed({ nombre: 'x', cuenta: '0x1', saldos: {}, ...c } as never, neto, { base: 1, arbitrum: 1, polygon: 0, avalanche: 0, ethereum: 1 }, new Set(sin) as never);
  };
  it('cubre monto, comision y gas', async () => {
    // Justo el monto no alcanza donde hay comision.
    expect(await con({ saldos: { base: 1_000_000n, polygon: 1_000_000n } })).toBe('polygon');
    expect(await con({ saldos: { base: 5_000_000n, arbitrum: 5_000_000n }, gas: { base: false, arbitrum: true } })).toBe('arbitrum');
    expect(await con({ saldos: { base: 5_000_000n }, gas: { base: false } })).toBe('base');
    expect(await con({ saldos: { base: 0n } })).toBeNull();
  });
  it('no decide mientras una anterior no conteste', async () => {
    expect(await con({ saldos: { arbitrum: 5_000_000n }, pendientes: ['base'] })).toBeNull();
    expect(await con({ saldos: { arbitrum: 5_000_000n }, pendientes: ['ethereum'] })).toBe('arbitrum');
  });
});
