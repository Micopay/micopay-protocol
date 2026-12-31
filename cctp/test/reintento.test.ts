/**
 * El reintento contra una cadena simulada con sus reglas: el permiso se gasta al
 * quemar y una quema sin permiso falla. En todos los casos sale UN solo pago.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createWalletClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, numberToHex, pad, parseAbiParameters, type Hash, type Hex } from 'viem';

const CUENTA = '0x8E02CEb46daF88b0c2fcc180cf618b74E0bDD6E2' as const;
const G = 'GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T';
const ID = `0x${'11'.repeat(16)}` as Hex;
const E1 = { amount: 1_000_157n, maxFee: 157n, destino: G, id: ID };

type Tx = { hash: Hash; to: string; data: Hex };
const c = { bloque: 100n, permiso: 0n, gas: 10n ** 18n, n: 0, pendientes: [] as Tx[], recibos: new Map<Hash, object>(), logs: [] as { blockNumber: Hex; address: string }[], /** Bloques que el nodo de eventos va atras, y consultas que tarda en alcanzar. */ atraso: 0n, alcanza: 99, /** Limite que la persona escribe en su billetera. */ limite: null as null | bigint, quemas: 0, /** Lo que pasa justo despues de minar un permiso. */ trasPermiso: null as null | (() => void) };

const servidor = createServer(async (req, res) => {
  let s = ''; for await (const x of req) s += x;
  const uno = (q: { id: number; method: string; params: any[] }) => ({ jsonrpc: '2.0', id: q.id, result: responder(q.method, q.params) });
  const q = JSON.parse(s);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(q) ? q.map(uno) : uno(q)));
});
await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
process.env.RPC_BASE = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
const { REDES, STELLAR, TOKEN_MESSENGER } = await import('../src/redes.js');
const { ErrorEnvio, autorizar, messengerAbi, quemar } = await import('../src/quema.js');
const { contratoABytes32 } = await import('../src/mensaje.js');
const red = REDES.base;

