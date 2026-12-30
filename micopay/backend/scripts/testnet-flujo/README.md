# Flujo en testnet: una operación liberada y una reembolsada

`flujo.ts` repite contra el backend de testnet (`https://api-testnet.micopay.app`) las dos operaciones de la evidencia del Instaward, con los mismos endpoints y la misma firma local que usa la app. Sirve para volver a hacerlas si testnet se reinicia y borra las cuentas o las transacciones.

Las llaves son de testnet y viven fuera del repo (ver el encabezado de `flujo.ts`). El script nunca las imprime y rechaza cualquier transacción que no sea de testnet.

## Requisitos

- Dos agentes de prueba registrados en testnet, con sus llaves en `~/.micopay/testnet-agentes.json`: uno listo para operar (con XLM y la línea de USDC de Circle `GBBD47IF…FLA5`; hasta el 2026-12-29 era el emisor de pruebas `GADK7SUS…JSHG`) y otro sin esa línea.
- Desde `micopay/backend`, con las dependencias instaladas (`npm ci`).

Los ejemplos usan `listo` y `sin_usdc` como nombres de agente y `<agente_listo>` / `<agente_sin_usdc>` como sus ids en MicoPay.

## 1. Cliente de prueba

```bash
npx tsx scripts/testnet-flujo/flujo.ts cliente alta cliente_prueba
```

Crea la cuenta con friendbot y la registra. Imprime su id.

## 2. Operación liberada (USDC, depósito)

En un depósito el agente bloquea y el cliente libera.

```bash
npx tsx scripts/testnet-flujo/flujo.ts cliente crear deposit USDC <agente_listo>   # imprime el id
npx tsx scripts/testnet-flujo/flujo.ts agente listo bloquear <id>
npx tsx scripts/testnet-flujo/flujo.ts agente listo efectivo <id>
npx tsx scripts/testnet-flujo/flujo.ts cliente trustline
npx tsx scripts/testnet-flujo/flujo.ts cliente liberar <id>
npx tsx scripts/testnet-flujo/flujo.ts cliente ver <id>        # lock y release con su hash
```

## 3. Operación reembolsada por plazo (XLM, retiro)

En un retiro el cliente bloquea. El reembolso solo entra cuando vence el plazo del contrato (120 minutos); antes, el contrato lo rechaza.

```bash
npx tsx scripts/testnet-flujo/flujo.ts cliente crear cashout XLM <agente_sin_usdc>
npx tsx scripts/testnet-flujo/flujo.ts cliente bloquear <id>
# esperar a que venza el plazo
npx tsx scripts/testnet-flujo/flujo.ts cliente reembolsar <id>
npx tsx scripts/testnet-flujo/flujo.ts cliente ver <id>        # lock y refund con su hash
```

Cada hash se abre en `https://stellar.expert/explorer/testnet/tx/<hash>`. La consola de testnet (`admin-testnet.micopay.com.mx`) muestra las dos operaciones con el estado de MicoPay junto al del contrato.

## Ejecución del 2026-12-22

| Operación | Escrow | Bloqueo | Desenlace |
| --- | --- | --- | --- |
| Liberada · 4.9078115 USDC | `CALS46…UDH3` | [f1b11d0f…](https://stellar.expert/explorer/testnet/tx/f1b11d0f9d2734ce4cdcfaaa0e3def9d3b22bb4403cce49a101e7fc95b831695) | [b6e6168e…](https://stellar.expert/explorer/testnet/tx/b6e6168edca9de15c25178ba5bff2f49c4860f13250fa752f257cf703eac483d) |
| Reembolsada · 43.9047779 XLM | `CCX5E4…6GU4` | [30917cba…](https://stellar.expert/explorer/testnet/tx/30917cbaa573863254bd4af14236874861265a272ee384aed6a3e9d78f3b4c46) | [e220059a…](https://stellar.expert/explorer/testnet/tx/e220059a9ad750f6a9fd7e61d3c6bfcf4d16bfbfe8d454cc80f211074d863e0b) |
