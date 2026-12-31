import {
  createPublicClient, defineChain, encodeEventTopics, erc20Abi, fallback, http, numberToHex, pad, parseAbi, parseEventLogs,
  type Address, type Hash, type Hex, type Log, type PublicClient, type WalletClient,
} from 'viem';
import { DOMINIO_STELLAR, EN_MAINNET, STELLAR, TOKEN_MESSENGER, type Red } from './redes.js';
import { armarHook, contratoABytes32 } from './mensaje.js';

export const messengerAbi = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
  'function remoteTokenMessengers(uint32 domain) view returns (bytes32)',
  'event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)',
]);

export type CodigoError = 'rpc' | 'ruta' | 'sin-usdc' | 'sin-gas' | 'permiso-fallo' | 'permiso-distinto' | 'envio-fallo' | 'comision';
/** Error con codigo: la consola muestra el mensaje, la app su propio texto traducido. */
export class ErrorEnvio extends Error {
  constructor(public codigo: CodigoError, mensaje: string) { super(mensaje); }
}

export const cadena = (red: Red) => defineChain({
  id: red.chainId, name: red.nombre, testnet: !EN_MAINNET,
  nativeCurrency: { name: red.gas, symbol: red.gas, decimals: 18 },
  rpcUrls: { default: { http: [red.rpc] } },
  blockExplorers: { default: { name: red.nombre, url: red.explorador } },
});

export const cliente = (red: Red): PublicClient => createPublicClient({
  chain: cadena(red),
  // Por defecto viem pregunta cada 4 s: en estas redes la confirmacion llega antes.
  pollingInterval: 1000,
  transport: red.respaldo
    ? fallback([red.rpc, red.respaldo].map((u) => http(u, { timeout: 10_000, retryCount: 0 })), { retryCount: 1 })
    : http(red.rpc, { timeout: 10_000, retryCount: 2 }),
}) as PublicClient;

const BPS = 10_000_000n; // bps con 3 decimales
const techo = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Comision vigente (bps, puede traer decimales) hacia Stellar para el umbral de la red. */
export async function comisionBps(red: Red): Promise<number> {
  const r = await fetch(`${STELLAR.iris}/v2/burn/USDC/fees/${red.dominio}/${DOMINIO_STELLAR}`);
  if (!r.ok) throw new ErrorEnvio('comision', `Iris no dio la comision (${r.status})`);
  const filas = (await r.json()) as { finalityThreshold: number; minimumFee: number }[];
  const fila = filas.find((f) => f.finalityThreshold === red.umbral);
  if (!fila) throw new ErrorEnvio('comision', `Iris no trae comision para el umbral ${red.umbral}`);
  return fila.minimumFee;
}

/** Cuanto quemar para que lleguen `neto` (6 decimales), con 20 % de margen en la comision. */
export function calcularQuema(neto: bigint, bps: number): { amount: bigint; maxFee: bigint } {
  if (neto <= 0n) throw new Error('El monto debe ser mayor que cero');
  const conMargen = BigInt(Math.ceil(bps * 1.2 * 1000));
  if (conMargen === 0n) return { amount: neto, maxFee: 0n };
  let amount = techo(neto * BPS, BPS - conMargen);
  const fee = () => techo(amount * conMargen, BPS);
  while (amount - fee() < neto) amount += 1n;
  return { amount, maxFee: fee() };
}

export interface Envio { amount: bigint; maxFee: bigint; destino: string; id: Hex }

export function argsQuema(red: Red, e: Envio) {
  const forwarder = contratoABytes32(STELLAR.forwarder);
  return [e.amount, DOMINIO_STELLAR, forwarder, red.usdc, forwarder, e.maxFee, red.umbral, armarHook(e.destino, e.id)] as const;
}

/**
 * Gas que hace falta, con margen: medido en mainnet, permiso y quema gastan ~270 000
 * en Polygon y hasta ~196 000 en las demas. Quedarse corto es pagar el permiso y no
 * poder enviar.
 */
