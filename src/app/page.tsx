import Link from "next/link";
import {
  ContactlessField,
  TapYetiWordmark,
} from "@/components/brand/tapyeti-brand";
import {
  AssetPill,
  CheckoutSpecimenCard,
  NfcCounterPlaque,
  ReceiptAnatomyPreview,
} from "@/components/checkout/checkout-primitives";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon, type TapIconName } from "@/components/ui/tap-icons";

const JOURNEY_STEPS: ReadonlyArray<{
  number: string;
  label: string;
  title: string;
  description: string;
  caption: string;
  icon: TapIconName;
}> = [
  {
    number: "01",
    label: "Physical entry",
    title: "Tap the sticker or scan the QR",
    description:
      "One reusable NFC counter plaque or QR code opens your live TapYeti checkout page on the customer's phone—no app install required.",
    caption: "Reusable NFC URL · QR fallback",
    icon: "nfc",
  },
  {
    number: "02",
    label: "Explicit consent",
    title: "Review every detail before approving",
    description:
      "Customers inspect the merchant identity, exact USD₮ or CELO total, and verified receiving address before explicitly authorizing the payment.",
    caption: "Per-payment customer approval",
    icon: "shield",
  },
  {
    number: "03",
    label: "Direct settlement",
    title: "Verified onchain on Celo Mainnet",
    description:
      "Funds settle wallet-to-wallet directly into the merchant's verified Celo address, backed by independent onchain confirmation and a clear receipt.",
    caption: "Celo Mainnet RPC verification",
    icon: "receipt",
  },
];

const MERCHANT_PILLARS: ReadonlyArray<{
  title: string;
  description: string;
  icon: TapIconName;
}> = [
  {
    title: "One counter point, endlessly reusable",
    description:
      "Program a physical NFC sticker once or print a counter QR plaque. Pair it with live payment requests whenever a customer is ready to pay.",
    icon: "nfc",
  },
  {
    title: "Direct to your verified Celo wallet",
    description:
      "Prove wallet ownership with a signature on Celo Mainnet (42220). Customer payments route directly to your verified address—never held by a custodian.",
    icon: "wallet",
  },
  {
    title: "Built for USD₮ and native CELO",
    description:
      "Strict atomic validation for 6-decimal USD₮ and 18-decimal native CELO ensures exact amounts from invoice creation through onchain verification.",
    icon: "receipt",
  },
];

