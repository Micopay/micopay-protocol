# 🍄 MicoPay

## New for Stellar Hacks: Full Orbit

**Get paid from any of five networks, receive USDC on Stellar, and turn it into cash in Mexico.**

MicoPay already turned digital money on Stellar into pesos through nearby agents.
But if your dollars were on Base or Ethereum, you were left out. Now someone can
pay you with USDC from **Base, Arbitrum, Polygon, Avalanche or Ethereum**, and it
arrives as USDC in **your own Stellar account** through Circle's CCTP V2.

**Who it is for:** people in Mexico who are paid in USDC on another network and
need pesos in hand, without an exchange or a bank account.

### What we built

- **Payment link.** Create a link and share it. The person paying opens it,
  connects their own wallet, and pays from the network they prefer. They need no
  MicoPay account and no Stellar wallet.
- **Cash out with USDC from another network.** Bring your USDC and, once it
  arrives, lock it in the Soroban escrow to collect cash from an agent.
- **A clearer mobile payment.** "Pagar con MetaMask" opens the payment inside
  MetaMask, the app picks a network that can cover it, and "Falta pagar"
  (payment still pending) appears between authorizing and paying.
- **Delivery that does not depend on an open page.** The app tells our service
  before each signature, so it can find the transfer on-chain and deliver it even
  if the page closes.

**MicoPay never holds the money.** The destination account travels inside the
message Circle signs. Our service pays the Stellar fee and cannot redirect funds.

### Two ways to get pesos

| | How it works | Status |
|---|---|---|
| **Cash, with the MicoPay network** | Lock your USDC in the Soroban escrow and collect cash from a nearby agent | Live on mainnet |
| **Bank transfer (SPEI), through Etherfuse** | Withdraw from Stellar to a Mexican bank account | Tested in Etherfuse's sandbox, **not live yet** |

Cash works without a bank account; SPEI will serve people who prefer one. The
SPEI integration existed before this hackathon.

### Real money, on mainnet

Two payments of 1 USDC from Base to Stellar, made on December 31, 2026 through
the published web app. The payer used MetaMask on a phone.