const gasDe = (red: Red, conPermiso: boolean) =>
  red.clave === 'polygon' ? (conPermiso ? 330_000n : 260_000n) : conPermiso ? 240_000n : 170_000n;

/** El RPC es de esa red y Circle tiene ahi la ruta a Stellar. */
export async function revisarRuta(red: Red, pub = cliente(red)): Promise<void> {
  const [chainId, ruta] = await Promise.all([
    pub.getChainId(),
    pub.readContract({ address: TOKEN_MESSENGER, abi: messengerAbi, functionName: 'remoteTokenMessengers', args: [DOMINIO_STELLAR] }),
  ]);
  if (chainId !== red.chainId) throw new ErrorEnvio('rpc', `El RPC no es de ${red.nombre}`);
  if (ruta !== contratoABytes32(STELLAR.tokenMessengerMinter)) throw new ErrorEnvio('ruta', `${red.nombre} no tiene la ruta a Stellar`);
}

/** Todo lo que se puede comprobar antes de pedir una firma en la red de origen. */
export async function revisarOrigen(red: Red, cuenta: Address, amount: bigint, pub = cliente(red), conPermiso = true): Promise<void> {
  const [, saldo, gas, precio] = await Promise.all([
    revisarRuta(red, pub),
    pub.readContract({ address: red.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [cuenta] }),
    pub.getBalance({ address: cuenta }),
    pub.getGasPrice(),
  ]);
  if (saldo < amount) throw new ErrorEnvio('sin-usdc', `Falta USDC en ${red.nombre}: hay ${Number(saldo) / 1e6}`);
  if (gas < precio * gasDe(red, conPermiso)) throw new ErrorEnvio('sin-gas', `Falta ${red.gas} en ${red.nombre} para el envio`);
}

/** Sin hash: se va a pedir esa firma. Con hash: ya se envio. Sirve para guardar el avance antes de cada firma. */
export type Aviso = (paso: 'permiso' | 'quema', hash?: Hash) => void;

/** Cuanto puede tomar Circle de esa cuenta. */
export const leerPermiso = (red: Red, cuenta: Address, pub = cliente(red)): Promise<bigint> =>
  pub.readContract({ address: red.usdc, abi: erc20Abi, functionName: 'allowance', args: [cuenta, TOKEN_MESSENGER] });

/** Le alcanza el gas para las dos firmas. */
export async function gasAlcanza(red: Red, cuenta: Address, pub = cliente(red)): Promise<boolean> {
  const [gas, precio] = await Promise.all([pub.getBalance({ address: cuenta }), pub.getGasPrice()]);
  return gas >= precio * gasDe(red, true);
}

/** Limite que dejo un permiso, segun su recibo: la billetera permite cambiarlo. */
const limitePuesto = (red: Red, logs: Log[]) =>
  parseEventLogs({ abi: erc20Abi, eventName: 'Approval', logs: logs.filter((l) => l.address.toLowerCase() === red.usdc.toLowerCase()) })
    .filter((l) => l.args.spender.toLowerCase() === TOKEN_MESSENGER.toLowerCase()).at(-1)?.args.value;

/**
 * Primera firma: permiso por el monto EXACTO, y nada mas. Termina cuando la red ya lo
 * muestra. Si ya estaba, no pide nada.
 */
export async function autorizar(red: Red, wallet: WalletClient, amount: bigint, avisar: Aviso = () => {}): Promise<void> {
  const pub = cliente(red);
  const account = wallet.account;
  if (!account) throw new Error('La billetera no tiene cuenta');
  const falta = (await leerPermiso(red, account.address, pub)) !== amount;
  await revisarOrigen(red, account.address, amount, pub, falta);
  if (!falta) return;
  avisar('permiso');
  const h = await wallet.writeContract({ account, chain: cadena(red), address: red.usdc, abi: erc20Abi, functionName: 'approve', args: [TOKEN_MESSENGER, amount] });
  avisar('permiso', h);
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== 'success') throw new ErrorEnvio('permiso-fallo', 'El permiso fallo');
  if (limitePuesto(red, r.logs) !== amount) throw new ErrorEnvio('permiso-distinto', 'El permiso quedo por otro monto');
  // Detras de un RPC publico hay varios nodos: que no lo desmienta el siguiente.
  for (let i = 0; i < 15; i++) {
    if ((await leerPermiso(red, account.address, pub).catch(() => null)) === amount) return;
    await new Promise((s) => setTimeout(s, 1000));
  }
  throw new ErrorEnvio('rpc', `El RPC de ${red.nombre} va atrasado`);
}

