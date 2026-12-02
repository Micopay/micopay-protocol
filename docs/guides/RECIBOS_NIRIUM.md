# Recibos de trade anclados con Nirium (opcional)

**Estado:** propuesta. El servicio existe y tiene pruebas, pero **no esta conectado** al flujo del
trade y viene **apagado por defecto**. Conectarlo es un paso aparte (ver "Donde se conectaria").

## Para que sirve

El acuerdo de un trade es en pesos: dos personas quedan por "quinientos pesos", no por
"159.9 XLM" (`assetRate.service.ts`). La cadena solo ve el activo que bloqueo el escrow. La tasa,
de donde salio y quien confirmo cada paso viven en la base de MicoPay. En una disputa, la unica
prueba es una tabla que MicoPay puede editar.

Con un recibo, MicoPay firma con **su propia llave** el hash de lo acordado y lo ancla en Nirium
Audit Trail. Despues cualquiera (un comercio, un usuario, un auditor) puede comprobar que el
registro que MicoPay guarda es el mismo que se firmo ese dia: si alguien cambia un campo, el hash
ya no coincide.

Dos recibos por trade:

| Cuando | Que entra en el hash |
|---|---|
| Al bloquear (`trade.lock`) | monto en pesos, comision, activo, tasa congelada y su fuente, stroops bloqueados, tx del lock |
| Al cerrar (`trade.close`) | estado final, tx de lock y release, y la secuencia de estados de `audit_log` (sin `metadata`) |

## Que sale de MicoPay

Solo: el sha-256, la llave publica que firmo, la firma ed25519, un tag y el hash de la tx.
**El registro completo no sale** y no viaja ningun dato personal. Por eso MicoPay guarda el
registro (o lo puede reconstruir de la base) para verificar despues.

El servicio no toca el escrow, no firma ni libera fondos, no usa llaves de usuarios y **nunca
lanza**: si Nirium no responde devuelve `{ ok: false, reason }` y el trade sigue igual.

## Ejemplo real

```sh
cd micopay/backend
npm run nirium:receipt-example
```

Corrido el 1 dic 2026 contra el nodo de **testnet** de Nirium, con una llave de prueba creada en
memoria (sin trade ni tx real detras):

```
Registro (se queda en MicoPay):
{"agreement":{"amount_mxn":"500","platform_fee_mxn":"5"},"escrow":{"amount_stroops":"1599065123","lock_tx":null},"kind":"trade.lock","network":"testnet","rate":{"asset":"XLM","locked_at":"2026-12-02T03:07:52.786Z","rate_mxn":"3.1268270","source":"example"},"trade_id":"example-0001","v":"micopay-trade-receipt-v1"}

sha-256 (lo unico que sale): de1588be0e43fff2c020edf5b8dec932cd8b1c57646cace1a5d4056ce683a37c
Firmado por: GAJ7ECCXYAPDPPY5ICPELSYBEGIHCU6UDS7EKINGB2L6TEMI6QVGPYGE
CID: QmbH5qJNq1tdiGuTejz9We1QHKtbETcaMbYtBDpEGKiYZZ
Verificar: https://nirium.xyz/verify?cid=QmbH5qJNq1tdiGuTejz9We1QHKtbETcaMbYtBDpEGKiYZZ
```

Para comprobarlo a mano: recalcula el sha-256 del registro con `canonicalJson` y compara con
`content_sha256` del documento anclado; la firma de `agent.signature` verifica con `agent.key`
sobre el texto exacto `agent.statement` (`nirium-audit-v1:<sha256>`).

## Configuracion

| Variable | Valor |
|---|---|
| `NIRIUM_RECEIPTS_ENABLED` | `true` para encender. Cualquier otro valor lo deja apagado. |
| `NIRIUM_RECEIPT_SECRET` | Llave `S...` **solo para firmar recibos**, distinta de las del escrow. Va en Secrets Manager como las demas. |
| `NIRIUM_NODE_URL` | Por defecto el nodo de testnet (`https://nirium-agent.fly.dev`). Mainnet: `https://nirium-agent-mainnet.fly.dev`, solo a proposito. |

## Donde se conectaria (no incluido en este PR)

- **Lock:** despues de confirmar el bloqueo en cadena (el evento `locked` del dispatcher, cuando
  la fila ya tiene `lock_tx_hash`), con `buildLockRecord` desde la fila de `trades`.
- **Cierre:** despues de `completed`, `refunded` o `cancelled`, con `buildCloseRecord` y
  `getTradeAuditTrail(tradeId)`.
- Guardar el `cid` junto al trade (una columna nueva, con su migracion) para mostrarlo en el
  panel de administracion con su link de verificacion.

Siempre sin `await` bloqueante sobre el flujo del dinero: el anclaje es un efecto lateral.