export default function HomePage() {
  return (
    <div className="min-h-screen bg-ivory text-navy">
      {/* Sticky Architectural Navigation */}
      <header className="sticky top-0 z-30 border-b border-line bg-ivory/92 backdrop-blur-md">
        <div className="mx-auto flex min-h-[74px] max-w-6xl items-center justify-between gap-4 px-5 py-2 sm:px-8">
          <TapYetiWordmark href="/" surface="light" size="md" />

          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-7 text-sm font-medium text-slate lg:flex"
          >
            <a
              href="#how-it-works"
              className="inline-flex min-h-[44px] items-center whitespace-nowrap px-1 transition-colors hover:text-navy"
            >
              How it works
            </a>
            <a
              href="#merchants"
              className="inline-flex min-h-[44px] items-center whitespace-nowrap px-1 transition-colors hover:text-navy"
            >
              For merchants
            </a>
            <a
              href="#security"
              className="inline-flex min-h-[44px] items-center whitespace-nowrap px-1 transition-colors hover:text-navy"
            >
              Security
            </a>
          </nav>

          <div className="flex shrink-0 items-center gap-2.5 sm:gap-3">
            <Link
              href="/sign-in"
              className="hidden min-h-[44px] items-center whitespace-nowrap rounded-xl px-3.5 text-sm font-semibold text-navy transition-colors hover:bg-ivory-subtle sm:inline-flex"
            >
              Sign in
            </Link>
            <Link
              href="/sign-in"
              className="inline-flex min-h-[44px] shrink-0 items-center gap-2 whitespace-nowrap rounded-xl bg-navy px-4 text-xs font-semibold text-ivory transition-all hover:bg-navy-elevated sm:px-4.5 sm:text-sm"
            >
              <span>Merchant workspace</span>
              <TapIcon name="arrow" className="h-3.5 w-3.5 shrink-0 text-citron" />
            </Link>
          </div>
        </div>
      </header>

      <main>
        {/* Hero — "The Art of the Tap" */}
        <section className="bg-tactile-grid relative overflow-hidden border-b border-line">
          <div className="mx-auto grid max-w-6xl items-center gap-12 px-5 py-16 sm:px-8 sm:py-20 lg:grid-cols-[1.06fr_0.94fr] lg:gap-14 lg:py-24">
            <div className="max-w-xl">
              <div className="inline-flex items-center gap-2.5 rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-xs font-semibold text-navy">
                <span className="relative flex h-2 w-2" aria-hidden="true">
                  <span className="animate-tap-pulse absolute inline-flex h-full w-full rounded-full bg-citron" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-navy" />
                </span>
                <span>The Art of the Tap · Built on Celo Mainnet</span>
              </div>

              <h1 className="font-display-tight mt-6 text-[42px] leading-[1.06] font-bold text-navy sm:text-[56px] lg:text-[62px]">
                Getting paid should feel as effortless as a{" "}
                <span className="relative inline-block pb-2">
                  <span>tap.</span>
                  <span
                    aria-hidden="true"
                    className="absolute right-0 bottom-0 left-0 h-1.5 rounded-full bg-citron"
                  />
                </span>
              </h1>

              <p className="mt-6 max-w-lg text-base leading-7 text-slate sm:text-[17px]">
                TapYeti connects physical NFC counter stickers and QR plaques
                with customer-authorized wallet payments on Celo—giving
                merchants instant clarity and customers complete control.
              </p>

              <div className="mt-8 flex flex-wrap items-center gap-3.5">
                <Link
                  href="/sign-in"
                  className="inline-flex h-12 items-center justify-center gap-2.5 rounded-xl bg-navy px-6 text-sm font-semibold text-ivory transition-all hover:-translate-y-0.5 hover:bg-navy-elevated"
                >
                  <span>Start as a merchant</span>
                  <TapIcon name="arrow-right" className="h-4 w-4 text-citron" />
                </Link>
                <a
                  href="#how-it-works"
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-line-strong bg-surface px-5 text-sm font-semibold text-navy transition-colors hover:bg-ivory-subtle"
                >
                  <span>See how it works</span>
                </a>
              </div>

              <div className="mt-9 flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-line pt-6 text-xs font-medium text-slate">
                <span className="inline-flex items-center gap-2">
                  <TapIcon name="shield" className="h-4 w-4 text-navy" />
                  Explicit per-payment approval
                </span>
                <span className="inline-flex items-center gap-2">
                  <TapIcon name="wallet" className="h-4 w-4 text-navy" />
                  Non-custodial settlement
                </span>
                <span className="inline-flex items-center gap-2">
                  <TapIcon name="nfc" className="h-4 w-4 text-navy" />
                  NFC + QR counter ready
                </span>
              </div>
            </div>

            {/* Contactless Tactile Stage */}
            <div
              aria-label="Illustrative TapYeti contactless checkout experience"
              className="relative flex items-center justify-center lg:justify-end"
            >
              <div className="relative w-full max-w-[440px] rounded-[28px] border border-navy/10 bg-navy p-5 sm:p-7">
                <ContactlessField
                  surface="dark"
                  animated
                  className="absolute -top-16 -right-16 h-80 w-80 opacity-85"
                />

                {/* Top Hardware Telemetry Strip */}
                <div className="relative z-10 mb-5 flex items-center justify-between text-[11px] text-ivory/80">
                  <span className="inline-flex items-center gap-2 font-mono tracking-wide uppercase">
                    <span className="h-2 w-2 rounded-full bg-citron" aria-hidden="true" />
                    Tap. Authorize. Pay.
                  </span>
                  <span className="font-mono text-ivory/75">CHAIN 42220</span>
                </div>

                <div className="relative z-10 flex justify-center">
                  <CheckoutSpecimenCard />
                </div>

                {/* Tactile Physical NFC Counter Badge */}
                <div className="relative z-10 mt-4 flex items-center justify-between gap-3 rounded-xl border border-ivory/15 bg-navy-elevated px-4 py-3 text-ivory">
                  <div className="flex items-center gap-3">
                    <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-citron text-navy">
                      <TapIcon name="nfc" className="h-4.5 w-4.5" />
                    </span>
                    <div>
                      <p className="text-xs font-semibold text-ivory">
                        Reusable NFC + QR entry
                      </p>
                      <p className="text-[11px] text-ivory/75">
                        Opens checkout instantly on tap
                      </p>
                    </div>
                  </div>
                  <span className="shrink-0 whitespace-nowrap rounded-md border border-ivory/20 px-2 py-1 font-mono text-[10px] text-citron">
                    USD₮ · CELO
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Principle Ribbon */}
        <section
          aria-label="Core platform attributes"
          className="border-b border-line bg-surface"
        >
          <div className="mx-auto grid max-w-6xl grid-cols-2 gap-4 px-5 py-6 sm:px-8 md:grid-cols-4">
            {[
              { icon: "nfc" as const, label: "Tap or scan", sub: "NFC sticker & QR code" },
              { icon: "shield" as const, label: "Customer consent", sub: "Explicit review first" },
              { icon: "wallet" as const, label: "Direct wallets", sub: "Zero custodial holding" },
              { icon: "check" as const, label: "Onchain proof", sub: "Verified on Celo" },
            ].map((item) => (
              <div key={item.label} className="flex items-center gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-ivory text-navy">
                  <TapIcon name={item.icon} className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-navy">{item.label}</p>
                  <p className="truncate text-[11px] text-slate">{item.sub}</p>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* How It Works */}
        <section id="how-it-works" className="py-20 sm:py-24">
          <div className="mx-auto max-w-6xl px-5 sm:px-8">
            <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
              <div className="max-w-xl">
                <p className="font-mono text-xs font-semibold tracking-[0.16em] text-slate uppercase">
                  How it works
                </p>
                <h2 className="font-display-tight mt-3 text-3xl font-bold text-navy sm:text-4xl">
                  Three deliberate moments from counter tap to verified receipt.
                </h2>
              </div>
              <p className="max-w-sm text-sm leading-6 text-slate">
                No copying long wallet addresses, no guesswork over token
                decimals, and no silent debits.
              </p>
            </div>

            <div className="mt-12 grid gap-5 md:grid-cols-3">
              {JOURNEY_STEPS.map((step, index) => (
                <article
                  key={step.number}
                  className={`group flex flex-col justify-between rounded-2xl border p-7 transition-all hover:-translate-y-0.5 ${
                    index === 1
                      ? "border-navy bg-navy text-ivory"
                      : "border-line bg-surface text-navy"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between">
                      <span
                        className={`tabular-figure text-2xl font-bold ${
                          index === 1 ? "text-citron" : "text-navy/30"
                        }`}
                      >
                        {step.number}
                      </span>
                      <span
                        className={`flex h-10 w-10 items-center justify-center rounded-xl ${
                          index === 1
                            ? "bg-ivory/10 text-citron"
                            : "border border-line bg-ivory text-navy"
                        }`}
                      >
                        <TapIcon name={step.icon} className="h-5 w-5" />
                      </span>
                    </div>

                    <p
                      className={`mt-7 font-mono text-[11px] font-medium tracking-[0.12em] uppercase ${
                        index === 1 ? "text-ivory/75" : "text-slate"
                      }`}
                    >
                      {step.label}
                    </p>
                    <h3 className="font-display-tight mt-2 text-xl font-bold">
                      {step.title}
                    </h3>
                    <p
                      className={`mt-3 text-sm leading-6 ${
                        index === 1 ? "text-ivory/80" : "text-slate"
                      }`}
                    >
                      {step.description}
                    </p>
                  </div>

                  <div
                    className={`mt-7 flex items-center justify-between border-t pt-4 font-mono text-[11px] ${
                      index === 1
                        ? "border-ivory/15 text-citron"
                        : "border-line text-slate"
                    }`}
                  >
                    <span>{step.caption}</span>
                    <span aria-hidden="true" className="opacity-60">
                      {step.number}/03
                    </span>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* For Merchants — Dark Architectural Band */}
        <section
          id="merchants"
          className="bg-tactile-grid-dark relative overflow-hidden bg-navy py-20 text-ivory sm:py-24"
        >
          <ContactlessField
            surface="dark"
            className="absolute -bottom-32 -left-24 h-96 w-96 opacity-60"
          />

          <div className="relative z-10 mx-auto grid max-w-6xl items-center gap-12 px-5 sm:px-8 lg:grid-cols-[0.95fr_1.05fr] lg:gap-16">
            <div>
              <p className="font-mono text-xs font-semibold tracking-[0.16em] text-citron uppercase">
                For merchants
              </p>
              <h2 className="font-display-tight mt-3 text-3xl font-bold text-ivory sm:text-4xl">
                Turn any counter into a cryptographic payment point.
              </h2>
              <p className="mt-4 text-sm leading-7 text-ivory/75 sm:text-base">
                Register your business, prove ownership of your Celo Mainnet
                receiving wallet with a signature, and prepare your counter for
                contactless USD₮ and CELO payments.
              </p>

              <div className="mt-6 flex flex-wrap gap-2.5">
                <AssetPill symbol="USDT" surface="dark" />
                <AssetPill symbol="CELO" surface="dark" />
              </div>

              <div className="mt-8">
                <NfcCounterPlaque
                  merchantName="Your Business Counter"
                  subtitle="Reusable NFC sticker + scannable QR code"
                  statusLabel="Celo Mainnet"
                />
              </div>

              <div className="mt-8">
                <Link
                  href="/sign-in"
                  className="focus-citron inline-flex h-12 items-center gap-2.5 rounded-xl bg-citron px-6 text-sm font-bold text-navy transition-colors hover:bg-citron-hover"
                >
                  <span>Open merchant workspace</span>
                  <TapIcon name="arrow-right" className="h-4 w-4" />
                </Link>
              </div>
            </div>

            <div className="space-y-4">
              {MERCHANT_PILLARS.map((pillar) => (
                <div
                  key={pillar.title}
                  className="rounded-2xl border border-ivory/12 bg-navy-elevated/90 p-6 transition-colors hover:border-ivory/25"
                >
                  <div className="flex items-start gap-4">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-citron/25 bg-citron/12 text-citron">
                      <TapIcon name={pillar.icon} className="h-5 w-5" />
                    </span>
                    <div>
                      <h3 className="font-display-tight text-lg font-bold text-ivory">
                        {pillar.title}
                      </h3>
                      <p className="mt-1.5 text-sm leading-6 text-ivory/80">
                        {pillar.description}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Security & Digital Receipt Architecture */}
        <section id="security" className="py-20 sm:py-24">
          <div className="mx-auto max-w-6xl px-5 sm:px-8">
            <div className="grid items-center gap-8 rounded-[26px] border border-line-strong bg-surface p-7 sm:p-10 lg:grid-cols-[1.15fr_0.85fr] lg:p-12">
              <div>
                <StatusBadge
                  tone="verified"
                  label="Security-first architecture"
                />

                <h2 className="font-display-tight mt-5 text-3xl font-bold text-navy sm:text-4xl">
                  A tap opens checkout. It never authorizes a payment.
                </h2>

                <p className="mt-4 max-w-xl text-sm leading-7 text-slate sm:text-base">
                  Every TapYeti payment is built around transparent review,
                  cryptographic ownership checks, and independent onchain
                  verification—never blind debits or custodial balances.
                </p>

                <ul className="mt-7 grid gap-3 sm:grid-cols-2">
                  {[
                    "Signature-verified merchant wallets",
                    "Immutable invoice recipient snapshots",
                    "Scoped, revocable session permissions",
                    "Independent Celo RPC settlement checks",
                  ].map((item) => (
                    <li
                      key={item}
                      className="flex items-center gap-2.5 text-xs font-semibold text-navy sm:text-sm"
                    >
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-citron text-navy">
                        <TapIcon name="check" className="h-3 w-3" />
                      </span>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="space-y-4">
                <ReceiptAnatomyPreview />
                <div className="flex flex-col gap-2 rounded-xl border border-line bg-ivory px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <span className="font-medium text-slate">
                    Ready to configure your receiving wallet?
                  </span>
                  <Link
                    href="/sign-in"
                    className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 self-start whitespace-nowrap rounded-lg px-2 font-bold text-navy transition-colors hover:bg-ivory-subtle sm:self-auto"
                  >
                    <span>Sign in</span>
                    <TapIcon name="arrow" className="h-3.5 w-3.5 shrink-0" />
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="border-t border-line bg-surface py-10">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-6 px-5 sm:flex-row sm:items-center sm:px-8">
          <TapYetiWordmark href="/" surface="light" size="sm" showTagline />

          <div className="flex flex-wrap items-center gap-4 text-xs font-medium text-slate">
            <span className="inline-flex items-center gap-2 whitespace-nowrap font-mono">
              <span className="h-2 w-2 rounded-full bg-citron ring-1 ring-navy/30" aria-hidden="true" />
              Celo Mainnet · 42220
            </span>
            <Link
              href="/sign-in"
              className="inline-flex min-h-[44px] items-center whitespace-nowrap rounded-lg px-2.5 font-semibold text-navy transition-colors hover:bg-ivory-subtle"
            >
              Merchant sign in
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
