# TapYeti — Contactless Celo Merchant Checkout (NFC + QR)

**TapYeti** turns any merchant counter into a non-custodial **Celo Mainnet** payment terminal. Merchants onboard with a verified business profile and cryptographically verified Celo receiving wallet, issue exact **USD₮** or **native CELO** payment requests, pin active invoices to a reusable **NFC NDEF / QR counter plaque**, and settle only after **independent backend RPC verification** confirms the transaction on Celo Mainnet.

---

## Core Architecture & Security Guarantees

1. **Non-Custodial Merchant Onboarding & Wallet Proof**
   - Merchants sign in via Supabase Auth, save their business identity, and prove ownership of their Celo Mainnet (`42220`) receiving address via a single-use, time-bound, origin-bound cryptographic challenge (`POST /api/wallet/challenge` → `POST /api/wallet/verify`).
   - Merchant wallets cannot be directly overwritten from the browser; `wallet_address`, `wallet_verified_at`, and `wallet_chain_id` are updated exclusively through the verified backend endpoint.

2. **Exact-Precision Celo Mainnet Assets (`src/lib/celo/tokens.ts`)**
   - **Official Tether USD (USD₮):** `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e` (ERC-20, 6 decimals, Celo Mainnet `42220`).
   - **Native CELO:** Native coin transfer (`token_address = null`, 18 decimals, Celo Mainnet `42220`).
   - Zero floating-point math: all amounts are parsed via `viem` (`parseUnits` / `formatUnits`), stored as PostgreSQL `numeric(78, 0)`, and exposed over PostgREST exclusively via `amount_atomic_text` (raw `amount_atomic` SELECT privilege is revoked to prevent IEEE-754 truncation on 18-decimal CELO).

3. **Reusable NFC Counter Plaque & Public Checkout**
   - Every verified merchant receives a permanent, non-guessable counter URL (`/c/[counterId]`) backed by `get_public_counter_checkout(p_public_counter_id)`.
   - Tapping the counter sticker or scanning the counter QR redirects immediately to the merchant's pinned active invoice (`/pay/[publicId]`).
   - Customers review the exact verified merchant name, destination wallet, asset, and amount, explicitly connect their wallet on Celo Mainnet (`42220`), and sign the exact transaction.

4. **Independent Backend Settlement Verification (`POST /api/payments/verify`)**
   - The verification endpoint accepts **only** `{ publicId, txHash }`. Browser-submitted amounts, recipients, payers, timestamps, and success claims are never trusted.
   - The server fetches the transaction, receipt, and confirmed block header directly from Celo Mainnet RPC (`CELO_RPC_URL` with fallback to `https://forno.celo.org` and `https://celo-rpc.publicnode.com`) and verifies all 9 invariants:
     1. Chain ID equals `42220` (Celo Mainnet)
     2. Receipt `status === "success"`
     3. Official USD₮ `Transfer(from, to, value)` log matches exact merchant recipient & atomic amount (supports both EOA and smart-wallet / Altana relayed transactions via `Transfer.from`), OR native CELO `tx.to` & `tx.value` match exact merchant recipient & wei amount
     4. Non-zero payer address
     5. Block timestamp inside `[created_at - 60s, min(expires_at, now + 60s)]` (anti-replay + late-verification of on-time blocks)
     6. Global `tx_hash` uniqueness across all invoices (cross-invoice replay protection)
   - Settlement writes execute exclusively via the `SECURITY DEFINER` PostgreSQL RPC `public.record_verified_payment_settlement(...)` with `service_role` direct table `UPDATE` revoked.

