# MicoPay — paso a mainnet (escrow en USDC)

Guía para el día en que la cuenta de plataforma tenga XLM. Todo lo que no
necesita fondos ya está hecho y probado (ver "Ensayo").

## Valores fijos

| Qué | Valor |
|---|---|
| Cuenta de plataforma (mainnet) | `GBJBANDW2HTOTULIDH4CWSIEXXSGVTJTR2IFEIRJCQDX3NXDP63KQ6DK` (alias `micopay-platform-mainnet` del CLI `stellar`, solo en la PC de Eric). Despliega y es admin del contrato |
| Wallet de comisiones (mainnet) | `GAWD45BR2N5RAWURAYLUWZIGPFVD6QR4SVU3ZGK3G3HUE7H5E3KSBVFA` (con trustline de USDC) |
| USDC (Circle) | `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` |
| SAC de USDC | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` (verificado en cadena 2026-10-07) |
| RPC | `https://mainnet.sorobanrpc.com` (respaldo: `https://soroban-rpc.mainnet.stellar.gateway.fm`, `https://rpc.lightsail.network`) |
| SAC de XLM | `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA` (derivado con el SDK) |
| Escrow USDC (mainnet) | `CBEGY3H4JXQZV5ROWMD2BKT2F2FQPBCBTO6SLICHIOUPH2XTGRTNDPZL` (2026-12-07, WASM `33232d176277b79285eff074a02c7335906b70a2c6bdea82a1a81269c5a09122` por hash, tx `cd0132efcdbf79b9091536fac07534112f97059b2fb46d345572baa546c89074`) |
| Escrow XLM (mainnet) | `CCM4E3DA6QKAQOJYHH5UQ3AFXIUVYDDTBWTPLKAHYJK6ASATVVZZP3KO` (mismo WASM) |

## 1. Contrato

