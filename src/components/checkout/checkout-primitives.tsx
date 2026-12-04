import { ContactlessField, TapYetiMark } from "@/components/brand/tapyeti-brand";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon } from "@/components/ui/tap-icons";
import { getAssetDisplaySymbol, type AssetSymbol } from "@/lib/celo/tokens";

const ASSET_PILL_DETAIL: Record<AssetSymbol, string> = {
  USDT: "ERC-20 · 6 dec",
  CELO: "Native · 18 dec",
  CNGN: "Naira · 6 dec",
};

const ASSET_PILL_DOT: Record<AssetSymbol, string> = {
  USDT: "bg-[#11845a]",
  CELO: "bg-citron ring-1 ring-navy/30",
  CNGN: "bg-[#008751]",
};

/**
 * Reusable asset badge establishing the visual treatment for supported Celo assets
 * across merchant invoice creation, checkout review, and digital receipts.
 */
export function AssetPill({
  symbol,
  surface = "light",
}: {
  symbol: AssetSymbol;
  surface?: "light" | "dark";
}) {
  const display = getAssetDisplaySymbol(symbol);
  const detail = ASSET_PILL_DETAIL[symbol];

  return (
    <span
      className={`inline-flex items-center gap-2 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium ${
        surface === "dark"
          ? "border-ivory/20 bg-ivory/10 text-ivory"
          : "border-line bg-ivory text-navy"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${ASSET_PILL_DOT[symbol]}`}
        aria-hidden="true"
      />
      <span className="font-semibold">{display}</span>
      <span
        className={`font-mono text-[10px] ${
          surface === "dark" ? "text-ivory/80" : "text-slate"
        }`}
      >
        {detail}
      </span>
    </span>
  );
}

/**
 * Physical NFC Sticker & QR Counter Plaque visual specimen.
 * Establishes the physical-meets-digital counter hardware language for TapYeti.
 */
