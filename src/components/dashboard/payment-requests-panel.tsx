"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import { AssetPill } from "@/components/checkout/checkout-primitives";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon } from "@/components/ui/tap-icons";
import { LocalTime } from "@/components/ui/local-time";
import { getAssetDisplaySymbol, type AssetSymbol } from "@/lib/celo/tokens";

const ASSET_OPTIONS: ReadonlyArray<{
  readonly symbol: AssetSymbol;
  readonly detail: string;
  readonly placeholder: string;
}> = [
  { symbol: "USDT", detail: "6 dec", placeholder: "e.g. 12.50" },
  { symbol: "CELO", detail: "18 dec", placeholder: "e.g. 5.25" },
  { symbol: "CNGN", detail: "naira", placeholder: "e.g. 5000" },
];
import {
  CELOSCAN_TX_BASE_URL,
  DEFAULT_INVOICE_EXPIRY_MINUTES,
  INVOICE_EXPIRY_MINUTES_OPTIONS,
  MAX_INVOICE_MEMO_LENGTH,
  formatShortTxHash,
  getEffectivePaymentStatus,
  type MerchantPaymentRequest,
} from "@/lib/payments/constants";

type PaymentRequestsPanelProps = {
  isMerchantReady: boolean;
  migrationPending: boolean;
  initialPaymentRequests: MerchantPaymentRequest[];
  appOrigin: string;
};