Requiere el fix de `lock` (PR #420) en main.

Dos cuentas, cada una con su llave en un lugar distinto:

| Cuenta | Qué hace | Dónde vive la llave |
|---|---|---|
| Plataforma (`SOURCE`, `micopay-platform-mainnet`) | Despliega, es `admin` del contrato y firma lo que firma el backend | CLI `stellar` de Eric y `PLATFORM_SECRET_KEY` del backend |
| Wallet de comisiones (`PLATFORM_WALLET`) | Recibe la comisión de cada `release` (`platform_wallet` en el constructor) | Fuera de línea. Nunca en el backend, en AWS ni en este script |

Recibir no requiere firma, así que la wallet de comisiones no necesita estar
en ningún servidor. El constructor fija admin, token y wallet de comisiones en
la misma transacción de despliegue: la wallet tiene que existir antes.

Orden:

1. Crear la cuenta fría fuera de línea y fondearla con XLM (reserva base más
   la de la trustline).
2. Agregarle la trustline de USDC (`USDC:GA5Z…KZVN`), firmada con la llave
   fría fuera de línea. El script solo la revisa (código y emisor), no la crea.
3. Correr el script con su dirección pública:

```bash
cd micopay/contracts
NETWORK=PUBLIC WASM_HASH=<sha256 completo> PLATFORM_WALLET=G... TOKEN=USDC bash deploy-mainnet.sh
```

- `NETWORK` va siempre explícita (`PUBLIC` o `TESTNET`).
- Con `WASM_HASH` el script no compila ni sube nada: descarga el WASM que ya
  está en la red, comprueba que tiene exactamente ese hash y despliega con
  `--wasm-hash`. Sin `WASM_HASH`, compila `escrow/` y lo sube.
- Al final lee la instancia y compara el hash del WASM, el admin, el SAC y la
  wallet de comisiones. Si algo no coincide, falla y la instancia no se
  registra.
- Sin `PLATFORM_WALLET` el script se detiene. `ALLOW_HOT_PLATFORM_WALLET=1`
  (la comisión llega a `SOURCE`) solo se acepta con `NETWORK=TESTNET`.
- Prueba sin red ni fondos: `bash tests/deploy-mainnet.test.sh`.

## 2. Backend (dos servicios, la misma imagen)

| | testnet | mainnet |
|---|---|---|
| Dominio | `api-testnet.micopay.app` | `api.micopay.app` |
| Base | `micopay` (la actual) | `micopay_mainnet` (mismo RDS) |
| `STELLAR_NETWORK` | `TESTNET` | `PUBLIC` |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` | RPC de arriba |
| `ESCROW_CONTRACTS` | `USDC=CALS…,XLM=CCX5…` (ver TESTNET.md) | `USDC=<paso 1>,XLM=<paso 1>` |
| `ESCROW_LEGACY_CONTRACT_ID` | `CB4M…LO3HZ` | — |
| `ESCROW_DECLINE_CONTRACT_IDS` | `CALS…,CCX5…` | IDs nuevos desplegados en el paso 1 |
| `ESCROW_ASSET` (default) | `XLM` | `USDC` |
| `SEED_DEMO_DATA` | `true` | `false` |
| Secretos SSM | `/micopay/prod/*` | `/micopay/mainnet/*`: `DATABASE_URL`, `JWT_SECRET` y `SECRET_ENCRYPTION_KEY` nuevos, `PLATFORM_SECRET_KEY` de mainnet |

`MXNE_CONTRACT_ID` ya es opcional. Cada operacion congela su contrato en
`trades.escrow_contract_id` (migracion `20261007120000`): no cambiar el contrato
de un activo mientras haya operaciones abiertas en el anterior. Pasos: crear la base y migrarla, los
parametros SSM, la task definition `micopay-backend-mainnet`, el target group
y la regla por host en el listener 443 del ALB de produccion, el servicio, y el DNS
de `api-testnet` en Cloudflare.

## 3. Agente de la demo

```bash
cd micopay/backend
MICOPAY_NETWORK=mainnet npx tsx scripts/demo-agent/bot.ts setup   # imprime la direccion a fondear
# mandarle ~3 XLM, volver a correr setup (crea la trustline de USDC)
# activar el KYC por SQL en micopay_mainnet, como agente_demo_rgjo
MICOPAY_NETWORK=mainnet npx tsx scripts/demo-agent/bot.ts run
```

## 4. APK

`npm run build:mainnet` en `micopay/frontend` (`.env.mainnet`: `PUBLIC`,
`VITE_ESCROW_ASSETS=USDC,XLM` con USDC por defecto, `api.micopay.app`). La billetera del cliente
necesita XLM, trustline de USDC y los USDC a retirar.

## Ensayo (testnet, 2026-10-07)

`backend/scripts/ensayo-usdc/ensayo.ts` emite un "USDC" propio en testnet,
despliega el escrow con `deploy-mainnet.sh` y recorre un retiro de $500 por la
API contra el backend local con `ESCROW_ASSET=USDC`. Resultado: lock, QR,
merchant-confirm y release confirmados; el agente recibio 27.8111295 USDC, la
plataforma 0.2224890 y el cliente pago 28.0336185 (tasa 17.978).
Release: https://stellar.expert/explorer/testnet/tx/2e54495a55d108ca12b77623106bcdf0b503ff17a3123b241d07d91824ae73eb

Pendiente conocido: H5, el contrato no cobra la comision del agente
(`docs/PLAN_COMISIONES_EFECTIVO_2026-09-24.md`).

Ensayo multiactivo (mismo dia): un backend con `ESCROW_CONTRACTS=USDC=CDUI…,XLM=CBFD…`
cerro un retiro en USDC y otro en XLM; cada operacion quedo con su contrato en
`escrow_contract_id`. Release XLM:
https://stellar.expert/explorer/testnet/tx/dab63527af17a85c1b354d0d944d484130b71bab31b45178b54ed886576b123c