function minar(tx: Tx) {
  c.bloque += 1n;
  const base = { transactionHash: tx.hash, transactionIndex: '0x0', blockHash: pad('0x1'), blockNumber: numberToHex(c.bloque), logIndex: '0x0', removed: false };
  let ok = true;
  const logs: object[] = [];
  if (tx.to.toLowerCase() === red.usdc.toLowerCase()) {
    c.permiso = c.limite ?? (decodeFunctionData({ abi: erc20Abi, data: tx.data }).args![1] as bigint);
    const log = { ...base, address: red.usdc, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Approval', args: { owner: CUENTA, spender: TOKEN_MESSENGER } }), data: pad(numberToHex(c.permiso)) };
    logs.push(log); c.logs.push(log);
  } else {
    const [amount, dominio, receptor, token, llamador, maxFee, umbral, hook] = decodeFunctionData({ abi: messengerAbi, data: tx.data }).args as readonly [bigint, number, Hex, Hex, Hex, bigint, number, Hex];
    if (c.permiso < amount) ok = false;
    else {
      c.permiso -= amount; c.quemas++;
      const log = { ...base, address: TOKEN_MESSENGER, topics: encodeEventTopics({ abi: messengerAbi, eventName: 'DepositForBurn', args: { burnToken: token, depositor: CUENTA, minFinalityThreshold: umbral } }),
        data: encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint32, bytes32, bytes32, uint256, bytes'), [amount, receptor, dominio, receptor, llamador, maxFee, hook]) };
      logs.push(log); c.logs.push(log);
    }
  }
  c.recibos.set(tx.hash, { ...base, status: ok ? '0x1' : '0x0', logs, from: CUENTA, to: tx.to, gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', logsBloom: '0x', type: '0x2', contractAddress: null });
}
function responder(m: string, p: any[]): unknown {
  switch (m) {
    case 'eth_chainId': return numberToHex(red.chainId);
    case 'eth_blockNumber': c.bloque += 1n; return numberToHex(c.bloque);
    case 'eth_gasPrice': return numberToHex(1_000_000_000);
    case 'eth_getBalance': return numberToHex(c.gas);
    case 'eth_getTransactionReceipt': return c.recibos.get(p[0]) ?? null;
    case 'eth_getTransactionByHash': return c.recibos.has(p[0]) ? { hash: p[0], from: CUENTA, nonce: '0x1', blockNumber: '0x1', input: '0x', value: '0x0', gas: '0x1', type: '0x2' } : null;
    case 'eth_getLogs': {
      if (c.alcanza-- <= 0) c.atraso = 0n;
      const dirs = [p[0].address].flat().map((a: string) => a.toLowerCase());
      return c.logs.filter((l) => dirs.includes(l.address.toLowerCase()) && BigInt(l.blockNumber) <= c.bloque - c.atraso
        && BigInt(l.blockNumber) >= BigInt(p[0].fromBlock) && BigInt(l.blockNumber) <= BigInt(p[0].toBlock));
    }
    case 'eth_call': {
      if (p[0].to.toLowerCase() === TOKEN_MESSENGER.toLowerCase()) return contratoABytes32(STELLAR.tokenMessengerMinter);
      return pad(numberToHex(decodeFunctionData({ abi: erc20Abi, data: p[0].data }).functionName === 'allowance' ? c.permiso : 50_000_000n));
    }
    default: throw new Error(m);
  }
}
const firmadas: string[] = [];
const wallet = createWalletClient({ account: CUENTA, transport: custom({
  async request({ method, params }: { method: string; params: any }) {
    if (method !== 'eth_sendTransaction') return responder(method, params);
    const tx = { hash: pad(numberToHex(++c.n + 0xabc)) as Hash, to: params[0].to as string, data: params[0].data as Hex };
    const permiso = tx.to.toLowerCase() === red.usdc.toLowerCase();
    firmadas.push(permiso ? 'permiso' : 'quema');
    minar(tx);
    if (permiso) c.trasPermiso?.();
    return tx.hash;
  },
}, { retryCount: 0 }) });

/** Un primer envio que se firmo y quedo sin minar. */
async function dejarPendiente(): Promise<() => void> {
  Object.assign(c, { bloque: 100n, permiso: E1.amount, recibos: new Map(), logs: [], quemas: 0, trasPermiso: null, atraso: 0n, alcanza: 99, limite: null });
  firmadas.length = 0;
  let tx: Tx | null = null;
  const colgada = createWalletClient({ account: CUENTA, transport: custom({
    async request({ method, params }: { method: string; params: any }) {
      if (method !== 'eth_sendTransaction') return responder(method, params);
      tx = { hash: pad('0xf1') as Hash, to: params[0].to, data: params[0].data }; throw new Error('se cerro la app');
    },
  }, { retryCount: 0 }) });
  await assert.rejects(quemar(red, colgada, E1), /se cerro la app/);
  assert.ok(tx);
  return () => minar(tx!);
}
const otraVez = () => quemar(red, wallet, E1, () => {}, { desdeBloque: 100n });

test('el primero nunca salio: el reintento paga una vez y sin otro permiso', async () => {
  await dejarPendiente();
  await otraVez();
  assert.deepEqual([c.quemas, firmadas], [1, ['quema']]);
});
test('el primero ya habia entrado: se devuelve ese y no se pide nada', async () => {
  const entrar = await dejarPendiente();
  entrar();
  assert.equal(await otraVez(), pad('0xf1'));
  assert.deepEqual([c.quemas, firmadas], [1, []]);
});
test('el primero entra despues: falla sin mover dinero', async () => {
  const entrar = await dejarPendiente();
  await otraVez(); entrar();
  assert.equal(c.quemas, 1);
  assert.equal((c.recibos.get(pad('0xf1')) as { status: string }).status, '0x0');
});
test('la persona habia subido el permiso en su billetera: se baja al monto exacto antes', async () => {
  const entrar = await dejarPendiente();
  c.permiso = 10n ** 30n;
  await otraVez(); entrar();
  assert.deepEqual([c.quemas, firmadas], [1, ['permiso', 'quema']]);
});
test('con permiso de mas, el primero entra justo antes o despues de bajarlo', async () => {
  let entrar = await dejarPendiente();
  c.permiso = 10n ** 30n;
  c.trasPermiso = entrar;
  assert.equal(await otraVez(), pad('0xf1'));
  assert.deepEqual([c.quemas, firmadas], [1, ['permiso']]);
});
test('el nodo de eventos va atras: no se firma hasta que lo alcanza, y entonces aparece el primero', async () => {
  const entrar = await dejarPendiente();
  entrar();
  c.atraso = 60n; c.alcanza = 3;
  assert.equal(await otraVez(), pad('0xf1'));
  assert.deepEqual([c.quemas, firmadas], [1, ['permiso']]);
});
test('si la persona sube el limite al reintentar, se detiene', async () => {
  await dejarPendiente();
  c.permiso = 0n; c.limite = 10n ** 30n;
  await assert.rejects(otraVez(), (e) => e instanceof ErrorEnvio && e.codigo === 'permiso-distinto');
  assert.deepEqual([c.quemas, firmadas], [0, ['permiso']]);
});
test('sin gas para las dos firmas se detiene antes de pedirlas', async () => {
  await dejarPendiente();
  c.gas = 1000n;
  await assert.rejects(otraVez(), (e) => e instanceof ErrorEnvio && e.codigo === 'sin-gas');
  c.gas = 10n ** 18n;
  assert.deepEqual([c.quemas, firmadas], [0, []]);
});
test('en dos pasos: autorizar deja el monto exacto, no lo pide dos veces, y el pago usa ese permiso', async () => {
  await dejarPendiente();
  c.permiso = 10n ** 30n;
  await autorizar(red, wallet, E1.amount);
  await autorizar(red, wallet, E1.amount);
  assert.deepEqual([c.permiso, firmadas], [E1.amount, ['permiso']]);
  await otraVez();
  assert.deepEqual([c.quemas, firmadas], [1, ['permiso', 'quema']]);
  c.limite = 5n;
  await assert.rejects(autorizar(red, wallet, E1.amount), (e) => e instanceof ErrorEnvio && e.codigo === 'permiso-distinto');
});
test('dos navegadores con el mismo envio: aunque los dos paguen, sale uno', async () => {
  const entrar = await dejarPendiente();
  await autorizar(red, wallet, E1.amount);
  await Promise.all([otraVez(), Promise.resolve().then(entrar)]).catch((e) => assert.equal((e as { codigo?: string }).codigo, 'envio-fallo'));
  assert.equal(c.quemas, 1);
});
test.after(() => { servidor.closeAllConnections(); servidor.close(); });
