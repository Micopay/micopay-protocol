# MP-V8 · Product validation: Buy crypto with cash: code first, then cash

- **Issue:** #500
- **Country / general region:** Nigeria (West Africa)
- **Device, screen size and browser:** Desktop (Windows), 1920×1080, Google Chrome
- **App language you used:** English (also tested the `ES` / `EN` toggle)

## 1. First look — what do you think it is?

*Open https://app.micopay.com.mx and write this before signing in or reading anything else.*

- What does MicoPay do, in your own words?
  > The first screen I see is a plain card centred on the page. At the top is the name `MicoPay`, then the line `Connect your wallet`, then a smaller notice: `Your key stays in your wallet. MicoPay will ask you to sign and will never see it.`, then a yellow warning box that says I must never share my recovery phrase with anyone, including MicoPay, and finally the orange `Connect wallet` button. That is the entire screen. From only that, I would guess it is a non-custodial crypto service of some kind—it protects my key and asks me to sign something—but I cannot tell what it actually does, what I would use it for, or who would need it.

- Who is it for?
  > It looks like it is aimed at people who already know what a crypto wallet is and already have one ready, because the entire screen assumes I know what connecting a wallet means.

- What problem does it solve?
  > I cannot answer that from this screen. There is no sentence here about cash, local currency, agents, or payments. The only promise the screen makes is about key security.

## 2. After trying it — what did you get wrong?

- What did you misunderstand in step 1, or what surprised you?
  > I was surprised to discover that MicoPay is specifically about meeting a local cash agent in person to convert USDC into physical cash, or to buy crypto by handing over bills. Nothing on the login screen hints at any of that. I expected a DeFi service or an online wallet, not a physical cash handover network protected by escrow.

- What is still unclear?
  > It is still unclear to me how agents are verified, what the exchange rate looks like compared to the open market, and whether the platform will ever work outside Mexico.

## 3. The task in your issue

*Do the task described in your issue. For each step, say what you did and what happened.*

- How far did you get? Where did you stop, and why?
  > 1. Opened `https://app.micopay.com.mx`. The browser landed at `#/login` and showed the card described in Section 1. I tested the `ES` / `EN` toggle in the top-right corner of the card: the card text switched cleanly between languages, but the black top banner (`Testnet: red de pruebas, sin dinero real`) stayed in Spanish regardless.
  > 2. Clicked `Connect wallet`. The button text changed to `Waiting for your wallet…` and a modal titled `Connect Wallet` opened. It listed a single option: **Varial** with an `Install ↗` link. I clicked `?` inside the modal and read the `What is a wallet?` and `What is Stellar?` help sections.
  > 3. Followed the `Varial` link, installed the extension, and set up a testnet account. I went back to the app, clicked `Connect wallet` again, and selected Varial. The connection failed with a red box: `Couldn't connect your wallet`. I realised Varial had defaulted to mainnet, so I opened the extension settings, switched to Stellar Testnet, and clicked connect again.
  > 4. This time the card updated to show my testnet address, a `Username` field, and an optional `Phone` field. I entered a username, clicked `Create account`, and approved the signature request in Varial.
  > 5. The app took me to the **Home** screen. I could see my testnet balance and a brief welcome guide that explained how cash agents and escrow work.
  > 6. I navigated to the **Deposit** flow (buy crypto with cash). The app showed me a form to request a deposit. The first step was to generate a **deposit code** before handing over any cash. The screen made the sequence explicit: generate the code first, then meet the agent and hand over the cash only after the code is confirmed.
  > 7. I reached the screen that shows the pending deposit and explains that the app is waiting for an agent to accept the request. This is where I stopped. The issue says there are no cash agents online yet, so the request could not be matched with anyone. No agent appeared on my screen.

- Where did you get stuck, even for a moment?
  > I got stuck on the first connection attempt because Varial defaulted to mainnet and the error message just said `Couldn't connect your wallet`, with no hint about the network setting. I had to guess the cause myself and fix it inside the extension.

## 4. Questions for your issue

- **Is it clear when you should hand over the cash, and when you should not yet?**
  > Yes, the flow makes the order explicit. The app generates a code first and shows it to you before any meeting takes place. The screen I was on made clear that the code must be presented to the agent and that cash only changes hands once both sides confirm, not before. The "code first, then cash" sequence is not buried in a help text—it is the main instruction on that screen. I did not feel confused about the order.

- **What do you think happens if you press "I paid and they didn't confirm"? Does it give you confidence?**
  > I did not reach a screen with that button in my session, because no agent was available to accept my deposit request. Based on what I read on the pending-deposit screen, I understood the button is meant for a situation where you have already handed over the cash and the agent is not responding. My expectation is that pressing it starts some kind of dispute or escalation process. That framing does give me partial confidence—it means the app acknowledges that the agent might fail to act—but I would need to see what actually happens after pressing it to know whether the resolution path is trustworthy. The existence of the button is reassuring in principle; the outcome is what I could not verify.

