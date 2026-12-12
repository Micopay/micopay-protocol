# Recibos anclados con Nirium (todo el flujo)

## Para que sirve

El acuerdo de un trade es en pesos: dos personas quedan por "quinientos pesos", no por
"159.9 XLM" (`assetRate.service.ts`). La cadena solo ve el activo que bloqueo el escrow. Todo lo
demas vive en la base de MicoPay: la tasa y su fuente, quien confirmo la entrega del efectivo, los
reclamos, las disputas y como se resolvieron, y las decisiones del filtro de KYC y de antiabuso.
En una disputa, la unica prueba es una tabla que MicoPay puede editar.

Con los recibos, **cada evento de las dos bitacoras** queda firmado con la llave de MicoPay y su
hash anclado en Nirium Audit Trail. Despues cualquiera (un comercio, un usuario, un auditor) puede
comprobar que lo que MicoPay muestra es lo que se firmo en ese momento, y que no se borro, cambio
ni metio ningun evento.

## Que se ancla

| Bitacora | Cuando | Que entra en el hash |
|---|---|---|
| `audit_log` (trades) | cada evento: creacion con la tasa congelada, lock, entrega de efectivo, reclamos, disputa, revelacion, completado, reembolso, cancelacion | el evento (estados, actor, fecha, `metadata`) y una foto del acuerdo en ese momento: pesos, comisiones, activo, tasa y su fuente, stroops, tx de lock y de release |
| `platform_risk_events` | cada evento: filtro de KYC, antiabuso, suspensiones, disputas resueltas, cuentas borradas | el evento (accion, entidad, actor, fecha, `details`) |

**Cadenas.** Cada recibo lleva el sha-256 del recibo anterior: uno por trade y uno global para la
plataforma. Si alguien cambia un registro, borra uno de en medio o mete uno despues, la cadena se
rompe. Va en el orden en que se anclan (el de insercion: la cola por trade es secuencial), no en el
de `occurred_at`, porque `NOW()` repite la hora dentro de una transaccion.

**Donde se guarda.** En la tabla nueva `nirium_receipts` (migracion `20261213120000_nirium_receipts`):
CID, hash y el registro exacto. Es de solo agregar, con el mismo trigger que las bitacoras; las
bitacoras no se modifican.

## Que sale de MicoPay

Solo: el sha-256, la llave publica que firmo, la firma ed25519, un tag sin datos de personas
(`micopay:trade:<trade_id>` o `micopay:platform:<accion>`) y, en trades, el hash de la tx.
**El registro completo no sale**, y con el ningun dato personal.

**Nadie puede adivinar el registro desde el hash.** Cada registro lleva un `nonce` de 32 bytes al
azar. Sin el, el hash de un trade de 500 pesos se podria encontrar probando montos; con el, el hash
no dice nada hasta que alguien tenga el registro completo (que solo guarda MicoPay). Es el mismo
criterio que `sealRecord()` de nirium 0.24.0.

**Dentro de una transaccion.** `insertTradeAuditEvent` y `logAuditEvent` pueden correr dentro de
`withTransaction`. El recibo lee el evento con su propia conexion: si todavia no hay COMMIT, lo
vuelve a buscar (200 ms, 1 s, 3 s). Si hubo ROLLBACK, el evento nunca aparece y no se ancla nada.

No toca el escrow, no firma ni libera fondos y no usa llaves de usuarios. Corre **despues** de
guardar cada evento, en segundo plano: ningun flujo lo espera ni ve sus errores.

## Encenderlo

| Variable | Valor |
|---|---|
| `NIRIUM_RECEIPT_SECRET` | Llave `S...` **solo para firmar recibos**, distinta de las del escrow. Con ella se enciende. Va en Secrets Manager como las demas. |
| `NIRIUM_RECEIPTS_ENABLED` | `false` lo apaga aunque la llave exista. |
| `NIRIUM_NODE_URL` | Por defecto el nodo de testnet (`https://nirium-agent.fly.dev`). Mainnet: `https://nirium-agent-mainnet.fly.dev`, solo a proposito. |

Y `npm run migrate`.

**Lo que no se ancla al momento** (Nirium no respondio, limite de peticiones, o eventos de antes
de encenderlo) lo ancla en orden:

```sh
npm run nirium:receipts-backfill
# NIRIUM_BACKFILL_DELAY_MS=3500 (pausa entre anclajes)  NIRIUM_BACKFILL_LIMIT=500 (por corrida)
```

Hoy el nodo publico de Nirium limita las anclas anonimas por minuto; con mucho volumen conviene
correr el backfill con su pausa o pedir a Nirium un limite mayor.

## Panel de administracion

`GET /api/admin/trades/:id/receipts` devuelve cada evento del trade en orden, con su recibo, y el
estado de la cadena:

```json
{
  "trade_id": "…",
  "events": [
    { "event_id": "…", "from": "unknown", "to": "pending", "at": "…", "receipt": { "cid": "Qm…", "sha256": "…", "verify_url": "https://nirium.xyz/verify?cid=Qm…", "record": { "trade": { "agreement": { "amount_mxn": "500.00" }, "rate": { "rate_mxn": "3.1268270" } } } } },
    { "event_id": "…", "from": "pending", "to": "locked", "at": "…", "receipt": { "cid": "Qm…" } }
  ],
  "chain": { "ok": true, "broken_at": null, "missing": 0 }
}
```

En una disputa, el panel muestra el acuerdo en pesos tal como se firmo en cada paso, el boton
"verificar" y si la cadena esta entera.

## Ejemplos reales (testnet de Nirium, 12 dic 2026, llave de prueba, ya con nonce)

**Solo el servicio** (`npm run nirium:receipt-example`): tres eventos encadenados de un trade de 500 pesos.

- creado: `QmbPQyBAXVQcw6oSGxPJDZd6XNkmMmzYcxTa6h11jApoNE`
- bloqueado (prev = el anterior): `QmcZye7oN34qRXbjQuRE7qJqaoBH9TAAGhFuo51Cs9Pfne`
- completado: `Qmeksj2Fj6rv3PaCsNFYobtx5GXi18Ugrb5a1Zfsm94vmc`

**El flujo real**, con `insertTradeAuditEvent` y `logAuditEvent` sobre el store en memoria de los
tests: creacion, lock, entrega de efectivo, revelacion y completado (5 recibos encadenados,
`chain.ok = true`, 0 faltantes) y una disputa resuelta en la cadena de plataforma.

Verifica cualquiera en https://nirium.xyz/verify?cid=QmbPQyBAXVQcw6oSGxPJDZd6XNkmMmzYcxTa6h11jApoNE

## Verificar a mano

Recalcula el sha-256 del registro con `canonicalJson` y compara con `content_sha256` del documento
anclado; la firma de `agent.signature` verifica con `agent.key` sobre el texto exacto
`agent.statement` (`nirium-audit-v1:<sha256>`); y el `prev` de cada registro es el hash del recibo
anterior de su cadena (`checkChain`).
