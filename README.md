<div align="center">

# 🦣 TapYeti

### Tap a sticker. Pay in USD₮ on Celo. Get a receipt the blockchain backs up.

**Non-custodial NFC + QR checkout that turns any shop counter into a Celo Mainnet payment terminal. No card machine, no app to install, no middleman holding the money.**

[**🚀 Live App → tapyeti.vercel.app**](https://tapyeti.vercel.app) · [How it works](#-how-it-works) · [Security model](#-security-why-a-fake-paid-is-impossible) · [Run it locally](#-quickstart)

![Celo Mainnet](https://img.shields.io/badge/Celo-Mainnet%2042220-FCFF52?logo=celo&logoColor=black)
![USD₮](https://img.shields.io/badge/USD%E2%82%AE-ERC--20-26A17B?logo=tether&logoColor=white)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black?logo=next.js)
![Supabase](https://img.shields.io/badge/Supabase-Postgres%2017-3ECF8E?logo=supabase&logoColor=white)
![ERC-8004](https://img.shields.io/badge/ERC--8004-Agent%20%2310177-6E56CF)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/Alafedoyinsola/tapyeti/actions/workflows/ci.yml/badge.svg)](https://github.com/Alafedoyinsola/tapyeti/actions/workflows/ci.yml)
![Tests](https://img.shields.io/badge/tests-107%20passing-brightgreen)

</div>

---

## 🏁 Hackathon submission: Agents Open for Business (Celo)

| | |
|---|---|
| **Track** | Altana Smart Agentic Wallets |
| **Live app** | [tapyeti.vercel.app](https://tapyeti.vercel.app) |
| **ERC-8004 agent** | [**#10177**](https://celo.blockscout.com/tx/0xef71d463e88002ee9e25eb61d4796d72754f920f61ec0b516a47e2e5a4d8cf1b) in registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` (Celo Mainnet), metadata at [`/agent-registration.json`](https://tapyeti.vercel.app/agent-registration.json) |
| **Agent wallet** | [`0x548c2aB49A592c288F69F9B618A723DA47e56F89`](https://celo.blockscout.com/address/0x548c2aB49A592c288F69F9B618A723DA47e56F89) |
| **Attribution tag (ERC-8021)** | `celo_43f4a9848a4b`. Every browser-wallet payment carries it ([`src/lib/celo/attribution.ts`](src/lib/celo/attribution.ts)), and Altana payments emit `altana,tapyeti,celo_43f4a9848a4b` |

**How TapYeti meets the Altana track requirements**

- **Non-custodial smart wallet:** the customer pays from their own Altana smart agentic wallet. TapYeti never holds keys or funds.
- **Session key with a spend cap:** each checkout grants a session capped at the exact invoice amount, plus a hard relay-fee ceiling ([`src/lib/altana/session-guard.ts`](src/lib/altana/session-guard.ts)).
- **Contract allowlist:** a USD₮ session can call only `transfer(address,uint256)` on the official USD₮ contract. A CELO session can send only to the merchant's verified wallet.
- **Expiry:** sessions last at most 5 minutes.
- **Revocable in one transaction:** the checkout has a revoke button that cancels the session key on chain.

**Altana checkout, end to end on Celo Mainnet (4 Dec 2026)**

Our own test of the full Altana flow from the live checkout, not a customer sale. Altana wallet: [`0x9362…2571`](https://celo.blockscout.com/address/0x936213bd70Fb007b26702cEE161294F7a6622571).

| Step | What happened on chain | Transaction |
|---|---|---|
| Wallet activation | Passkey registered as the wallet's admin key in Altana's KeyStore | [`0xea5e64de…679129`](https://celo.blockscout.com/tx/0xea5e64dec88420d76e30c4701e0e3c5164a1ed949fbf2618c57591050d679129) |
| Payment through a session key | 0.01 USD₮ to the merchant, tagged `altana,tapyeti,celo_43f4a9848a4b` | [`0x5ffaab39…d9ed6d`](https://celo.blockscout.com/tx/0x5ffaab396ec758ad3f28f06084aafd758d2536e4899a8631419986f0abd9ed6d) |
| New session key grant | A second session, key `0x0797ed81…5e6a6fca`, authorized with its spend limit (`Authorized`, `SpendLimitSet`) | [`0x85a63cff…deef9`](https://celo.blockscout.com/tx/0x85a63cff0bb8bc3782ae8f3979691c3a7ac7003aab6ae9d8e5224ef5434deef9) |
| Revoke | That key revoked 31 seconds later, before any payment (`Revoked`) | [`0xd5ae2fdd…0d82`](https://celo.blockscout.com/tx/0xd5ae2fdd1296fe44a3ec87d9074182b58b98bea82c38314306225c95a1a60d82) |

Altana's relay was failing to create new Celo wallets on its default extra Ethereum setup step (`wallet_upgradeAccount` on chain 1). TapYeti sets wallets up on Celo only ([`src/lib/altana/config.ts`](src/lib/altana/config.ts)), which fixed wallet creation.

**Mainnet payments**

Payments made through the live app. Each one carries the `celo_43f4a9848a4b` tag.

| Date | Merchant | Paid with | Asset | Amount | Transaction |
|---|---|---|---|---|---|
| 3 Dec 2026 | TapYeti demo counter (`0x548c…6F89`) | Browser wallet | CELO | 0.5 | [`0x247c43a0…cfb77`](https://celo.blockscout.com/tx/0x247c43a0aea397d21df48e33fdf5a0d00258e09a04f691fd7d0c476e1a4cfb77) |
| 3 Dec 2026 | Shawarma seller (`0xA80b…214C`), setup test | Browser wallet | CELO | 14.5 | [`0xfc87c81d…411cf`](https://celo.blockscout.com/tx/0xfc87c81dfa38d5fadee8d1b9befff5a1d0b27bcd957ff81a66e8e8d3796411cf) |
| 4 Dec 2026 | Shawarma seller (`0xA80b…214C`), first customer: double sausage shawarma | Browser wallet | CELO | 54 | [`0x1fb02fda…b1272`](https://celo.blockscout.com/tx/0x1fb02fdaf9df760ec889e1b0081343dd60ce38ba137d37030b195720ea2b1272) |

---

## 💡 The problem

Small merchants in Lagos, Nairobi, Manila and everywhere else in emerging markets are stuck:

- **Card terminals** cost money up front, charge 1.5–3% per sale, and pay out days later.
- **Bank transfers** mean "send me a screenshot." That screenshot can be faked, and checking it holds up the queue.
- **Crypto checkout** usually means copying a 42-character address and hoping the customer typed the right amount on the right network.

Stablecoins on Celo already move money in seconds for under a cent. What's been missing is a **counter experience** that's as quick as tapping a card, and a way for the merchant to **know for certain** they got paid.

## ✨ The solution

TapYeti gives every merchant one **reusable NFC sticker / QR plaque** for their counter.

1. The merchant types an amount → TapYeti creates an exact **USD₮, CELO or cNGN (naira) invoice** and **pins it to the counter**.
2. The customer **taps the sticker** (or scans the QR) with their phone → the checkout opens in the browser, showing the verified business name, the amount and where the money goes.
3. The customer approves **one exact transaction** from their own wallet.
4. TapYeti's backend **checks the payment on Celo Mainnet itself** before marking it paid. It never trusts what the browser says.
5. Merchant and customer both see a **receipt backed by an onchain transaction**.

Funds go **straight from the customer's wallet to the merchant's wallet**. TapYeti never holds them.

---

## 🎯 Why it stands out

| | |
|---|---|
| 📲 **Works with what people already carry** | NFC tap or QR scan opens a normal web page. Nothing to install, for the customer or the merchant. |
| 🔒 **"Paid" means paid** | Settlement happens only after the server independently fetches the tx, receipt and block from Celo RPC and checks every invariant. A screenshot or a tampered browser can't fake it. |
| 🏦 **Fully non-custodial** | Money moves wallet to wallet. Merchants prove they own their receiving wallet with a signed challenge. |
| 🎯 **Exact amounts, no rounding** | BigInt math via `viem`, stored as `numeric(78,0)`. 18-decimal CELO amounts never lose precision to floating point. |
| 🧾 **One sticker, endless sales** | The counter URL never changes. The merchant just pins the next invoice. |
| 🤖 **Ready for agents** | Altana smart-wallet session permissions with tight spend caps, and TapYeti is registered as **ERC-8004 agent #10177** on Celo Mainnet. |
| 🛡️ **Hardened like production** | RLS, `SECURITY DEFINER` RPCs, revoked direct writes, distributed rate limiting, CSP, origin/CSRF checks, and replay protection. |

---

## 🔁 How it works

```mermaid
sequenceDiagram
    autonumber
    actor M as Merchant
    participant D as TapYeti Dashboard
    participant DB as Supabase (Postgres + RLS)
    actor C as Customer phone
    participant W as Customer wallet
    participant CELO as Celo Mainnet
    participant API as /api/payments/verify

    M->>D: Create invoice (e.g. 5.00 USD₮, 15 min)
    D->>DB: Insert payment_request + pin to counter
    C->>D: Tap NFC sticker / scan QR → /c/ctr_…
    D->>C: Redirect to /pay/inv_… (merchant, amount, wallet)
    C->>W: Approve exact transfer
    W->>CELO: USD₮ transfer / native CELO send
    C->>API: { publicId, txHash } (nothing else trusted)
    API->>CELO: Fetch tx, receipt, block header via RPC
    API->>API: Check every settlement invariant
    API->>DB: record_verified_payment_settlement(...)
    DB-->>M: Invoice ✅ PAID (live status)
    DB-->>C: Receipt backed by an onchain transaction
```

### The merchant journey
1. **Sign up** (Supabase Auth) and save a business profile.
2. **Verify the receiving wallet** by signing a single-use, time-bound, origin-bound challenge (`/api/wallet/challenge` → `/api/wallet/verify`).
3. **Get a permanent counter link** `/c/ctr_<128-bit random>`. Write it to any NFC sticker or print the QR.
4. **Create invoices** in USD₮, CELO or cNGN (naira), with an optional memo and an expiry of 5, 15, 30 or 60 minutes.
5. **Pin one invoice to the counter**, watch it flip to *Paid*, then pin the next.

### The customer journey
Tap → review the verified merchant, amount and destination → connect wallet on Celo (42220) → approve → done. **No account and no app.**

---

## 🔐 Security: why a fake "paid" is impossible

The verify endpoint accepts **only** `{ publicId, txHash }`. Amounts, recipients, payers and success flags sent by the browser are **ignored**. The server rebuilds the truth from Celo Mainnet ([`src/lib/celo/verify-payment.ts`](src/lib/celo/verify-payment.ts)) and rejects the payment unless **all** of these hold:

| # | Invariant | Blocks |
|---|---|---|
| 1 | Invoice is still `pending`, not paid or cancelled | Double settlement |
| 2 | Chain ID is `42220` for both the network and the tx | Testnet / wrong-chain payments |
| 3 | Receipt `status === "success"` | Reverted txs |
| 4 | Confirmed block number and timestamp exist | Unconfirmed or pending txs |
| 5 | Block time ≥ invoice creation − 60s | Reusing an old payment |
| 6 | Block time ≤ invoice expiry, and not in the future | Late or forged timing |
| 7 | **USD₮:** official contract `Transfer` log pays the exact merchant the exact atomic amount · **CELO:** `tx.to` and `tx.value` match exactly | Wrong token, wrong recipient, underpayment |
| 8 | Payer is a real, non-zero address (smart wallets and relayed txs are supported via `Transfer.from`) | Malformed evidence |
| 9 | `tx_hash` is **globally unique** across all invoices (DB constraint) | One payment settling two invoices |

Only then does the **`SECURITY DEFINER`** Postgres function `record_verified_payment_settlement(...)` write the settlement. Even the `service_role` has had its direct `UPDATE` rights on invoices **revoked**.

**Database hardening** ([`supabase/migrations/001_payment_requests.sql`](supabase/migrations/001_payment_requests.sql)):
- Row Level Security on every table. Merchants can only see and change their own rows.
- Wallet columns can be written **only** by the verified-signature backend path. The browser can't overwrite them.
- Public IDs (`inv_…`, `ctr_…`) are 128-bit CSPRNG tokens, so internal UUIDs never show up in a URL or sticker.
- Raw `amount_atomic` `SELECT` is revoked. Clients read the exact `amount_atomic_text` instead.
- The idempotent migration is validated against PostgreSQL 17 with 76 SQL-level ACL, RLS, concurrency and settlement assertions.

**App hardening:** atomic Upstash Redis rate limiting (Lua fixed window) on public payment endpoints that **fails closed** (HTTP 503) in production, Origin/CSRF checks, a CSP and security headers, and multiple Celo RPCs with fallback (`forno.celo.org`, `celo-rpc.publicnode.com`).

---

## 🤖 Altana smart wallets and ERC-8004 agent identity

TapYeti is built for a future where **AI agents and smart wallets pay at the counter too**.

- **`@altananetwork/sdk`** on Celo Mainnet with Relay `relay.altana.network` and **ERC-8021 attribution** (`altana,tapyeti,celo_43f4a9848a4b`).
- **Least-privilege session keys:** a USD₮ session can call **only** `transfer(address,uint256)` on the official USD₮ contract, up to the exact invoice amount. A CELO session is locked to the verified merchant and capped at the exact wei amount.
- **Live end to end on Celo Mainnet:** wallet activation, a session-key payment, and a session grant followed by its revoke. See the [transactions](#-hackathon-submission-agents-open-for-business-celo).
- **Wallets are set up on Celo only,** skipping the SDK's extra Ethereum setup step, which Altana's relay was failing ([`src/lib/altana/config.ts`](src/lib/altana/config.ts)).
- **Returning customers keep their wallet:** checkout remembers each Altana wallet on the device (public details only) so customers can copy the address to fund it and reopen it with their passkey.
- **ERC-8004 identity:** TapYeti is registered as **agent `#10177`** in the canonical registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` on Celo Mainnet ([`public/agent-registration.json`](public/agent-registration.json)).

---

## 🌍 Why Celo

- **Mobile-first, stablecoin-native.** Built for the phones and markets TapYeti targets.
- **Fees well under a cent and fast finality,** so a 500-naira coffee is worth settling onchain.
- **Official USD₮ on Celo** (`0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e`, 6 decimals) gives merchants a dollar-stable unit of account.
- **cNGN on Celo** (`0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f`, 6 decimals, 1 cNGN = ₦1) lets Nigerian merchants price and get paid in naira, with the same onchain verification.

---

## 🧱 Tech stack

| Layer | Tools |
|---|---|
| Frontend | Next.js 16 (App Router, `cacheComponents`), React 19, TypeScript, Tailwind CSS v4 |
| Chain | Celo Mainnet (42220), USD₮ and cNGN (ERC-20), native CELO, `viem`, `@celo/attribution-tags` |
| Smart wallets / agents | Altana SDK, ERC-8004, ERC-8021 |
| Backend | Supabase Auth, PostgreSQL 17, RLS, `SECURITY DEFINER` RPCs |
| Infra | Vercel, Upstash Redis (rate limiting) |

## 🗂️ Project structure

```
src/
├── app/
│   ├── c/[counterId]/         # NFC/QR counter → redirects to the pinned invoice
│   ├── pay/[publicId]/        # Customer checkout + verified receipt
│   ├── dashboard/             # Merchant workspace: onboarding, wallet, invoices, plaque
│   └── api/
│       ├── wallet/            # challenge → verify (signed ownership proof)
│       ├── payment-requests/  # create, list, activate (pin), cancel
│       └── payments/          # verify (onchain settlement), [publicId]/status
├── lib/
│   ├── celo/                  # tokens, RPC fallback, payment verifier, attribution
│   ├── altana/                # SDK config, session permissions, ERC-8004 helpers
│   ├── security/              # rate limiting, CSP / security headers
│   └── supabase/              # browser, server, admin clients
supabase/migrations/           # Idempotent, least-privilege Postgres 17 migration
tests/                         # 105 tests: settlement, Altana permissions and saved wallets, security, SQL contract, wallet links, cNGN
```

---

## ⚡ Quickstart

**Prerequisites:** Node.js 22+, a Supabase project, and a Celo wallet (MetaMask, Valora, MiniPay or any injected wallet).

```bash
git clone https://github.com/Alafedoyinsola/tapyeti.git
cd tapyeti
npm install
cp .env.example .env.local   # fill in the values below
npm run dev                  # → http://localhost:3000
```

### Database
Run [`supabase/migrations/001_payment_requests.sql`](supabase/migrations/001_payment_requests.sql) and then [`supabase/migrations/002_cngn_asset.sql`](supabase/migrations/002_cngn_asset.sql) once each in the Supabase SQL editor (as `postgres`), then refresh the PostgREST cache:

```sql
NOTIFY pgrst, 'reload schema';
```

The migration is idempotent and safe to re-run. Read the pre-deployment checks in its header first.

### Environment variables

| Variable | Required | Scope | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | ✅ | Public | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | ✅ | Public | Supabase publishable (anon) key |
| `SUPABASE_SECRET_KEY` | ✅ | Server | `service_role` key for wallet verification and settlement RPCs |
| `APP_URL` | ✅ | Server | Canonical origin for CSRF checks and wallet challenges |
| `CELO_RPC_URL` | Optional | Server | Dedicated Celo RPC (falls back to Forno and PublicNode) |
| `UPSTASH_REDIS_REST_URL` | ✅ in prod | Server | Upstash Redis REST URL for distributed rate limiting (fails closed if missing) |
| `UPSTASH_REDIS_REST_TOKEN` | ✅ in prod | Server | Upstash Redis REST token |
| `RATE_LIMIT_ALLOW_UNCONFIGURED` | Optional | Server | `true` only for private staging. **Never** in public production |
| `RATE_LIMIT_TRUST_CLOUDFLARE` | Optional | Server | `true` to key rate limits on `cf-connecting-ip` when deployed behind Cloudflare instead of Vercel |

> ⚠️ Never commit `.env.local` or your `SUPABASE_SECRET_KEY`.

---

## 🧪 Testing

```bash
npm test                        # 105 tests across 8 files (Node 22.18+)
npm run typecheck               # tsc --noEmit
npm run lint                    # ESLint
npm run build                   # production build
```

GitHub Actions runs lint, typecheck, the tests and `npm audit` on every push ([`ci.yml`](.github/workflows/ci.yml)).

| Suite | What it covers |
|---|---|
| `payment-requests.test.mjs` | Exact atomic amount parsing, asset rules, migration contract |
| `celo-settlement-and-altana.test.mjs` | Onchain verification: wrong chain, revert, underpay, replay, expiry |
| `altana-session-permissions.test.mjs` | Selector-locked, spend-capped session permissions and ERC-8004 scope |
| `security-hardening.test.mjs` | Rate limiting fail-closed, CSP and headers, API trust boundaries |
| `wallet-deeplinks.test.mjs` | "Open in your wallet" links (MetaMask, Trust Wallet, Coinbase Wallet) and MiniPay detection |
| `cngn-asset.test.mjs` | cNGN amounts and limits, payment payloads, settlement (wrong token, spoofed token, underpayment, revert) and the `002` migration |
| `saved-altana-wallets.test.mjs` | Saved Altana wallets per device (public credential only), reopening wallets before their first payment, and the Altana setup-failure message |
| `hydration-safety.test.mjs` | Dates and countdowns render the same on the server and in the browser (no React #418) |

---

## 🗺️ Roadmap

- [x] Naira payments with cNGN
- [ ] More Celo stablecoins (USDC, USDm) and local-currency display (KSh, ₱)
- [ ] USD₮ ↔ cNGN conversion with Textile FX, so customers pay in dollars and merchants receive naira
- [ ] Merchant sales history, CSV export and daily summaries
- [ ] Push / sound alert at the counter the moment an invoice is paid
- [ ] Multi-staff counters and multiple plaques per business
- [ ] Agent-to-merchant payments through ERC-8004 reputation

## 📄 License

[MIT](LICENSE). Use it, fork it, build on it.

---

<div align="center">

**TapYeti: a contactless checkout that settles straight to the merchant's wallet, for the next billion merchants.**

Built on Celo 💛

</div>