5. **Altana Smart-Wallet Session Permissions & ERC-8004 Agent Identity (`src/lib/altana/config.ts`)**
   - Integrated with `@altananetwork/sdk` (`^1.2.0`) targeting Celo Mainnet (`42220`), local KeyStore (`0x83b30935f36d6ccf9B1ec3b5E47F2866b97cd27c`), Relay (`https://relay.altana.network`), and ERC-8021 attribution (`altana,tapyeti`).
   - Least-privilege checkout session permissions: USD₮ sessions are selector-locked exclusively to `transfer(address,uint256)` on the official USD₮ contract with an exact invoice spend cap; native CELO sessions are locked to the verified merchant recipient and exact wei cap.
   - Canonical ERC-8004 agent identity registration helpers on Celo Mainnet (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`) strictly scoped to `register(string,(string,bytes)[])` and `setAgentURI(uint256,string)`.

---

## Project Structure

- `supabase/migrations/001_payment_requests.sql` — Idempotent PostgreSQL 17 migration (least-privilege ACLs, RLS, `payment_requests`, `public_counter_id`, atomic counter pinning RPC, public checkout RPCs, and verified settlement RPC).
- `src/lib/celo/tokens.ts` — Official Celo Mainnet USD₮ & native CELO asset definitions and exact decimal/atomic validators.
- `src/lib/celo/verify-payment.ts` — Deterministic onchain payment verifier, checkout payload builder, and Celo Mainnet RPC evidence fetcher.
- `src/lib/altana/config.ts` — Altana SDK Celo Mainnet configuration, least-privilege session permissions, and ERC-8004 agent identity utilities.
- `src/lib/payments/constants.ts` — Safe PostgREST projection columns (`PAYMENT_REQUEST_SAFE_COLUMNS`), validators, and shared types.
- `src/app/dashboard/page.tsx` — Merchant workspace with onboarding checklist, verified wallet connection, live payment request creation/QR/counter pinning, and Celo + Altana readiness overview.
- `src/app/pay/[publicId]/page.tsx` — Public customer checkout & verified digital receipt page.
- `src/app/c/[counterId]/page.tsx` — Reusable NFC counter landing page resolving the active pinned invoice.
- `src/app/api/payment-requests/` — Authenticated merchant invoice create, list, pin-to-counter, and cancel routes.
- `src/app/api/payments/verify/route.ts` — Independent server-side Celo Mainnet transaction verification & settlement route.
- `src/app/api/payments/[publicId]/status/route.ts` — Public read-only invoice status polling route.
- `tests/` — Unit, migration contract, Celo settlement verification, Altana SDK permission, and API security boundary tests.

---

## Environment Variables

Copy `.env.example` to `.env.local` and supply your values (never commit `.env.local`):

| Variable | Required | Scope | Purpose |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Public | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Yes | Public | Supabase publishable (anon) API key |
| `SUPABASE_SECRET_KEY` | Yes | Server-only | Supabase secret (`service_role`) key for verified wallet updates and settlement RPCs |
| `APP_URL` | Yes | Server-only | Canonical application origin for Origin/CSRF checks and wallet challenges |
| `CELO_RPC_URL` | Optional | Server-only | Dedicated Celo Mainnet RPC endpoint (falls back to `https://forno.celo.org` and `https://celo-rpc.publicnode.com`) |
| `UPSTASH_REDIS_REST_URL` | Yes (Production) | Server-only | Upstash Redis REST endpoint for atomic distributed rate limiting on public payment endpoints (production fails closed `503` if unset/malformed) |
| `UPSTASH_REDIS_REST_TOKEN` | Yes (Production) | Server-only | Upstash Redis REST bearer token for distributed rate limiting |
| `RATE_LIMIT_ALLOW_UNCONFIGURED` | Optional (`false` default) | Server-only | Deliberate opt-out allowing unconfigured rate limiting in temporary non-public staging; **must not** be enabled for public production traffic |

---

## Local Development & Verification

```bash
# Install dependencies
npm install

# Run unit, migration-contract, Celo verification, Altana, and API security tests
node --test tests/payment-requests.test.mjs tests/celo-settlement-and-altana.test.mjs

# Static typecheck & lint
npx tsc --noEmit
npm run lint

# Production build (Next.js 16 with cacheComponents)
npm run build

# Start local dev server
npm run dev
```

### Database Migration

Apply `supabase/migrations/001_payment_requests.sql` once in the target Supabase PostgreSQL 17 database and refresh the PostgREST schema cache (`NOTIFY pgrst, 'reload schema';`). The migration is fully idempotent and validated against PostgreSQL 17.12 with 76/76 SQL-level security, ACL, RLS, concurrency, and settlement assertions.

---

## Tech Stack & Attribution

- **Framework:** Next.js 16 (App Router, `cacheComponents`), React 19, TypeScript, Tailwind CSS v4
- **Blockchain:** Celo Mainnet (`42220`), Official Tether USD (`USD₮`), Native `CELO`, `viem`
- **Smart-Wallet & Agent Identity:** Altana (`@altananetwork/sdk`, ERC-8004, ERC-8021 `altana,tapyeti`)
- **Backend & Auth:** Supabase Auth, PostgreSQL 17, Row Level Security & `SECURITY DEFINER` RPCs
