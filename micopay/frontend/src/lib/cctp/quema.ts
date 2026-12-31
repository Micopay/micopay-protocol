import {
  createPublicClient, defineChain, erc20Abi, http, parseAbi, parseEventLogs,
  type Address, type Hash, type Hex, type Log, type PublicClient, type WalletClient,
} from 'viem';
import { DOMINIO_STELLAR, EN_MAINNET, STELLAR, TOKEN_MESSENGER, type Red } from './redes.js';
import { armarHook, contratoABytes32 } from './mensaje.js';

export const messengerAbi = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
  'function remoteTokenMessengers(uint32 domain) view returns (bytes32)',
  'event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)',
]);

export type CodigoError = 'rpc' | 'ruta' | 'sin-usdc' | 'sin-gas' | 'permiso-fallo' | 'envio-fallo' | 'comision';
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

export const cliente = (red: Red): PublicClient =>
  createPublicClient({ chain: cadena(red), transport: http(red.rpc) }) as PublicClient;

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

/** Gas de permiso y envio juntos, redondeado hacia abajo: es para avisar a tiempo, no para cobrar. */
const GAS_DOS_FIRMAS = 200_000n;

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
export async function revisarOrigen(red: Red, cuenta: Address, amount: bigint, pub = cliente(red)): Promise<void> {
  const [, saldo, gas, precio] = await Promise.all([
    revisarRuta(red, pub),
    pub.readContract({ address: red.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [cuenta] }),
    pub.getBalance({ address: cuenta }),
    pub.getGasPrice(),
  ]);
  if (saldo < amount) throw new ErrorEnvio('sin-usdc', `Falta USDC en ${red.nombre}: hay ${Number(saldo) / 1e6}`);
  if (gas < precio * GAS_DOS_FIRMAS) throw new ErrorEnvio('sin-gas', `Falta ${red.gas} en ${red.nombre} para el envio`);
}

/** Sin hash: se va a pedir esa firma. Con hash: ya se envio. Sirve para guardar el avance antes de cada firma. */
export type Aviso = (paso: 'permiso' | 'quema', hash?: Hash) => void;

/**
 * Permiso por el monto exacto y quema.
 *
 * `reintento`: ya se pidio una firma igual (misma red, mismo monto, mismo id) y no
 * se sabe si salio. Mirar el nonce no basta: una cuenta inteligente puede enviar
 * sin moverlo. Lo que impide pagar dos veces es el permiso: se deja EXACTAMENTE en
 * el monto y despues se busca la primera. Si ya entro, se devuelve esa; si entra
 * mas tarde, gasta el permiso y la segunda falla sin mover dinero.
 */
export async function quemar(red: Red, wallet: WalletClient, e: Envio, avisar: Aviso = () => {}, reintento?: { desdeBloque: bigint }): Promise<Hash> {
  const pub = cliente(red);
  const account = wallet.account;
  if (!account) throw new Error('La billetera no tiene cuenta');
  const anterior = (alMenos = 0n) => (reintento ? buscarQuema(red, account.address, e.destino, e.id, reintento.desdeBloque, alMenos) : null);
  const yaSalio = await anterior();
  if (yaSalio) return yaSalio;
  await revisarOrigen(red, account.address, e.amount, pub);
  let visto = 0n;
  const permiso = await pub.readContract({ address: red.usdc, abi: erc20Abi, functionName: 'allowance', args: [account.address, TOKEN_MESSENGER] });
  const chain = cadena(red);
  if (reintento ? permiso !== e.amount : permiso < e.amount) {
    avisar('permiso');
    const h = await wallet.writeContract({ account, chain, address: red.usdc, abi: erc20Abi, functionName: 'approve', args: [TOKEN_MESSENGER, e.amount] });
    avisar('permiso', h);
    const r = await pub.waitForTransactionReceipt({ hash: h, confirmations: 2 });
    if (r.status !== 'success') throw new ErrorEnvio('permiso-fallo', 'El permiso fallo');
    visto = r.blockNumber;
  }
  const entroMientras = await anterior(visto);
  if (entroMientras) return entroMientras;
  avisar('quema');
  const h = await wallet.writeContract({ account, chain, address: TOKEN_MESSENGER, abi: messengerAbi, functionName: 'depositForBurnWithHook', args: argsQuema(red, e) });
  avisar('quema', h);
  const r = await pub.waitForTransactionReceipt({ hash: h });
  if (r.status !== 'success') throw new ErrorEnvio('envio-fallo', 'El envio fallo en la red de origen; el USDC no se movio');
  return r.transactionHash;
}

/**
 * La quema de este envio dentro de un recibo. Se mira el evento de Circle y no a
 * quien se llamo: una cuenta inteligente (MetaMask) la manda por otro contrato.
 */
export function quemaEnRecibo(logs: Log[], destino: string, id: Hex): { amount: bigint; maxFee: bigint } | null {
  const hook = armarHook(destino, id);
  const propios = logs.filter((l) => l.address.toLowerCase() === TOKEN_MESSENGER.toLowerCase());
  return parseEventLogs({ abi: messengerAbi, eventName: 'DepositForBurn', logs: propios })
    .find((l) => l.args.hookData.toLowerCase() === hook)?.args ?? null;
}

/**
 * Busca en la cadena un envio cuyo hash se perdio (se cerro la app justo despues
 * de firmar). El id va en el hook, asi que no se confunde con otro envio.
 * `alMenos`: bloque que el RPC ya tiene que conocer; si va atras, null no significa nada.
 */
export async function buscarQuema(red: Red, cuenta: Address, destino: string, id: Hex, desdeBloque: bigint, alMenos = 0n): Promise<Hash | null> {
  const pub = cliente(red);
  const hook = armarHook(destino, id);
  // Sin cache: viem repite el ultimo bloque unos segundos y se perderian los nuevos.
  const fin = await pub.getBlockNumber({ cacheTime: 0 });
  if (fin < alMenos || fin < desdeBloque) throw new ErrorEnvio('rpc', `El RPC de ${red.nombre} va atrasado`);
  for (let desde = desdeBloque; desde <= fin; desde += red.tramo) {
    const tope = desde + red.tramo - 1n;
    const hasta = tope < fin ? tope : fin;
    const eventos = await pub.getContractEvents({
      address: TOKEN_MESSENGER, abi: messengerAbi, eventName: 'DepositForBurn',
      args: { depositor: cuenta, burnToken: red.usdc }, fromBlock: desde, toBlock: hasta,
    });
    const mio = eventos.find((x) => x.args.hookData?.toLowerCase() === hook);
    if (mio) return mio.transactionHash;
  }
  return null;
}