| Sent from Base | Arrived on Stellar | Time between both |
|---|---|---|
| [`0x598170a8…5856`](https://basescan.org/tx/0x598170a849a20773bd3ae4f70d2133aaceb93f5c569845636943601104385856) | [`b973fe66…73c6`](https://stellar.expert/explorer/public/tx/b973fe6611d1d1c8729e5390f62fdc3f4d1dacc7811144fa8c341d115b3473c6) | 18 seconds |
| [`0x0fb15cb3…cab4`](https://basescan.org/tx/0x0fb15cb328b60ed0b6204992c8c92a9f45a7de3a019ac1d71818da27724dcab4) | [`1713f2d7…b676`](https://stellar.expert/explorer/public/tx/1713f2d7c18168059c80c5de4a5b7f9c59d9490304fbc5d2d5ce570723e1b676) | 10 seconds |

### What works today

| | Testnet | Mainnet |
|---|---|---|
| Payment link from Base | Tested | **Tested with real USDC** |
| Arbitrum, Polygon, Avalanche, Ethereum | Configured, no transfer yet | Configured, no transfer yet |
| USDC from Base, locked in the escrow and released to the agent | Tested, with a simulated agent and cash | Not tested yet |
| Cash out with USDC already on Stellar | Tested | **Tested with real USDC** ([release](https://stellar.expert/explorer/public/tx/e66c22163e0f1da9ec3b230632df2daa014a4ac3bc4155b788d1cf7f22b8dc2b)) |
| Who can receive from another network | Any account | Only our own accounts for now, up to 100 USDC per transfer |

### Try it or check it

- **Fastest, with real money:** pay 1 USDC from the MetaMask you already use. You
  need USDC and a little ETH for gas on **Base**. No network setup, no MicoPay
  account, no Stellar wallet.

  > **Real money:** these links send 1 real USDC to an account owned by our team.
  > Please pay from **Base**, the only network we have tested with real funds.
  > Payments cannot be reversed.

  Each link is for a single payment; if it says it was already paid, use the next one:
  [1](https://app.micopay.com.mx/#/pagar?id=0x4a546a7396b9480223ef34cba765be5b&a=GCBTPHZLU7DGQQOJ2GDT3L2IZEZOA67QY5BHBBSX6M6PSDBD2MQH53TX&m=1000000&de=ericpcprueba&n=public) ·
  [2](https://app.micopay.com.mx/#/pagar?id=0x6226166f93fc23756d4a27cd9b4737fb&a=GCBTPHZLU7DGQQOJ2GDT3L2IZEZOA67QY5BHBBSX6M6PSDBD2MQH53TX&m=1000000&de=ericpcprueba&n=public) ·
  [3](https://app.micopay.com.mx/#/pagar?id=0x63c53b0db0a3923417d7463aacd8b71b&a=GCBTPHZLU7DGQQOJ2GDT3L2IZEZOA67QY5BHBBSX6M6PSDBD2MQH53TX&m=1000000&de=ericpcprueba&n=public) ·
  [4](https://app.micopay.com.mx/#/pagar?id=0xccbcf1fd85bba16e03ecea91997850f7&a=GCBTPHZLU7DGQQOJ2GDT3L2IZEZOA67QY5BHBBSX6M6PSDBD2MQH53TX&m=1000000&de=ericpcprueba&n=public) ·
  [5](https://app.micopay.com.mx/#/pagar?id=0xec5ce7ead84f17edfd0a405020918e4b&a=GCBTPHZLU7DGQQOJ2GDT3L2IZEZOA67QY5BHBBSX6M6PSDBD2MQH53TX&m=1000000&de=ericpcprueba&n=public)
- **Free, with test money** (no MicoPay account, no Stellar wallet).
  On a computer, you need MetaMask with Base Sepolia, a little test ETH for gas,
  and test USDC from [faucet.circle.com](https://faucet.circle.com).
  1. Open any of these 0.50 USDC links. Each one is for a single payment; if it
     says it was already paid, use the next one:
  [1](https://app.micopay.com.mx/#/pagar?id=0x17f58501a4814b0ece7011dd60528854&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [2](https://app.micopay.com.mx/#/pagar?id=0x22ef20dd35451b284c6e24a9c628eceb&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [3](https://app.micopay.com.mx/#/pagar?id=0x50839ad37757a5d7968d33ca86b5b4f4&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [4](https://app.micopay.com.mx/#/pagar?id=0x4f393c1a9a6dd8097e9a8c590efa9686&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [5](https://app.micopay.com.mx/#/pagar?id=0xbb56e2b6b42a444c21559e92e837062c&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [6](https://app.micopay.com.mx/#/pagar?id=0x61b53b4784d53128ce30e628fbba4280&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [7](https://app.micopay.com.mx/#/pagar?id=0xae4fa58703c2bbb7b7f6f22317a8fe4f&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [8](https://app.micopay.com.mx/#/pagar?id=0xbbea5e8886018ae5ded37ea03b6e8955&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [9](https://app.micopay.com.mx/#/pagar?id=0x6eb3c15f0345a48f2dbfb49340c5fd2e&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [10](https://app.micopay.com.mx/#/pagar?id=0xf529f8447b3169a95f2dbb4ec2d8074f&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [11](https://app.micopay.com.mx/#/pagar?id=0xf0c57219ac51324b0279d5ed4690c7f5&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo) ·
  [12](https://app.micopay.com.mx/#/pagar?id=0xb4b5c6a626d49b33cf64d3c6fe0e4b6f&a=GACTPEP3NJDIGEMRRRHPNNIOVM6DVXMI6TVQ3XQW7X2JRC624KN3BC5T&m=500000&de=micopay_demo)
  2. Connect MetaMask, tap **Continuar**, and confirm twice: authorize, then pay.
  3. Watch it arrive on Stellar. Our own run took
     [39 seconds](https://stellar.expert/explorer/testnet/tx/a9a603c93e09520b1a6ed218c36c5961dab30f984ebeac0e1afc1e7fea0247f4)
     with an automated wallet.
- **Create your own link:** open [app.micopay.com.mx](https://app.micopay.com.mx),
  choose **Testnet**, and sign in with a Stellar wallet.
- **Check our testnet evidence, without keys or funds** (Node.js 22):

  ```bash
  git clone https://github.com/Micopay/micopay-protocol.git
  cd micopay-protocol/cctp
  npm ci
  npm run verify   # checks the saved testnet transfer against public nodes
  npm test
  ```

- **Run the whole app on your machine, how it works, and the code map:**
  [`cctp/README.md`](./cctp/README.md)

### What is incomplete or simulated

- In the testnet cash-out, **the agent is a script and the cash handover is
  simulated**. The on-chain transactions are real.
- Only **MetaMask** has completed payments from a phone. Other wallets can
  connect through WalletConnect, but we have not tested them.
- A payment takes **two confirmations** in the wallet: authorize, then pay.
- A link is reserved for 30 minutes while someone pays. A wallet request signed
  after that could still go through as a second payment.
- Before opening mainnet to everyone we still need daily limits per account,
  links that expire, automatic alerts, and an external audit.

### Where this goes: CETES at the corner store

The same network that hands out cash can distribute savings. CETES are Mexican
government bonds, and Etherfuse issues them on Stellar as **stablebonds**: tokens
that people can hold and transfer. What is missing is a way to reach people who
live in cash. That is what MicoPay's agents and escrow can provide.

- **Retail distribution.** A customer walks into a corner store (*tiendita*), pays
  in pesos, and receives CETES in their own Stellar account.
- **Resale by local shops.** A store buys CETES, resells them in small amounts,
  and earns a margin. Its inventory can earn yield while it waits to be sold.
- **Neo exchange houses.** A small business can trade cash, USDC, and CETES from a
  phone, without building its own technology.
- **The escrow makes it work between strangers.** The seller's CETES stay locked
  until the cash handover is confirmed, the same way USDC works today. The
  contract runs one instance per asset, so CETES would use the same code.

Together with this hackathon's work, the loop would be: **get paid in USDC from
another network, turn part of it into cash, and save the rest in CETES, at the
same store.**

**Status: vision, not live.** The app has CETES code, but trading is off on
mainnet, and there is no CETES escrow yet.

### New work and what already existed

- **New, since December 14, 2026:** everything in [`cctp/`](./cctp), the payment
  link, the "USDC from another network" option and their screens.
- **Already existed:** the escrow contract, the MicoPay app, its agent network,
  and the QR cash-out flow.

### Backed by a Stellar Instaward

In 2026, MicoPay received a **Stellar Instaward** through the Mexico chapter to
build its [administration console](https://github.com/Micopay/micopay-admin). The
team uses it to follow operations, review cash agents, and compare our records
with what the escrow contract says on Stellar. It cannot move users' funds.

The console is separate from the Full Orbit work and is not part of this entry.

> The rest of this README describes MicoPay as a whole and was written earlier.
> Where it calls the USDC integration "testnet" or "off by default", this section
> is the current one.

---

**Cash in and cash out of Stellar in Mexico, with a Soroban escrow between the
client and a nearby cash agent.**

**Demo:** [app.micopay.com.mx](https://app.micopay.com.mx). To try it, connect
a Stellar wallet such as Varial. There is also an Android app (APK), not yet
distributed publicly.

> **Status:** live on **Stellar mainnet** since November 27, 2026 (BAF Ship It).
> Escrow contract
> [`CCM4E3DA…ZP3KO`](https://stellar.expert/explorer/public/contract/CCM4E3DA6QKAQOJYHH5UQ3AFXIUVYDDTBWTPLKAHYJK6ASATVVZZP3KO)
> locks XLM. The five escrow functions (`lock`, `report_paid`, `release`,
> `decline`, `refund`) were invoked from the app with real funds:
> [mainnet validation](./docs/validation/MISION_MAINNET_2026-11-27.md).
>
> Since December 7, 2026 a second instance of the same contract,
> [`CBEGY3H4…NDPZL`](https://stellar.expert/explorer/public/contract/CBEGY3H4JXQZV5ROWMD2BKT2F2FQPBCBTO6SLICHIOUPH2XTGRTNDPZL),
> locks **USDC**. A withdrawal of 15.63 USDC was completed in it:
> [lock](https://stellar.expert/explorer/public/tx/40ab288ce3812a3119882769c6d1bb53c4266a99843a7930aed524771b7de718),
> [release](https://stellar.expert/explorer/public/tx/e66c22163e0f1da9ec3b230632df2daa014a4ac3bc4155b788d1cf7f22b8dc2b).

## What it is

A client who wants pesos in cash sells **USDC or XLM** to a cash agent near them
(or buys them by handing over cash). The client's funds sit in the escrow until the agent
confirms the cash handover, so neither side has to trust the other with the
digital side of the trade. Keys stay with each user: on the phone, or in the
user's own Stellar wallet on the web.

## How to use it

**Client (withdraw cash):**

1. Open [app.micopay.com.mx](https://app.micopay.com.mx), create an account and
   connect your Stellar wallet (for example Varial).
2. Pick an agent on the map and request a withdrawal in MXN.
3. Lock your USDC or XLM in the escrow (one signature).
4. Meet the agent and show your QR code.

**Agent (cash provider):**

1. Register as an agent: your location and the amounts you serve.
2. Accept the request in your inbox.
3. Scan the client's QR, hand over the cash, and release: the app records the
   cash delivery on-chain and pays you the USDC or XLM.
4. If you cannot serve the client, tap **"Rechazar y devolver al cliente"** and
   the funds go back at once.

If nobody releases, the client recovers the funds with **"Recuperar fondos"**
once the 2-hour lock expires (the backend also refunds expired trades
automatically).

**Across the ecosystem.** Contributors also work on the other MicoPay
repositories through Drips:
[MicoPay Café](https://github.com/Micopay/micopay-cafe),
[MicoPay Rentas](https://github.com/Micopay/micopay-rentas) and
[MicoPay Issuer OS](https://github.com/Micopay/micopay-issuer-os).

---

MicoPay helps people send and receive digital assets, find nearby cash providers,
and coordinate cash deposits and withdrawals in Mexican pesos. The app combines
a Stellar wallet, a provider map, chat, and Soroban escrow.

This repository contains the **MicoPay mobile app and its supporting backend**.
USDC from other networks lives here, in [`cctp/`](./cctp). ZK, AI-agent, x402,
Bazaar, atomic-swap, and other cross-chain work lives in
**[MicoPay Bridge](https://github.com/Micopay/micopaybridge)**. Its code and
product documentation are intentionally not duplicated here.

**USDC from other networks (testnet):** [`cctp/`](./cctp) brings USDC from Base,
Ethereum, Avalanche, Arbitrum, or Polygon into the app through Circle's CCTP V2,
so it can be locked in the escrow and exchanged for cash. It is off by default.

### Future integration possibilities

Connecting the app's cash network to AI assistants, bots, or paid APIs is a possible
future development direction. The related x402, ZK, atomic-swap, and other cross-chain
work lives in MicoPay Bridge. **The combined agent-to-cash experience is not
fully implemented or available end to end in these early stages of the app.**
Individual prototypes or components do not establish that the complete integration
works with the mobile wallet and real cash providers.

For example, an assistant could eventually help a user request MXN cash, discover
a provider, and follow an escrow-backed exchange. This is an illustrative scenario,
not a currently supported single API call. Provider names, distances, reputation
scores, and transaction counts in earlier examples were illustrative, not evidence
of a live network or verified on-chain reputation. Automated coordination would
require further integration and validation. Escrow also cannot
guarantee that neither participant can cheat during physical cash handover.

## What is in the app?

| Area | Current scope |
| --- | --- |
| Wallet | Account access, balances, transaction history, and wallet backup flows. |
| Payments | Send and receive Stellar assets, including QR-based payment flows. |
| Cash deposits and withdrawals | Choose an amount and nearby provider, review the operation, coordinate through chat, and follow escrow and QR confirmation steps. |
| Provider network | Join the network, configure availability and offers, and manage incoming operations. “Agent” here means a cash provider. |
| Identity verification | Didit integration with verification levels and backend controls for operations and monthly volume. Enforcement depends on backend configuration. |
| Bank withdrawals | SPEI integration through Etherfuse: identity requirements, bank-account registration, quotes, and order status. Availability depends on the build and provider configuration and approval. |

### Cash exchange flow

1. Choose a cash deposit or withdrawal and enter the amount in MXN.
2. Select an available provider on the map.
3. Review the amount, asset, and fees before confirming.
4. Coordinate the meeting through the operation's chat.
5. Follow the escrow and QR steps for the selected direction of exchange.
6. Review the result in the operation history.

The escrow tracks the digital-asset side of the exchange. Physical cash handover
still depends on participants following the confirmation process; the contract
does not independently verify that cash changed hands.

## Availability and limitations

MicoPay is under active development. Code being present does not mean a feature
is enabled in every APK or ready for unrestricted mainnet use.

- **Stellar mainnet:** the web app uses real USDC and XLM, each with its own
  escrow instance. With USDC, withdrawals are tested; cash deposits are not yet. The mainnet Android APK is not distributed publicly yet.
- **Stellar Testnet:** used for app testing. Testnet assets are not real funds.
  A Testnet APK can still connect to the shared backend and identity providers;
  this network setting does not isolate every service.
- **SPEI / Etherfuse:** tested, not live yet. It is connected only to Etherfuse's
  sandbox, so no real pesos move. A CETES-to-MXN withdrawal was completed there
  with scripts on December 5, 2026, not from the published app. Going live
  requires the appropriate build flags, backend credentials, provider onboarding,
  KYC, and environment configuration.
- **CETES:** exploration and integration code exists, but trading is gated.
  The backend's CETES purchase endpoint is disabled outside Testnet/mock mode.
- **Blend:** supply and borrow flows are simulated and intended for internal testing.
- **Release validation:** builds and API health checks do not replace testing the
  complete flow on Android with two participants.

Feature visibility is defined in
[`features.ts`](./micopay/frontend/src/constants/features.ts):

| Build flag | Controls |
| --- | --- |
| `VITE_ENABLE_DEFI_TRADING` | Internal CETES and Blend screens. |
| `VITE_ENABLE_SPEI_RAMP` | Etherfuse SPEI ramp screens. |
| `VITE_ENABLE_BANK_WITHDRAW` | Bank withdrawal flow. |

## Custody model

MicoPay does not take custody of user funds in the wallet or the cash network.

- **Keys:** each user's key is generated and stored on their device, and users sign their own transactions.
- **Funds:** during a cash exchange, the asset sits in the Soroban escrow. The contract can only pay the buyer and the platform fee on release, or return the funds to the seller. Its admin has no function to withdraw them.
- **Backend:** it stores the secret of each escrow encrypted, to coordinate the QR step. The contract still decides where funds can go, but the exchange flow depends on the backend being available.

## Repository structure

| Path | Purpose |
| --- | --- |
| [`micopay/frontend/`](./micopay/frontend) | React, TypeScript, and Vite app; Android packaging with Capacitor. |
| [`micopay/backend/`](./micopay/backend) | Fastify API for authentication, trades, providers, payments, KYC, and integrations. |
| [`micopay/contracts/`](./micopay/contracts) | App escrow contract and network deployment notes. |
| [`micopay/sql/`](./micopay/sql) | PostgreSQL schema and migrations. |
| [`micopay/scripts/`](./micopay/scripts) | App development and operational utilities. |
| [`cctp/`](./cctp) | USDC from other networks to Stellar through CCTP V2 (testnet), with a verifier. |
| [`docs/`](./docs) | Indexed product, architecture, operations, audit, and historical documentation. |

The backend runs on **AWS ECS**, with images in **ECR**, PostgreSQL in **RDS**,
and runtime secrets in **SSM Parameter Store**. Older Render deployment references
and dated planning documents are historical.

### Repository boundary

This repository has no protocol/x402 workspace. The removed `apps/api`, SDK,
ZK circuits, verifier, Bazaar, and agent-facing skill are maintained in
[MicoPay Bridge](https://github.com/Micopay/micopaybridge). “Agent” inside this
repository means a **human cash provider**, not an autonomous AI agent.

## Local development

Use Node.js 22, npm, and PostgreSQL for the app stack. Android builds also require
the Android SDK and a compatible JDK; the Windows build workflow uses Android Studio's bundled JDK.

### Backend

From `micopay/backend`, run `npm ci`. Create a local `.env` using `.env.example`
as a reference and configure the database, JWT secret, and a 64-character
hexadecimal `SECRET_ENCRYPTION_KEY`. Example values are placeholders.

For actual Testnet transactions, configure the Stellar keys, RPC, contract, and
`MOCK_STELLAR=false`. External integrations require their own configuration.

```sh
npm run dev
```

The example backend port is `3000`. `MOCK_STELLAR=true` simulates blockchain
behavior and does not validate a real escrow transaction.

### Frontend

From `micopay/frontend`:

```sh
npm ci
npm run dev
```

Set `VITE_API_URL` to your local backend. The development server uses port `5181`.
Check the applicable environment mode files: Testnet, Play, and mainnet builds
have different settings.

### Android

From `micopay/frontend`:

```sh
npm run build:testnet
npx cap sync android
cd android
```

Run `gradlew.bat assembleDebug` on Windows or `./gradlew assembleDebug` on
macOS/Linux. The output is `app/build/outputs/apk/debug/app-debug.apk`.

The debug ID is `com.micopay.app.debug`, separate from release ID `com.micopay.app`.
It does not share the release app's stored session. Updating a release installation
while preserving its data requires the same application ID, compatible version
code, and signing identity.

See the [APK release checklist](./docs/guides/RELEASE_APK_CHECKLIST.md).
Never commit signing keys, wallet secrets, or environment credentials.

## Contributing

Focus on wallet access, payments, cash operations, provider onboarding, identity
verification, and bank withdrawals.

- Start with a scoped issue and describe the user-visible problem.
- Distinguish simulated behavior from real integrations in UI and documentation.
- Include reproduction steps and validation notes with behavior changes.
- Keep credentials, identity documents, and private wallet data out of issues and PRs.
- Treat dated roadmaps and audits as historical context; check the current code
  and issue before assuming a milestone is still pending.

Useful references:

- [Contributing guide](./CONTRIBUTING.md)
- [Product scope](./docs/product/PRODUCT_SCOPE.md)
- [UX manifesto](./docs/product/UX_MANIFESTO.md)
- [Drips team guide](./docs/guides/DRIPS_TEAM_GUIDE.md)
- [Issues](https://github.com/Micopay/micopay-protocol/issues)

## Background

MicoPay began at Código Alebrije in Mexico City and has participated in Stellar
Drips and the PULSO Hackathon. **Stellar Drips Wave 10 has been completed.**
For new contributions, start with [CONTRIBUTING.md](./CONTRIBUTING.md) and the current
issues rather than the historical Wave 6 audit. The current focus is making the mobile wallet and
cash exchange experience usable and reliable.

## License

See [LICENSE](./LICENSE).
