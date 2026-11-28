"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createWalletClient,
  custom,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { celo } from "viem/chains";
import { AssetPill } from "@/components/checkout/checkout-primitives";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon } from "@/components/ui/tap-icons";
import { CELO_MAINNET_CHAIN_ID } from "@/lib/celo/tokens";
import {
  ERC20_PAYMENT_ABI,
  buildCheckoutPaymentPayload,
} from "@/lib/celo/verify-payment";
import {
  CELOSCAN_TX_BASE_URL,
  formatShortAddress,
  formatShortTxHash,
  getEffectivePaymentStatus,
  normalizeTxHash,
  type PublicPaymentRequest,
} from "@/lib/payments/constants";

type EthereumProvider = Parameters<typeof custom>[0];

type CheckoutStage =
  | "idle"
  | "connecting"
  | "confirming_wallet"
  | "verifying_onchain";

function formatCountdown(expiresAt: string, nowMs: number): string {
  const remainingSec = Math.max(
    0,
    Math.floor((Date.parse(expiresAt) - nowMs) / 1000)
  );
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function PayCheckoutClient({
  initialInvoice,
}: {
  initialInvoice: PublicPaymentRequest;
}) {
  const [invoice, setInvoice] = useState<PublicPaymentRequest>(initialInvoice);
  const [connectedAddress, setConnectedAddress] = useState<Address | null>(null);
  const [stage, setStage] = useState<CheckoutStage>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");
  const [submittedTxHash, setSubmittedTxHash] = useState<Hex | null>(
    (initialInvoice.tx_hash as Hex | null) ?? null
  );
  const [manualTxHash, setManualTxHash] = useState("");
  const [showManualVerify, setShowManualVerify] = useState(false);
  const [copiedRecipient, setCopiedRecipient] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const effectiveStatus = getEffectivePaymentStatus(
    invoice.status,
    invoice.expires_at,
    nowMs
  );

  const builtPayload = useMemo(
    () => buildCheckoutPaymentPayload(invoice),
    [invoice]
  );

  // Live 1-second expiry countdown while pending
  useEffect(() => {
    if (invoice.status !== "pending") return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [invoice.status]);

  const verifyTxOnBackend = useCallback(
    async (txHash: Hex) => {
      setStage("verifying_onchain");
      setError("");
      setStatusMessage(
        "Transaction broadcast. Independently verifying receipt and block timestamp on Celo Mainnet..."
      );

      const maxAttempts = 20;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const response = await fetch("/api/payments/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              publicId: invoice.public_id,
              txHash,
            }),
          });

          const data = (await response.json()) as {
            verified?: boolean;
            pending?: boolean;
            invoice?: PublicPaymentRequest;
            message?: string;
            error?: string;
          };

          if (response.status === 202 && data.pending) {
            setStatusMessage(
              `Waiting for Celo Mainnet block confirmation (check ${attempt}/${maxAttempts})...`
            );
            await new Promise((resolve) => window.setTimeout(resolve, 2500));
            continue;
          }

          if (!response.ok || !data.verified) {
            throw new Error(
              data.error ?? "Backend verification could not confirm this transaction."
            );
          }

          if (data.invoice) {
            setInvoice(data.invoice);
          } else {
            setInvoice((prev) => ({
              ...prev,
              status: "paid",
              tx_hash: txHash,
              paid_at: new Date().toISOString(),
            }));
          }

          setStatusMessage(
            "Payment independently verified on Celo Mainnet and settled."
          );
          setStage("idle");
          return;
        } catch (err) {
          setStatusMessage("");
          setError(
            err instanceof Error
              ? err.message
              : "Could not verify transaction on Celo Mainnet."
          );
          setStage("idle");
          return;
        }
      }

      setStatusMessage("");
      setError(
        "Transaction is taking longer than expected to confirm on Celo Mainnet. Use 'Verify transaction hash' below once confirmed."
      );
      setShowManualVerify(true);
      setManualTxHash(txHash);
      setStage("idle");
    },
    [invoice.public_id]
  );

  async function copyRecipient() {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(invoice.recipient_wallet_address);
      setCopiedRecipient(true);
      window.setTimeout(() => setCopiedRecipient(false), 2000);
    } catch {
      setCopiedRecipient(false);
    }
  }

  async function connectWallet() {
    setStage("connecting");
    setError("");
    setStatusMessage("");

    try {
      const ethereum = (window as Window & { ethereum?: EthereumProvider })
        .ethereum;
      if (!ethereum) {
        throw new Error(
          "No compatible EVM browser wallet detected. Open this page in MetaMask, Valora/MiniPay, or an injected Celo wallet."
        );
      }

      const walletClient = createWalletClient({
        chain: celo,
        transport: custom(ethereum),
      });

      const addresses = await walletClient.requestAddresses();
      if (addresses.length === 0) {
        throw new Error("No wallet account was selected.");
      }

      const account = getAddress(addresses[0]);
      let chainId = await walletClient.getChainId();

      if (chainId !== CELO_MAINNET_CHAIN_ID) {
        await walletClient.switchChain({ id: CELO_MAINNET_CHAIN_ID });
        chainId = await walletClient.getChainId();
      }

      if (chainId !== CELO_MAINNET_CHAIN_ID) {
        throw new Error(
          "Please switch your wallet to Celo Mainnet (Chain ID 42220)."
        );
      }

      setConnectedAddress(account);
      setStatusMessage(
        `Connected ${formatShortAddress(account)} on Celo Mainnet. Review the payment details and confirm explicitly to pay.`
      );
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.toLowerCase().includes("user rejected") ||
          err.message.toLowerCase().includes("user denied"))
      ) {
        setError("Wallet connection was cancelled. No funds were moved.");
      } else {
        setError(
          err instanceof Error
            ? err.message
            : "Could not connect your wallet."
        );
      }
    } finally {
      setStage("idle");
    }
  }

  async function confirmAndPay() {
    if (!builtPayload.ok) {
      setError(builtPayload.error);
      return;
    }

    if (effectiveStatus !== "pending") {
      setError("This payment request is no longer open for new payments.");
      return;
    }

    setStage("confirming_wallet");
    setError("");
    setStatusMessage(
      "Review and approve the transaction directly in your wallet..."
    );

    try {
      const ethereum = (window as Window & { ethereum?: EthereumProvider })
        .ethereum;
      if (!ethereum) {
        throw new Error("Wallet provider disconnected. Please reconnect.");
      }

      const walletClient = createWalletClient({
        chain: celo,
        transport: custom(ethereum),
      });

      const account =
        connectedAddress ?? getAddress((await walletClient.requestAddresses())[0]);
      setConnectedAddress(account);

      const chainId = await walletClient.getChainId();
      if (chainId !== CELO_MAINNET_CHAIN_ID) {
        await walletClient.switchChain({ id: CELO_MAINNET_CHAIN_ID });
      }

      let txHash: Hex;
      const payload = builtPayload.payload;

      if (payload.kind === "erc20") {
        txHash = await walletClient.writeContract({
          account,
          chain: celo,
          address: payload.tokenAddress,
          abi: ERC20_PAYMENT_ABI,
          functionName: "transfer",
          args: [payload.recipient, payload.amountAtomic],
        });
      } else {
        txHash = await walletClient.sendTransaction({
          account,
          chain: celo,
          to: payload.recipient,
          value: payload.amountAtomic,
        });
      }

      const normalized = normalizeTxHash(txHash);
      if (!normalized) {
        throw new Error("Wallet returned an unexpected transaction hash.");
      }

      setSubmittedTxHash(normalized);
      await verifyTxOnBackend(normalized);
    } catch (err) {
      setStatusMessage("");
      if (
        err instanceof Error &&
        (err.message.toLowerCase().includes("user rejected") ||
          err.message.toLowerCase().includes("user denied"))
      ) {
        setError("Payment cancelled in your wallet. No funds were sent.");
      } else {
        setError(
          err instanceof Error
            ? err.message
            : "Payment could not be sent from your wallet."
        );
      }
      setStage("idle");
    }
  }

  async function handleManualVerify(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const normalized = normalizeTxHash(manualTxHash);
    if (!normalized) {
      setError("Enter a valid 66-character 0x Celo transaction hash.");
      return;
    }
    setSubmittedTxHash(normalized);
    await verifyTxOnBackend(normalized);
  }

  const assetDisplay = invoice.asset_symbol === "USDT" ? "USD₮" : "CELO";
  const initial = invoice.merchant_name.trim().charAt(0).toUpperCase() || "T";
  const busy = stage !== "idle";

  return (
    <div className="w-full max-w-[440px] overflow-hidden rounded-[26px] border border-line-strong bg-surface text-navy shadow-[0_24px_60px_-24px_rgba(11,22,44,0.22)]">
      {/* Top Bar */}
      <div className="flex items-center justify-between border-b border-line bg-ivory/75 px-6 py-3.5">
        <StatusBadge
          tone={effectiveStatus}
          pulse={effectiveStatus === "pending" && busy}
          label={
            effectiveStatus === "paid"
              ? "Verified onchain"
              : effectiveStatus === "pending"
                ? `Pending · ${formatCountdown(invoice.expires_at, nowMs)}`
                : effectiveStatus === "expired"
                  ? "Expired"
                  : "Cancelled"
          }
        />
        <StatusBadge tone="network" label="Celo · 42220" className="text-[11px]" />
      </div>

      <div className="p-6 sm:p-7">
        {/* Merchant Identity */}
        <div className="flex items-center gap-3.5">
          <div
            aria-hidden="true"
            className="font-display-tight flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-navy text-lg font-bold text-citron"
          >
            {initial}
          </div>
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-slate uppercase">
              Verified merchant
            </p>
            <h1 className="font-display-tight truncate text-xl font-bold text-navy">
              {invoice.merchant_name}
            </h1>
            {invoice.memo && (
              <p className="mt-0.5 truncate text-xs text-slate">
                {invoice.memo}
              </p>
            )}
          </div>
        </div>

        {/* Amount Box */}
        <div className="mt-6 rounded-2xl border border-line bg-ivory/75 p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate">
              Exact payment total
            </span>
            <AssetPill symbol={invoice.asset_symbol} />
          </div>

          <div className="mt-2.5 flex items-baseline gap-2.5">
            <span className="tabular-figure text-4xl font-bold text-navy">
              {invoice.amount_display}
            </span>
            <span className="font-display-tight text-base font-bold text-slate">
              {assetDisplay}
            </span>
          </div>

          <div className="mt-4 flex items-center justify-between gap-2 border-t border-line pt-3 text-xs">
            <span className="text-slate">Direct to merchant</span>
            <button
              type="button"
              onClick={copyRecipient}
              className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-navy hover:underline"
            >
              <span>{formatShortAddress(invoice.recipient_wallet_address)}</span>
              <TapIcon
                name={copiedRecipient ? "check" : "copy"}
                className="h-3 w-3 text-slate"
              />
            </button>
          </div>
        </div>

        {/* PAID RECEIPT VIEW */}
        {effectiveStatus === "paid" && (
          <div className="mt-6 rounded-2xl border border-[#b7e1cc] bg-[#e7f6ee]/70 p-5">
            <div className="flex items-center gap-2 text-sm font-bold text-[#0e6343]">
              <TapIcon name="check" className="h-4 w-4" />
              <span>Digital Receipt — Paid &amp; Verified</span>
            </div>

            <dl className="mt-4 space-y-2.5 text-xs">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-slate">Invoice ID</dt>
                <dd className="font-mono font-medium text-navy">
                  {invoice.public_id}
                </dd>
              </div>
              {invoice.paid_at && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-slate">Verified at</dt>
                  <dd className="font-medium text-navy">
                    {new Date(invoice.paid_at).toLocaleString()}
                  </dd>
                </div>
              )}
              {(invoice.tx_hash || submittedTxHash) && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-slate">Celo Mainnet tx</dt>
                  <dd>
                    <a
                      href={`${CELOSCAN_TX_BASE_URL}${invoice.tx_hash ?? submittedTxHash}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-mono font-semibold text-[#0e6343] underline underline-offset-2"
                    >
                      <span>
                        {formatShortTxHash(
                          (invoice.tx_hash ?? submittedTxHash)!
                        )}
                      </span>
                      <TapIcon name="arrow" className="h-3 w-3" />
                    </a>
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}

        {/* CANCELLED VIEW */}
        {effectiveStatus === "cancelled" && (
          <div className="mt-6 rounded-2xl border border-[#f5c2cd] bg-[#fff1f3] p-5 text-sm text-[#9b1636]">
            <p className="font-semibold">Payment request cancelled</p>
            <p className="mt-1 text-xs leading-5">
              This invoice was cancelled by {invoice.merchant_name}. Please ask
              the merchant for a new payment request before sending funds.
            </p>
          </div>
        )}

        {/* EXPIRED VIEW */}
        {effectiveStatus === "expired" && (
          <div className="mt-6 rounded-2xl border border-line-strong bg-ivory/75 p-5 text-sm text-navy">
            <p className="font-semibold">This payment request has expired</p>
            <p className="mt-1 text-xs leading-5 text-slate">
              Do not send a new payment to an expired invoice. If you already
              broadcast a transaction before expiry, you can still submit its
              Celo transaction hash below for onchain block-time verification.
            </p>
          </div>
        )}

        {/* PENDING EXPLICIT CONSENT & WALLET ACTION */}
        {effectiveStatus === "pending" && (
          <>
            <div className="mt-5 flex items-start gap-3 rounded-xl border border-line bg-surface p-3.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-navy text-citron">
                <TapIcon name="shield" className="h-4 w-4" />
              </span>
              <div>
                <p className="text-xs font-semibold text-navy">
                  Explicit wallet authorization required
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate">
                  Funds transfer directly wallet-to-wallet on Celo Mainnet and
                  mark paid only after independent backend RPC verification.
                </p>
              </div>
            </div>

            <div className="mt-5 space-y-3">
              {!connectedAddress ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={connectWallet}
                  className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-colors hover:bg-navy-elevated disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {stage === "connecting" ? (
                    <>
                      <span className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-ivory/30 border-t-citron" />
                      <span>Connecting wallet...</span>
                    </>
                  ) : (
                    <>
                      <TapIcon name="wallet" className="h-4 w-4 text-citron" />
                      <span>Connect wallet on Celo Mainnet</span>
                    </>
                  )}
                </button>
              ) : (
                <>
                  <div className="flex items-center justify-between rounded-xl border border-[#b7e1cc] bg-[#e7f6ee]/60 px-3.5 py-2.5 text-xs">
                    <span className="font-medium text-[#0e6343]">
                      Wallet connected
                    </span>
                    <span className="font-mono font-semibold text-navy">
                      {formatShortAddress(connectedAddress)}
                    </span>
                  </div>

                  <button
                    type="button"
                    disabled={busy || !builtPayload.ok}
                    onClick={confirmAndPay}
                    className="focus-citron inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-citron px-5 text-sm font-bold text-navy transition-colors hover:bg-citron-hover disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {busy ? (
                      <>
                        <span className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-navy/25 border-t-navy" />
                        <span>
                          {stage === "confirming_wallet"
                            ? "Approve in your wallet..."
                            : "Verifying on Celo Mainnet..."}
                        </span>
                      </>
                    ) : (
                      <>
                        <span>
                          Confirm &amp; pay {invoice.amount_display} {assetDisplay}
                        </span>
                        <TapIcon name="arrow-right" className="h-4 w-4" />
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </>
        )}

        {/* Live Status & Error Regions */}
        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#b7e1cc] bg-[#e7f6ee] px-4 py-3 text-xs leading-5 text-[#0e6343]"
          >
            <TapIcon name="check" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{statusMessage}</p>
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] px-4 py-3 text-xs leading-5 text-[#9b1636]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{error}</p>
          </div>
        )}

        {/* Manual txHash verification recovery (for pending or expired pre-expiry txs) */}
        {(effectiveStatus === "pending" || effectiveStatus === "expired") && (
          <div className="mt-5 border-t border-line pt-4">
            <button
              type="button"
              onClick={() => setShowManualVerify((v) => !v)}
              className="text-xs font-semibold text-slate underline-offset-2 hover:text-navy hover:underline"
            >
              {showManualVerify
                ? "Hide manual transaction verification"
                : "Already sent payment? Verify by Celo transaction hash"}
            </button>

            {showManualVerify && (
              <form onSubmit={handleManualVerify} className="mt-3 space-y-2.5">
                <input
                  type="text"
                  value={manualTxHash}
                  onChange={(e) => setManualTxHash(e.target.value)}
                  placeholder="0x... (66-character Celo Mainnet tx hash)"
                  className="h-10 w-full rounded-xl border border-line-strong bg-ivory/50 px-3 font-mono text-xs text-navy placeholder:font-sans"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex h-10 w-full items-center justify-center rounded-xl border border-line-strong bg-surface px-4 text-xs font-semibold text-navy hover:border-navy disabled:opacity-55"
                >
                  Verify transaction on Celo Mainnet
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