export function NfcCounterPlaque({
  merchantName,
  subtitle = "Tap with phone or scan QR",
  statusLabel = "NFC + QR ready",
  compact = false,
}: {
  merchantName: string;
  subtitle?: string;
  statusLabel?: string;
  compact?: boolean;
}) {
  return (
    <div
      className={`relative overflow-hidden rounded-2xl border border-ivory/15 bg-navy text-ivory ${
        compact ? "p-5" : "p-6 sm:p-7"
      }`}
    >
      <ContactlessField
        surface="dark"
        animated
        className="absolute -top-24 -right-24 h-72 w-72 opacity-80"
      />

      <div className="relative z-10">
        <div className="flex items-center justify-between gap-3">
          <div className="inline-flex items-center gap-2">
            <TapYetiMark theme="citron" size="sm" />
            <span className="font-display-tight text-sm font-bold tracking-tight text-ivory">
              tapyeti
            </span>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-citron/35 bg-citron/12 px-2.5 py-0.5 font-mono text-[10px] font-medium tracking-wide text-citron">
            <span className="h-1.5 w-1.5 rounded-full bg-citron" aria-hidden="true" />
            {statusLabel}
          </span>
        </div>

        {/* Physical NFC Tap Target */}
        <div className="my-5 flex items-center gap-4">
          <div className="relative flex h-14 w-14 shrink-0 items-center justify-center rounded-full border border-citron/45 bg-navy-elevated">
            <span
              className="animate-tap-pulse absolute inset-0 rounded-full border border-citron/50"
              aria-hidden="true"
            />
            <TapIcon name="nfc" className="h-6 w-6 text-citron" />
          </div>

          <div className="min-w-0">
            <p className="text-[10px] font-semibold tracking-[0.16em] text-ivory/75 uppercase">
              Counter Payment Point
            </p>
            <p className="font-display-tight mt-0.5 truncate text-lg font-bold text-ivory">
              {merchantName}
            </p>
            <p className="mt-0.5 text-xs text-ivory/80">{subtitle}</p>
          </div>
        </div>

        {/* Bottom QR + Network Bar */}
        <div className="flex items-center justify-between gap-3 border-t border-ivory/15 pt-3.5 text-[11px] text-ivory/80">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <TapIcon name="qr" className="h-3.5 w-3.5 shrink-0 text-citron" />
            QR fallback included
          </span>
          <span className="whitespace-nowrap font-mono text-[10px] font-medium text-ivory/75">
            CELO · 42220
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Customer Checkout & Payment Authorization Specimen Card.
 * Establishes the exact visual grammar for future customer checkout pages:
 * merchant header, tabular financial amount, Celo network badge, explicit authorization
 * notice, and restrained non-custodial action button.
 */
export function CheckoutSpecimenCard({
  merchantName = "Northstar Coffee",
  amount = "25.00",
  asset = "USD₮",
  memo = "Counter order · 2x Flat White",
  recipientPreview = "0x71C...94E2",
  illustrativeLabel = "Illustrative checkout preview",
}: {
  merchantName?: string;
  amount?: string;
  asset?: "USD₮" | "CELO";
  memo?: string;
  recipientPreview?: string;
  illustrativeLabel?: string;
}) {
  const initial = merchantName.trim().charAt(0).toUpperCase() || "T";

  return (
    <div className="relative w-full max-w-[372px] overflow-hidden rounded-[22px] border border-line-strong bg-surface text-navy shadow-[0_24px_60px_-24px_rgba(11,22,44,0.22)]">
      {/* Top Bar */}
      <div className="flex items-center justify-between border-b border-line bg-ivory/65 px-5 py-3">
        <span className="font-mono text-[10px] font-semibold tracking-[0.12em] text-slate uppercase">
          {illustrativeLabel}
        </span>
        <StatusBadge tone="network" label="Celo" className="px-2.5 py-0.5 text-[11px]" />
      </div>

      <div className="p-6">
        {/* Merchant Identity */}
        <div className="flex items-center gap-3.5">
          <div
            aria-hidden="true"
            className="font-display-tight flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-navy text-lg font-bold text-citron"
          >
            {initial}
          </div>
          <div className="min-w-0">
            <p className="font-display-tight truncate text-base font-bold text-navy">
              {merchantName}
            </p>
            <p className="truncate text-xs text-slate">{memo}</p>
          </div>
        </div>

        {/* Amount Display */}
        <div className="mt-6 rounded-2xl border border-line bg-ivory/75 p-4">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate">
            <span>Payment total</span>
            <span className="font-mono text-[10px] text-slate-muted">
              To {recipientPreview}
            </span>
          </div>

          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="tabular-figure text-4xl font-bold text-navy">
              {amount}
            </span>
            <span className="font-display-tight text-sm font-bold tracking-wide text-slate">
              {asset}
            </span>
          </div>
        </div>

        {/* Explicit Authorization Guarantee */}
        <div className="mt-4 flex items-start gap-3 rounded-xl border border-line bg-surface p-3.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-navy text-citron">
            <TapIcon name="shield" className="h-4 w-4" />
          </span>
          <div>
            <p className="text-xs font-semibold text-navy">
              Your explicit confirmation comes first
            </p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-slate">
              A tap opens checkout. Funds never move until you review and approve.
            </p>
          </div>
        </div>

        {/* Non-interactive Specimen Action */}
        <div
          aria-hidden="true"
          className="mt-5 flex h-11 items-center justify-center gap-2 rounded-xl bg-navy px-4 text-xs font-semibold text-ivory"
        >
          <span>Review &amp; authorize payment</span>
          <TapIcon name="arrow-right" className="h-3.5 w-3.5 text-citron" />
        </div>

        <p className="mt-3 text-center text-[10px] text-slate-muted">
          Design preview only · No transaction is initiated.
        </p>
      </div>
    </div>
  );
}

/**
 * Digital Receipt Anatomy Preview.
 * Establishes the visual structure for post-verification digital receipts
 * (status, exact asset & amount, verified onchain hash slot, Celo Mainnet confirmation).
 */
export function ReceiptAnatomyPreview() {
  return (
    <div className="rounded-2xl border border-line bg-surface p-5 text-navy">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="inline-flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-ivory text-navy">
            <TapIcon name="receipt" className="h-3.5 w-3.5" />
          </span>
          <span className="text-xs font-semibold tracking-tight text-navy">
            Digital receipt blueprint
          </span>
        </div>
        <StatusBadge tone="paid" label="Verified onchain" className="text-[11px]" />
      </div>

      <div className="receipt-divider my-4" aria-hidden="true" />

      <dl className="space-y-3 text-xs">
        <div className="flex items-baseline justify-between gap-4">
          <dt className="shrink-0 text-slate">Settlement network</dt>
          <dd className="text-right font-mono font-medium text-navy">
            Celo Mainnet (42220)
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-4">
          <dt className="shrink-0 text-slate">Supported assets</dt>
          <dd className="text-right font-medium text-navy">
            USD₮ · Native CELO
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-4">
          <dt className="shrink-0 text-slate">Verification check</dt>
          <dd className="text-right font-medium text-[#0e6343]">
            Independent RPC receipt
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-4">
          <dt className="shrink-0 text-slate">Recipient binding</dt>
          <dd className="text-right font-medium text-navy">
            Immutable verified snapshot
          </dd>
        </div>
      </dl>
    </div>
  );
}
