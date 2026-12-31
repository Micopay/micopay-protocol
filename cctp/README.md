# USDC from another network to cash

> **Update, December 31, 2026: it now works on mainnet from Base.** Two real
> payments of 1 USDC reached Stellar in 18 and 10 seconds:
> [`b973fe66…73c6`](https://stellar.expert/explorer/public/tx/b973fe6611d1d1c8729e5390f62fdc3f4d1dacc7811144fa8c341d115b3473c6) and
> [`1713f2d7…b676`](https://stellar.expert/explorer/public/tx/1713f2d7c18168059c80c5de4a5b7f9c59d9490304fbc5d2d5ce570723e1b676).
> Both were paid with MetaMask from a phone. The app now also reserves the link
> with the service before each signature. Only our own accounts can receive on
> mainnet for now, and the other four networks have no transfer yet. Where the
> text below differs, this note is the current one.
> [Summary and evidence](../README.md#new-for-stellar-hacks-full-orbit).

MicoPay turns digital dollars into cash through nearby agents, with the money locked in a Soroban escrow until the handoff. Until now it only worked if your USDC was already on Stellar.

This adds a way in: **USDC on Base, Ethereum, Avalanche, Arbitrum or Polygon arrives in your own Stellar account through Circle's CCTP V2, and that same USDC is locked in the escrow to get cash.** There are two ways in, and they are separate:

- **Cash out:** in the cash-out screen, choose "USDC from another network", connect the wallet that holds it, and lock it for the agent when it arrives.
- **Payment link:** in Receive, create a link. Whoever pays uses USDC from the network they prefer and needs no MicoPay account. The money stays in your account; turning it into cash is a later choice.

Built for Stellar Hacks: Full Orbit. **Tested on testnet.**

**Who it is for:** people in Mexico who are paid in USDC on an EVM network and need pesos in hand, without an exchange or a bank account.

## Try it

- **Web:** [app.micopay.com.mx](https://app.micopay.com.mx). Choose Testnet in the network selector. A payment link opens on testnet by itself.
- **Transfer service:** [api-testnet.micopay.app/cctp/health](https://api-testnet.micopay.app/cctp/health)
- **To pay you need** a wallet with test networks and test USDC from [faucet.circle.com](https://faucet.circle.com). Wallets that only offer main networks are refused: Uniswap Wallet on Android answered that MicoPay asked for unsupported networks. A wallet connected by phone only shares the networks it already has, so Base Sepolia must be added to it first; the app shows the details to copy.

## Check it without keys or funds

```bash
cd cctp
npm ci
npm run verify
```

`verify` reads the transactions saved in `evidencia/` and checks them against public nodes: the USDC left through Circle's official contract, the message is addressed to that Stellar account, the same message was delivered on Stellar, the same account locked that USDC in the escrow, and the agent collected it with the matching secret. It prints PASA (pass) or FALLA (fail) for each check, with links.

`npm test` checks the message validator against five real testnet messages, one per network, and against altered ones. It also checks the service rules and, on a simulated chain, that a retry never pays twice.

## How it works

```
Your wallet (MetaMask)          Circle                 Stellar
  approve + burn USDC   ──►  signs the message  ──►  CctpForwarder.mint_and_forward
  depositForBurnWithHook                                 │
                                                          ▼
                              your G account  ──►  escrow.lock  ──►  escrow.release → agent
                                                   (you sign)        (with the secret in your QR)
```

- **Nobody holds your money in between.** The destination account travels inside the message Circle signs. The transfer service only pays the Stellar fee; it cannot redirect anything. If it goes down, anyone can finish the transfer: `npm run completar -- --red base --tx 0x… --destino G…`.
- **Every message is validated byte by byte** (`src/mensaje.ts`) before delivery: source network, token, forwarder, destination account and transfer id.
- **Checks come first.** The app checks the account, the trustline, the source balance, gas and open trades before asking for a signature.
- **It does not send twice.** Progress is saved before each signature. If the app closes right after signing, it looks for the transfer on-chain by its id before offering anything else.
- **The lock never fires on its own.** Creating the trade notifies the agent, so the person confirms it once the USDC has arrived.

| Path | What it is |
|---|---|
| `src/redes.ts` | The five networks: domain, USDC contract, speed |
| `src/quema.ts` | Fee, permission and burn on the source network |
| `src/mensaje.ts` | Hook for the forwarder and message validation |
| `src/relayer.ts` | Wait for Circle, renew expired messages, deliver on Stellar |
| `src/servicio.ts` | Small service the app uses to track transfers, one per network |
| `src/motor.ts` | Its rules: what is accepted, delivered and retried |
| `src/verify.ts` | Checks the evidence |
| `../micopay/frontend/src/components/otraRed/` | The screens |

## Evidence on testnet

<!-- evidencia -->
5 USDC sent from Base Sepolia on December 29, 2026, then locked and released in the escrow. Handing over the cash is simulated: the test agent claims with the secret from the QR code.

| Step | Transaction |
|---|---|
| Burn on Base Sepolia (5.000781 USDC) | [`0x18518611…04816`](https://sepolia.basescan.org/tx/0x185186112ef11eb64ee3ed89e9abe8a1b06b961c2e47750577f460181fa04816) |
| Mint on Stellar (5.000131 USDC arrived) | [`7288a0cb…8fa47`](https://stellar.expert/explorer/testnet/tx/7288a0cb6435985094aca426de3b32538d834ca9ff89cf47cb5c2b498658fa47) |
| Lock in the escrow, by the same account | [`02e0f33f…acdace`](https://stellar.expert/explorer/testnet/tx/02e0f33f8a17c266af035a88ba2ee9f3a829dce2c3d41bc6d02acb31566cdace) |
| Release to the agent | [`31d1cf29…bee71`](https://stellar.expert/explorer/testnet/tx/31d1cf2930fc9be881bed32f5d598c4826f88adff865e1c0cc9d434ffd5bee71) |

Circle confirmed the burn in 6 seconds. `npm run verify` checks all four against the public networks, without keys. Ethereum, Avalanche, Arbitrum and Polygon are configured but have no test transfer yet.

**With the published service**, on December 29 and 30, 2026, using a test wallet in a desktop browser:

| Flow | Source | Stellar |
|---|---|---|
| Payment link on the published web, 1.000027 USDC, about 20 s | [`0x2858e1c6…b5135`](https://sepolia.basescan.org/tx/0x2858e1c6ce9ec353d38ce4de72b836083a712baf2544e38c280fff04a66b5135) | [`abe992bc…802e2`](https://stellar.expert/explorer/testnet/tx/abe992bc186ed0ce309d7831ff8a4a25ae7811d357e7831671cd9029de7802e2) |
| Cash out with the APK's web code, 5.1258154 USDC locked, arrived in about 21 s | [`0xc0c6dfc9…7ad39`](https://sepolia.basescan.org/tx/0xc0c6dfc9e7f3cf3844a45b998170fba9f87d79317c727b5bd797645cbdf7ad39) | [lock `aa9ae977…f447`](https://stellar.expert/explorer/testnet/tx/aa9ae977885ef6827090a2a882eceb4779b39e408a81d8303af453b23d77f447), [release `ae4012b6…c234`](https://stellar.expert/explorer/testnet/tx/ae4012b6ee80a9d1dc7dd43328b4c4a46357fdc331f4f6ce49e7976d7a37c234) |
<!-- /evidencia -->

Escrow: [`CC3E43HJ…FBT7`](https://stellar.expert/explorer/testnet/contract/CC3E43HJSIEE2ZLYRVARAK7FNEEV22QWD6ORNPPVDYZCQWJA2RWZFBT7), the same WASM MicoPay runs on mainnet, initialized with Circle's testnet USDC.

## Run it yourself

You need Node 22, and Docker for the app.

```bash
npm run llaves                  # creates throwaway testnet keys in ~/.micopay-cctp and prints the addresses
```

Ask for USDC at [faucet.circle.com](https://faucet.circle.com) and for some gas on the source network, then:

```bash
npm run bridge -- --red base    # Base → Stellar
npm run escrow -- --red base    # lock that USDC and release it to the agent
```

**The app, on your machine, against testnet:**

```bash
(cd ../micopay/backend && npm ci)
(cd ../micopay/frontend && npm ci --legacy-peer-deps)
npm run demo                    # http://localhost:5181
npm run agente -- alta          # in another terminal: registers the agent (add your latitude and longitude)
```

For a payment link, open "Pagar", "Recibir", "Desde otra red".

To cash out, open "Convertir a efectivo", choose "USDC desde otra red" and connect a browser wallet. When the QR is on screen, `npm run agente -- cobrar "<QR content>"` plays the agent.

## What was built for this hackathon and what already existed

**New, December 14 to 30:** everything in `cctp/`, the "USDC from another network" option, the payment link and their screens in the app, and an escrow instance on testnet for Circle's USDC.

**Already existed:** the escrow contract, the MicoPay app and its agent network, the QR and the cash-out flow.

## What is simulated or missing

- **The cash and the agent are simulated.** In the demo the agent is a script and its identity is approved by hand in the local database. Its on-chain transactions are real.
- **Mainnet is limited.** The code supports both networks, one service per network. On mainnet the service starts only with an explicit list of destination accounts, the app asks for at most 100 USDC per transfer (a burn that already happened is always delivered), and only those accounts see the option in the app. Its first real transfers are still being verified. The mainnet escrow and USDC did not change.
- **A payment link needs a session.** The server takes the name and the account from it, not from the request. A username is not proof of identity, so the page also shows the account, and it stops if the link was changed.
- **WalletConnect was tried on one phone, with MetaMask on Base Sepolia.** Other wallets and networks have not been tried that way.
- **Before opening mainnet to everyone:** a server-side reservation before signing, daily limits per destination, links that expire, automatic alerts, and an external audit.

Starting point: the EVM to Stellar example in Circle's [CCTP documentation](https://developers.circle.com/cctp).