export function PaymentRequestsPanel({
  isMerchantReady,
  migrationPending,
  initialPaymentRequests,
  appOrigin,
}: PaymentRequestsPanelProps) {
  const router = useRouter();
  const [requests, setRequests] = useState<MerchantPaymentRequest[]>(
    initialPaymentRequests
  );
  const [assetSymbol, setAssetSymbol] = useState<AssetSymbol>("USDT");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [expiresInMinutes, setExpiresInMinutes] = useState<number>(
    DEFAULT_INVOICE_EXPIRY_MINUTES
  );
  const [pinToCounter, setPinToCounter] = useState(true);

  const [creating, setCreating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [qrInvoice, setQrInvoice] = useState<MerchantPaymentRequest | null>(null);
  const [qrState, setQrState] = useState<{
    publicId: string;
    dataUrl: string;
  } | null>(null);

  useEffect(() => {
    if (!qrInvoice) {
      return;
    }

    const origin =
      typeof window !== "undefined" ? window.location.origin : appOrigin;
    const checkoutUrl = `${origin}/pay/${qrInvoice.public_id}`;
    const targetPublicId = qrInvoice.public_id;

    let cancelled = false;
    QRCode.toDataURL(checkoutUrl, {
      width: 240,
      margin: 2,
      color: {
        dark: "#0B162C",
        light: "#FFFFFF",
      },
    })
      .then((url) => {
        if (!cancelled) {
          setQrState({ publicId: targetPublicId, dataUrl: url });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQrState(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [qrInvoice, appOrigin]);

  const qrDataUrl =
    qrInvoice && qrState?.publicId === qrInvoice.public_id
      ? qrState.dataUrl
      : null;

  function getCheckoutUrl(publicId: string): string {
    const origin =
      typeof window !== "undefined" ? window.location.origin : appOrigin;
    return `${origin}/pay/${publicId}`;
  }

  async function copyCheckoutLink(publicId: string) {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(getCheckoutUrl(publicId));
      setCopiedId(publicId);
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      setCopiedId(null);
    }
  }

  async function refreshList() {
    setRefreshing(true);
    setError("");
    try {
      const response = await fetch("/api/payment-requests", {
        method: "GET",
        cache: "no-store",
      });
      const data = (await response.json()) as {
        paymentRequests?: MerchantPaymentRequest[];
        error?: string;
      };
      if (!response.ok || !data.paymentRequests) {
        throw new Error(data.error ?? "Could not refresh payment requests.");
      }
      setRequests(data.paymentRequests);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not refresh payment requests."
      );
    } finally {
      setRefreshing(false);
    }
  }

  async function handleCreate(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setCreating(true);
    setError("");
    setSuccess("");

    try {
      const response = await fetch("/api/payment-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          assetSymbol,
          amount: amount.trim(),
          memo: memo.trim() || null,
          expiresInMinutes,
          isActiveCounter: pinToCounter,
        }),
      });

      const data = (await response.json()) as {
        paymentRequest?: MerchantPaymentRequest;
        error?: string;
      };

      if (!response.ok || !data.paymentRequest) {
        throw new Error(data.error ?? "Could not create payment request.");
      }

      const created = data.paymentRequest;
      setRequests((prev) => [
        created,
        ...prev.map((item) =>
          created.is_active_counter ? { ...item, is_active_counter: false } : item
        ),
      ]);
      setAmount("");
      setMemo("");
      setQrInvoice(created);
      setSuccess(
        created.is_active_counter
          ? `Created ${created.amount_display} ${getAssetDisplaySymbol(created.asset_symbol)} request and pinned it to your NFC counter.`
          : `Created ${created.amount_display} ${getAssetDisplaySymbol(created.asset_symbol)} payment request.`
      );
      router.refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not create payment request."
      );
    } finally {
      setCreating(false);
    }
  }

  async function handleActivate(publicId: string) {
    setBusyId(publicId);
    setError("");
    setSuccess("");
    try {
      const response = await fetch(
        `/api/payment-requests/${publicId}/activate`,
        { method: "POST" }
      );
      const data = (await response.json()) as { success?: boolean; error?: string };
      if (!response.ok || !data.success) {
        throw new Error(data.error ?? "Could not pin invoice to counter.");
      }

      setRequests((prev) =>
        prev.map((item) => ({
          ...item,
          is_active_counter: item.public_id === publicId,
        }))
      );
      setSuccess("Pinned payment request to your live NFC counter plaque.");
      router.refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not pin invoice to counter."
      );
    } finally {
      setBusyId(null);
    }
  }

  async function handleCancel(publicId: string) {
    setBusyId(publicId);
    setError("");
    setSuccess("");
    try {
      const response = await fetch(
        `/api/payment-requests/${publicId}/cancel`,
        { method: "POST" }
      );
      const data = (await response.json()) as {
        paymentRequest?: MerchantPaymentRequest;
        error?: string;
      };
      if (!response.ok || !data.paymentRequest) {
        throw new Error(data.error ?? "Could not cancel payment request.");
      }

      const updated = data.paymentRequest;
      setRequests((prev) =>
        prev.map((item) => (item.public_id === publicId ? updated : item))
      );
      if (qrInvoice?.public_id === publicId) {
        setQrInvoice(null);
      }
      setSuccess("Payment request cancelled.");
      router.refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not cancel payment request."
      );
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section
      id="payment-activity"
      aria-labelledby="payment-activity-heading"
      className="overflow-hidden rounded-[22px] border border-line-strong bg-surface"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-ivory/65 px-6 py-4 sm:px-7">
        <div>
          <h2
            id="payment-activity-heading"
            className="font-display-tight text-lg font-bold text-navy"
          >
            Payment requests &amp; activity
          </h2>
          <p className="text-xs text-slate">
            Create USD₮, CELO or cNGN counter invoices with independent Celo Mainnet verification
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <AssetPill symbol="USDT" />
          <AssetPill symbol="CELO" />
          <AssetPill symbol="CNGN" />
          {!migrationPending && (
            <button
              type="button"
              onClick={refreshList}
              disabled={refreshing}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 text-xs font-semibold text-navy transition-colors hover:border-navy hover:bg-ivory disabled:opacity-55"
            >
              <TapIcon
                name="refresh"
                className={`h-3.5 w-3.5 ${refreshing ? "animate-subtle-spin" : ""}`}
              />
              <span>Refresh</span>
            </button>
          )}
        </div>
      </div>

      {/* Status Legend */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-6 py-3 sm:px-7">
        <span className="mr-1 font-mono text-[10px] font-semibold tracking-wider text-slate-muted uppercase">
          Statuses
        </span>
        <StatusBadge tone="pending" label="Pending" className="px-2.5 py-0.5 text-[11px]" />
        <StatusBadge tone="paid" label="Paid" className="px-2.5 py-0.5 text-[11px]" />
        <StatusBadge tone="expired" label="Expired" className="px-2.5 py-0.5 text-[11px]" />
        <StatusBadge tone="cancelled" label="Cancelled" className="px-2.5 py-0.5 text-[11px]" />
      </div>

      <div className="p-6 sm:p-7">
        {migrationPending && (
          <div
            role="note"
            className="mb-6 flex items-start gap-3 rounded-xl border border-[#efd596] bg-[#fef7e6] p-4 text-sm text-[#7c4a08]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p className="font-semibold">Database migration pending deployment</p>
              <p className="mt-1 text-xs leading-5">
                Apply <code className="font-mono">supabase/migrations/001_payment_requests.sql</code>{" "}
                in Supabase to enable live invoice creation, NFC counter URLs, and verified Celo settlement.
              </p>
            </div>
          </div>
        )}

        {/* Create Invoice Form */}
        {isMerchantReady && !migrationPending ? (
          <form
            onSubmit={handleCreate}
            className="rounded-2xl border border-line-strong bg-ivory/45 p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display-tight text-base font-bold text-navy">
                New payment request
              </h3>
              <span className="font-mono text-[10px] font-medium text-slate uppercase">
                Celo Mainnet · 42220
              </span>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {/* Asset Selector */}
              <div>
                <span className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase">
                  Asset
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {ASSET_OPTIONS.map(({ symbol: sym, detail }) => {
                    const selected = assetSymbol === sym;
                    return (
                      <button
                        key={sym}
                        type="button"
                        onClick={() => setAssetSymbol(sym)}
                        className={`flex h-11 items-center justify-center gap-2 rounded-xl border text-xs font-bold transition-colors ${
                          selected
                            ? "border-navy bg-navy text-ivory"
                            : "border-line-strong bg-surface text-navy hover:border-navy/50"
                        }`}
                      >
                        <span>{getAssetDisplaySymbol(sym)}</span>
                        <span
                          className={`font-mono text-[10px] font-medium ${
                            selected ? "text-citron" : "text-slate"
                          }`}
                        >
                          {detail}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Amount Input */}
              <div>
                <label
                  htmlFor="invoice-amount"
                  className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
                >
                  Amount ({getAssetDisplaySymbol(assetSymbol)})
                </label>
                <input
                  id="invoice-amount"
                  type="text"
                  inputMode="decimal"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder={
                    ASSET_OPTIONS.find((o) => o.symbol === assetSymbol)?.placeholder
                  }
                  className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3.5 font-mono text-sm font-semibold text-navy placeholder:font-sans placeholder:font-normal placeholder:text-slate-muted/75 focus:border-navy focus-visible:ring-2 focus-visible:ring-navy/20"
                />
              </div>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_140px]">
              {/* Memo */}
              <div>
                <label
                  htmlFor="invoice-memo"
                  className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
                >
                  Order memo <span className="font-normal text-slate">(optional)</span>
                </label>
                <input
                  id="invoice-memo"
                  type="text"
                  maxLength={MAX_INVOICE_MEMO_LENGTH}
                  value={memo}
                  onChange={(e) => setMemo(e.target.value)}
                  placeholder="e.g. 2x Flat White · Counter #1"
                  className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3.5 text-sm text-navy placeholder:text-slate-muted/75 focus:border-navy focus-visible:ring-2 focus-visible:ring-navy/20"
                />
              </div>

              {/* Expiry */}
              <div>
                <label
                  htmlFor="invoice-expiry"
                  className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
                >
                  Expires in
                </label>
                <select
                  id="invoice-expiry"
                  value={expiresInMinutes}
                  onChange={(e) => setExpiresInMinutes(Number(e.target.value))}
                  className="h-11 w-full rounded-xl border border-line-strong bg-surface px-3 text-sm font-medium text-navy focus:border-navy"
                >
                  {INVOICE_EXPIRY_MINUTES_OPTIONS.map((mins) => (
                    <option key={mins} value={mins}>
                      {mins} min
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-xs font-medium text-navy">
                <input
                  type="checkbox"
                  checked={pinToCounter}
                  onChange={(e) => setPinToCounter(e.target.checked)}
                  className="h-4 w-4 rounded border-line-strong accent-navy"
                />
                <span>Pin immediately to my NFC counter plaque</span>
              </label>

              <button
                type="submit"
                disabled={creating}
                className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-colors hover:bg-navy-elevated disabled:cursor-not-allowed disabled:opacity-55"
              >
                {creating ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-ivory/30 border-t-citron"
                    />
                    <span>Creating...</span>
                  </>
                ) : (
                  <>
                    <TapIcon name="nfc" className="h-4 w-4 text-citron" />
                    <span>Create payment request</span>
                  </>
                )}
              </button>
            </div>
          </form>
        ) : !migrationPending ? (
          <div className="rounded-2xl border border-dashed border-line-strong bg-ivory/50 p-6 text-center">
            <p className="text-sm font-semibold text-navy">
              Complete business profile and Celo wallet verification to create payment requests
            </p>
            <p className="mt-1 text-xs text-slate">
              Every invoice snapshots your verified business name and Celo Mainnet wallet address immutably.
            </p>
          </div>
        ) : null}

        {/* Alerts */}
        {success && (
          <div
            role="status"
            aria-live="polite"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#b7e1cc] bg-[#e7f6ee] px-4 py-3 text-sm text-[#0e6343]"
          >
            <TapIcon name="check" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{success}</p>
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] px-4 py-3 text-sm text-[#9b1636]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{error}</p>
          </div>
        )}

        {/* Active QR Preview Card */}
        {qrInvoice && (
          <div className="mt-5 rounded-2xl border border-navy/20 bg-ivory/75 p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge
                    tone={getEffectivePaymentStatus(
                      qrInvoice.status,
                      qrInvoice.expires_at
                    )}
                    className="px-2.5 py-0.5 text-[11px]"
                  />
                  {qrInvoice.is_active_counter && (
                    <StatusBadge
                      tone="citron"
                      label="Active on NFC counter"
                      className="px-2.5 py-0.5 text-[11px]"
                    />
                  )}
                </div>

                <p className="tabular-figure mt-2 text-2xl font-bold text-navy">
                  {qrInvoice.amount_display}{" "}
                  <span className="text-base font-semibold text-slate">
                    {getAssetDisplaySymbol(qrInvoice.asset_symbol)}
                  </span>
                </p>

                {qrInvoice.memo && (
                  <p className="mt-1 text-xs text-slate">{qrInvoice.memo}</p>
                )}

                <p className="mt-2 break-all font-mono text-[11px] text-slate">
                  {getCheckoutUrl(qrInvoice.public_id)}
                </p>

                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => copyCheckoutLink(qrInvoice.public_id)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3 text-xs font-semibold text-navy hover:border-navy"
                  >
                    <TapIcon
                      name={copiedId === qrInvoice.public_id ? "check" : "copy"}
                      className="h-3.5 w-3.5"
                    />
                    <span>
                      {copiedId === qrInvoice.public_id ? "Copied link" : "Copy checkout link"}
                    </span>
                  </button>

                  <Link
                    href={`/pay/${qrInvoice.public_id}`}
                    target="_blank"
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-navy px-3 text-xs font-semibold text-ivory hover:bg-navy-elevated"
                  >
                    <span>Open checkout</span>
                    <TapIcon name="arrow" className="h-3.5 w-3.5 text-citron" />
                  </Link>

                  <button
                    type="button"
                    onClick={() => setQrInvoice(null)}
                    className="inline-flex h-9 items-center rounded-lg px-2.5 text-xs font-medium text-slate hover:text-navy"
                  >
                    Hide QR
                  </button>
                </div>
              </div>

              {qrDataUrl && (
                <div className="shrink-0 rounded-xl border border-line-strong bg-white p-2.5">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={qrDataUrl}
                    alt={`QR code for payment request ${qrInvoice.public_id}`}
                    width={136}
                    height={136}
                    className="h-[136px] w-[136px] rounded-lg"
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* Ledger */}
        {requests.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <div className="relative mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-ivory text-navy">
              <TapIcon name="receipt" className="h-5 w-5" />
            </div>
            <h3 className="font-display-tight mt-3.5 text-base font-bold text-navy">
              No payment requests yet
            </h3>
            <p className="mx-auto mt-1.5 max-w-md text-xs leading-6 text-slate">
              {isMerchantReady && !migrationPending
                ? "Create your first USD₮, CELO or cNGN payment request above. Pinning it makes it live immediately on your NFC counter plaque."
                : "Once setup and database migration are active, every USD₮, CELO and cNGN invoice and verified onchain receipt will appear here."}
            </p>
          </div>
        ) : (
          <ul className="mt-6 divide-y divide-line">
            {requests.map((item) => {
              const effectiveStatus = getEffectivePaymentStatus(
                item.status,
                item.expires_at
              );
              const isPendingLive = effectiveStatus === "pending";
              const isBusy = busyId === item.public_id;
              const assetDisplay = getAssetDisplaySymbol(item.asset_symbol);

              return (
                <li
                  key={item.public_id}
                  className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="tabular-figure text-base font-bold text-navy">
                        {item.amount_display} {assetDisplay}
                      </span>
                      <StatusBadge
                        tone={effectiveStatus}
                        className="px-2.5 py-0.5 text-[11px]"
                      />
                      {isPendingLive && item.is_active_counter && (
                        <StatusBadge
                          tone="citron"
                          label="Active counter"
                          className="px-2.5 py-0.5 text-[11px]"
                        />
                      )}
                    </div>

                    <p className="mt-1 truncate text-xs text-slate">
                      {item.memo ? `${item.memo} · ` : ""}
                      <span className="font-mono text-[11px]">
                        {item.public_id}
                      </span>
                    </p>

                    <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-slate-muted">
                      <span>
                        Created <LocalTime iso={item.created_at} format="time" />
                      </span>
                      {effectiveStatus === "pending" && (
                        <span>
                          Expires <LocalTime iso={item.expires_at} format="time" />
                        </span>
                      )}
                      {item.tx_hash && (
                        <a
                          href={`${CELOSCAN_TX_BASE_URL}${item.tx_hash}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono font-medium text-[#0e6343] underline decoration-[#0e6343]/40 underline-offset-2 hover:decoration-[#0e6343]"
                        >
                          <span>Tx {formatShortTxHash(item.tx_hash)}</span>
                          <TapIcon name="arrow" className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setQrInvoice(item)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line-strong bg-ivory px-2.5 text-xs font-semibold text-navy hover:border-navy"
                    >
                      <TapIcon name="qr" className="h-3.5 w-3.5" />
                      <span>QR</span>
                    </button>

                    <Link
                      href={`/pay/${item.public_id}`}
                      target="_blank"
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 text-xs font-semibold text-navy hover:border-navy"
                    >
                      <span>{effectiveStatus === "paid" ? "Receipt" : "Open"}</span>
                      <TapIcon name="arrow" className="h-3 w-3" />
                    </Link>

                    {isPendingLive && !item.is_active_counter && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleActivate(item.public_id)}
                        className="inline-flex h-8 items-center gap-1 rounded-lg bg-navy px-2.5 text-xs font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                      >
                        <TapIcon name="nfc" className="h-3 w-3 text-citron" />
                        <span>Pin to counter</span>
                      </button>
                    )}

                    {isPendingLive && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleCancel(item.public_id)}
                        className="inline-flex h-8 items-center rounded-lg border border-[#f5c2cd] bg-[#fff1f3] px-2.5 text-xs font-semibold text-[#9b1636] hover:bg-[#ffe4ea] disabled:opacity-55"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