/**
 * Permiso por el monto exacto y quema.
 *
 * `reintento`: ya se pidio una firma igual (misma red, mismo monto, mismo id) y no
 * se sabe si salio. Mirar el nonce no basta: una cuenta inteligente puede enviar
 * sin moverlo. Lo que impide pagar dos veces es el permiso:
 * - Si sigue EXACTO en el monto, la primera no ha entrado. Si entra despues lo
 *   gasta, y la segunda falla sin mover dinero.
 * - Si no, se deja exacto y se busca la primera hasta ese bloque, con prueba de que
 *   el RPC ya lo conoce. Sin esa prueba no se firma.
 * Quien llama debe impedir que otra pestana de permisos mientras tanto.
 */
export async function quemar(red: Red, wallet: WalletClient, e: Envio, avisar: Aviso = () => {}, reintento?: { desdeBloque: bigint }): Promise<Hash> {
  const pub = cliente(red);
  const account = wallet.account;
  if (!account) throw new Error('La billetera no tiene cuenta');
  const chain = cadena(red);
  if (!reintento) await autorizar(red, wallet, e.amount, avisar);
  else {
    // A la vez: si la primera entra en medio, gasta el permiso y la segunda falla sin mover dinero.
    const [previa, permiso] = await Promise.all([
      buscarQuema(red, account.address, e.destino, e.id, reintento.desdeBloque), leerPermiso(red, account.address, pub),
    ]);
    if (previa) return previa;
    await revisarOrigen(red, account.address, e.amount, pub, permiso !== e.amount);
    if (permiso !== e.amount) {
      avisar('permiso');
      const h = await wallet.writeContract({ account, chain, address: red.usdc, abi: erc20Abi, functionName: 'approve', args: [TOKEN_MESSENGER, e.amount] });
      avisar('permiso', h);
      const r = await pub.waitForTransactionReceipt({ hash: h, confirmations: 2 });
      if (r.status !== 'success') throw new ErrorEnvio('permiso-fallo', 'El permiso fallo');
      const primera = await buscarHastaPermiso(red, account.address, e, reintento.desdeBloque, { tx: r.transactionHash, bloque: r.blockNumber });
      if (primera) return primera;
    }
  }
  avisar('quema');
  const h = await wallet.writeContract({ account, chain, address: TOKEN_MESSENGER, abi: messengerAbi, functionName: 'depositForBurnWithHook', args: argsQuema(red, e) });
  avisar('quema', h);
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== 'success') throw new ErrorEnvio('envio-fallo', 'El envio fallo en la red de origen; el USDC no se movio');
  return r.transactionHash;
}

/**
 * La quema de este envio entre varios eventos. Se mira el evento de Circle y no a
 * quien se llamo: una cuenta inteligente (MetaMask) la manda por otro contrato. El
 * id del hook no basta: es publico, y cualquiera puede quemar con el hacia otra red.
 */
export function quemaEnRecibo(red: Red, logs: Log[], destino: string, id: Hex) {
  const hook = armarHook(destino, id);
  const fw = contratoABytes32(STELLAR.forwarder);
  const propios = logs.filter((l) => l.address.toLowerCase() === TOKEN_MESSENGER.toLowerCase());
  const l = parseEventLogs({ abi: messengerAbi, eventName: 'DepositForBurn', logs: propios }).find(({ args: a }) =>
    a.hookData.toLowerCase() === hook && a.destinationDomain === DOMINIO_STELLAR && a.mintRecipient.toLowerCase() === fw
    && a.destinationCaller.toLowerCase() === fw && a.burnToken.toLowerCase() === red.usdc.toLowerCase());
  return l ? { amount: l.args.amount, maxFee: l.args.maxFee, tx: l.transactionHash } : null;
}