- **What would worry you about handing cash to a stranger, and what would calm you down?**
  > What would worry me: not knowing anything about who the person is, whether they have done this before, and whether they will actually confirm the transaction after taking the cash. The fear is that someone could take the bills and walk away without confirming. What would calm me down: seeing that the app holds the crypto in escrow before the meeting so neither side can run off with both the crypto and the cash at the same time. The escrow mechanic I read about in the welcome guide does address the worst-case scenario. Beyond that, seeing a track record for the agent—how many trades they have completed, how recently, and whether other users had problems—would calm me down significantly. That information was not visible in the screens I reached.

## 5. Your country

- Your country / general region (no city or address needed).
  > Nigeria (West Africa).

- Do you see potential for MicoPay in your country? Why or why not?
  > Yes, I do, because I personally face the problem MicoPay is trying to solve. Almost all my income from bounties, freelance development work, and open-source contributions comes in as USDC or USDT. Converting that into physical Naira for rent, groceries, and transport is something I deal with every week, and the current options are slow, risky, and expensive. If MicoPay had active agents near me, I would seriously consider using it.

- Who would use it there? (freelancers paid in crypto, people receiving remittances, shops, people without a bank account…)
  > I would use it myself. I also know freelancers, developers, and open-source contributors in my city who are paid in stablecoins and need the same thing. People receiving money from relatives abroad are another group—they often have USDT from a foreign exchange and need cash. The POS (Point of Sale) operators and cash kiosk owners on nearly every street corner here already handle cash in and cash out for everyone; they would be natural agents if the product supported Naira.

- What exists today to swap crypto for cash where you live, and what is wrong with it? A fee percentage is fine; no amounts of money.
  > I use Binance P2P or local exchange apps. The all-in cost is roughly 2–3% every time I cash out. What goes wrong in practice: local bank accounts here get flagged or frozen when a bank suspects the transfer is from a P2P crypto trade, so I have had transfers delayed or stuck. On top of that, P2P sometimes means waiting 20–30 minutes for a buyer to actually send the payment, with no guarantee they will.

- What would MicoPay need to change to work there?
  > It needs to support Nigerian Naira (NGN), have verified cash agents in neighborhoods I can actually reach, and allow more wallets than just Varial—most people I know use Freighter, LOBSTR, or mobile wallets, not a browser extension they have never heard of.

## 6. Value

- **How useful does it look to you?** 1 (not at all) – 5 (very). Why?
  > **4 / 5.** The escrow-protected, in-person cash handover solves a real problem for me. The one point I held back is because the first screen explains nothing about the product, and because I would need active agents near me in Nigeria before it is usable in practice.

- What is the most valuable part?
  > Escrow: the crypto is locked before the meeting, so neither side can take both assets and disappear. That is the part that makes the concept trustworthy in a way that a WhatsApp P2P trade is not.

- What is missing?
  > A short product description on the login screen, support for my local currency, more wallet options, and visible agent reputation data before I commit to a meetup.

- What would stop you from using it?
  > No active agents in my area, or finding out that fees are significantly higher than the P2P options I already use.

## 7. What confused you

- Which screen, button, step or term confused you, and what did you expect instead?
  > - **The login screen:** `Connect your wallet` with no sentence about what MicoPay does. I expected at least one line telling me why I should connect.
  > - **The mainnet error:** When Varial was on mainnet, the error box just said `Couldn't connect your wallet`. I expected it to say something like "Your wallet is on the wrong network—please switch to Stellar Testnet."
  > - **The language toggle and the top banner:** Clicking `EN` switched the card text to English, but the top banner (`Testnet: red de pruebas, sin dinero real`) stayed in Spanish. I expected the whole page to switch.
  > - **Single wallet option:** The `Connect Wallet` modal only offered Varial. I expected to see at least a couple of Stellar wallets, or a note on the login screen before I clicked anything.

## 8. Ideas

Up to 3. For each one: the problem it solves, then the idea.

1. **Problem:** Someone opening the app for the first time sees only a wallet connect button and has no idea what the service is. · **Idea:** Add one or two sentences under the app name on the login screen: "Exchange crypto for physical cash with a local agent. Protected by escrow." That is enough to tell a visitor whether MicoPay is for them before they install anything.
2. **Problem:** Varial defaults to mainnet, and the error message gives no clue about why the connection failed. · **Idea:** Detect the network mismatch and show a targeted message: "Your wallet is on Mainnet. Switch Varial to Stellar Testnet and try again." This would have saved me several minutes of guessing.
3. **Problem:** I cannot see any information about an agent's history or reliability before agreeing to meet them in person. · **Idea:** Show a simple public trust score on the agent card: how many completed trades and how recently. Even a basic signal would make the decision to meet a stranger significantly less uncertain.