/**
 * Busca en la cadena un envio cuyo hash se perdio (se cerro la app justo despues
 * de firmar). El id va en el hook, asi que no se confunde con otro envio.
 */
export async function buscarQuema(red: Red, cuenta: Address, destino: string, id: Hex, desdeBloque: bigint): Promise<Hash | null> {
  const pub = cliente(red);
  // Sin cache: viem repite el ultimo bloque unos segundos y se perderian los nuevos.
  const fin = await pub.getBlockNumber({ cacheTime: 0 });
  if (fin < desdeBloque) throw new ErrorEnvio('rpc', `El RPC de ${red.nombre} va atrasado`);
  for (let desde = desdeBloque; desde <= fin; desde += red.tramo) {
    const tope = desde + red.tramo - 1n;
    const hasta = tope < fin ? tope : fin;
    const eventos = await pub.getContractEvents({
      address: TOKEN_MESSENGER, abi: messengerAbi, eventName: 'DepositForBurn',
      args: { depositor: cuenta, burnToken: red.usdc }, fromBlock: desde, toBlock: hasta,
    });
    const mia = quemaEnRecibo(red, eventos, destino, id);
    if (mia) return mia.tx;
  }
  return null;
}

/**
 * La misma busqueda, pero "no esta" tiene que ser cierto. Detras de un RPC publico
 * hay varios nodos y el que contesta los eventos puede ir atras sin decirlo. Por eso
 * se piden en UNA consulta las quemas y los permisos: si no trae el permiso recien
 * puesto, no vale. Ese evento dice tambien que limite quedo de verdad, porque la
 * billetera deja cambiarlo.
 */
async function buscarHastaPermiso(red: Red, cuenta: Address, e: Envio, desdeBloque: bigint, permiso: { tx: Hash; bloque: bigint }): Promise<Hash | null> {
  const previa = await buscarQuema(red, cuenta, e.destino, e.id, desdeBloque);
  if (previa) return previa;
  const inicio = permiso.bloque - red.tramo + 1n;
  const topic = (abi: typeof messengerAbi | typeof erc20Abi, eventName: string) => encodeEventTopics({ abi, eventName } as never)[0] as Hex;
  const t = (a: Address) => pad(a).toLowerCase();
  const filtro = {
    address: [TOKEN_MESSENGER, red.usdc],
    topics: [[topic(messengerAbi, 'DepositForBurn'), topic(erc20Abi, 'Approval')], [t(red.usdc), t(cuenta)], [t(cuenta), t(TOKEN_MESSENGER)]],
    fromBlock: numberToHex(inicio > desdeBloque ? inicio : desdeBloque), toBlock: numberToHex(permiso.bloque),
  };
  for (let i = 0; i < 15; i++) {
    if (i) await new Promise((r) => setTimeout(r, 3000));
    const logs = await cliente(red).request({ method: 'eth_getLogs', params: [filtro] } as never).catch(() => []) as unknown as Log[];
    const mia = quemaEnRecibo(red, logs, e.destino, e.id);
    if (mia) return mia.tx;
    const puesto = parseEventLogs({ abi: erc20Abi, eventName: 'Approval', logs: logs.filter((l) => l.address.toLowerCase() === red.usdc.toLowerCase()) })
      .find((l) => l.transactionHash.toLowerCase() === permiso.tx.toLowerCase() && l.args.spender.toLowerCase() === TOKEN_MESSENGER.toLowerCase());
    if (!puesto) continue;
    if (puesto.args.value !== e.amount) throw new ErrorEnvio('permiso-distinto', 'El permiso quedo por otro monto');
    return null;
  }
  throw new ErrorEnvio('rpc', `El RPC de ${red.nombre} va atrasado`);
}
