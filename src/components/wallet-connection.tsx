"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  createWalletClient,
  custom,
  getAddress,
  type Address,
} from "viem";
import { celo } from "viem/chains";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon } from "@/components/ui/tap-icons";

const CELO_CHAIN_ID = 42220;

type EthereumProvider = Parameters<typeof custom>[0];

declare global {
  interface Window {
    ethereum?: EthereumProvider;
  }
}

type WalletConnectionProps = {
  hasBusinessProfile: boolean;
  initialWalletAddress: string | null;
  initialVerifiedAt: string | null;
};

type ChallengeResponse = {
  challengeId: string;
  message: string;
  expiresAt: string;
};

type VerificationResponse = {
  success?: boolean;
  walletAddress?: string;
  verifiedAt?: string;
  error?: string;
};

type VerificationStage =
  | "idle"
  | "connecting"
  | "challenging"
  | "signing"
  | "verifying";

export default function WalletConnection({
  hasBusinessProfile,
  initialWalletAddress,
  initialVerifiedAt,
}: WalletConnectionProps) {
  const router = useRouter();
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);
  const [stage, setStage] = useState<VerificationStage>("idle");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const activeWalletAddress = walletAddress ?? initialWalletAddress;
  const activeVerifiedAt = verifiedAt ?? initialVerifiedAt;
  const loading = stage !== "idle";

  async function copyAddress() {
    if (!activeWalletAddress || !navigator.clipboard) {
      return;
    }

    try {
      await navigator.clipboard.writeText(activeWalletAddress);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  async function connectWallet() {
    if (!hasBusinessProfile) {
      setMessage("");
      setError(
        "Please save your business name in Your merchant profile before verifying your receiving wallet."
      );
      return;
    }

    setStage("connecting");
    setError("");
    setMessage("");

    try {
      if (!window.ethereum) {
        throw new Error(
          "No compatible browser wallet was detected. Install or enable MetaMask and try again."
        );
      }

      const walletClient = createWalletClient({
        chain: celo,
        transport: custom(window.ethereum),
      });

      const addresses = await walletClient.requestAddresses();

      if (addresses.length === 0) {
        throw new Error("No wallet account was selected.");
      }

      const address = getAddress(addresses[0]);

      let chainId = await walletClient.getChainId();

      if (chainId !== CELO_CHAIN_ID) {
        await walletClient.switchChain({
          id: CELO_CHAIN_ID,
        });

        chainId = await walletClient.getChainId();
      }

      if (chainId !== CELO_CHAIN_ID) {
        throw new Error(
          "Please switch your wallet to Celo Mainnet and try again."
        );
      }

      setStage("challenging");
      setMessage("Preparing your cryptographic verification challenge...");

      const challengeResponse = await fetch("/api/wallet/challenge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          walletAddress: address,
          chainId,
        }),
      });

      const challenge = (await challengeResponse.json()) as
        | ChallengeResponse
        | VerificationResponse;

      if (
        !challengeResponse.ok ||
        !("challengeId" in challenge) ||
        !("message" in challenge)
      ) {
        throw new Error(
          "error" in challenge && challenge.error
            ? challenge.error
            : "Could not prepare wallet verification."
        );
      }

      setStage("signing");
      setMessage(
        "Review and sign the ownership message in your wallet. This proves control and never moves funds."
      );

      const signature = await walletClient.signMessage({
        account: address as Address,
        message: challenge.message,
      });

      setStage("verifying");
      setMessage("Verifying your wallet signature on Celo Mainnet...");

      const verificationResponse = await fetch("/api/wallet/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          challengeId: challenge.challengeId,
          signature,
        }),
      });

      const result =
        (await verificationResponse.json()) as VerificationResponse;

      if (!verificationResponse.ok || !result.success) {
        throw new Error(result.error ?? "Wallet verification failed.");
      }

      if (!result.walletAddress || !result.verifiedAt) {
        throw new Error(
          "Verification response was incomplete. Please refresh your dashboard."
        );
      }

      setWalletAddress(result.walletAddress);
      setVerifiedAt(result.verifiedAt);
      setMessage("Your receiving wallet has been verified on Celo Mainnet.");
      router.refresh();
    } catch (err) {
      setMessage("");

      if (
        err instanceof Error &&
        (err.message.toLowerCase().includes("user rejected") ||
          err.message.toLowerCase().includes("user denied"))
      ) {
        setError(
          "You cancelled the wallet request. No verification was completed."
        );
      } else {
        setError(
          err instanceof Error
            ? err.message
            : "Something went wrong. Please try again."
        );
      }
    } finally {
      setStage("idle");
    }
  }

  const stageLabel: Record<VerificationStage, string> = {
    idle: activeWalletAddress
      ? "Replace receiving wallet"
      : "Connect and verify wallet",
    connecting: "Connecting to wallet...",
    challenging: "Issuing challenge...",
    signing: "Awaiting signature in wallet...",
    verifying: "Verifying on Celo Mainnet...",
  };

  return (
    <section
      aria-labelledby="receiving-wallet-heading"
      className="overflow-hidden rounded-[22px] border border-line-strong bg-surface"
    >
      {/* Security Milestone Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line bg-ivory/65 px-6 py-5 sm:px-7">
        <div className="flex items-start gap-3.5">
          <div className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-navy text-citron">
            {loading && (
              <span
                aria-hidden="true"
                className="animate-tap-pulse absolute inset-0 rounded-xl border-2 border-citron"
              />
            )}
            <TapIcon name="shield" className="h-5 w-5" />
          </div>
          <div>
            <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-slate uppercase">
              Security milestone
            </p>
            <h2
              id="receiving-wallet-heading"
              className="font-display-tight mt-0.5 text-xl font-bold text-navy"
            >
              Receiving wallet verification
            </h2>
          </div>
        </div>

        <StatusBadge
          tone={
            loading
              ? "pending"
              : activeWalletAddress
                ? "verified"
                : "unconfigured"
          }
          pulse={loading}
          label={
            loading
              ? "Verification in progress"
              : activeWalletAddress
                ? "Verified · Celo Mainnet"
                : "Verification required"
          }
        />
      </div>

      <div className="p-6 sm:p-7">
        <p className="text-sm leading-6 text-slate">
          Connect a Celo Mainnet wallet you control and sign a one-time
          ownership challenge. All future customer payments route directly to
          your verified address.
        </p>

        {/* Verification Stages Strip */}
        <ol
          aria-label="Wallet verification steps"
          className="mt-5 grid grid-cols-3 gap-2.5 text-xs"
        >
          {[
            {
              key: "connect",
              step: "01",
              label: "Connect wallet",
              done: Boolean(activeWalletAddress) || stage === "challenging" || stage === "signing" || stage === "verifying",
              active: stage === "connecting",
            },
            {
              key: "network",
              step: "02",
              label: "Celo Mainnet",
              done: Boolean(activeWalletAddress) || stage === "signing" || stage === "verifying",
              active: stage === "challenging",
            },
            {
              key: "sign",
              step: "03",
              label: "Signature proof",
              done: Boolean(activeWalletAddress) && !loading,
              active: stage === "signing" || stage === "verifying",
            },
          ].map((item) => (
            <li
              key={item.key}
              className={`rounded-xl border px-3 py-2.5 transition-colors ${
                item.active
                  ? "border-navy bg-navy text-ivory"
                  : item.done
                    ? "border-[#b7e1cc] bg-[#e7f6ee]/75 text-[#0e6343]"
                    : "border-line bg-ivory/60 text-slate"
              }`}
            >
              <span className="block font-mono text-[10px] font-semibold opacity-75">
                {item.step}
              </span>
              <span className="mt-0.5 block font-semibold">{item.label}</span>
            </li>
          ))}
        </ol>

        {/* Connected / Verified Wallet Display */}
        {activeWalletAddress ? (
          <div className="mt-6 rounded-2xl border border-[#b7e1cc] bg-[#e7f6ee]/65 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold tracking-wide text-[#0e6343] uppercase">
                <TapIcon name="check" className="h-3.5 w-3.5" />
                Verified receiving address
              </span>

              <button
                type="button"
                onClick={copyAddress}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#b7e1cc] bg-surface px-2.5 py-1 text-[11px] font-semibold text-navy transition-colors hover:bg-ivory"
              >
                <TapIcon name={copied ? "check" : "copy"} className="h-3 w-3" />
                <span>{copied ? "Copied" : "Copy address"}</span>
              </button>
            </div>

            <p className="mt-3 break-all rounded-xl border border-[#b7e1cc]/80 bg-surface px-3.5 py-3 font-mono text-xs font-medium text-navy sm:text-[13px]">
              {activeWalletAddress}
            </p>

            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-mono font-medium text-[#0e6343]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#11845a]" aria-hidden="true" />
                Celo Mainnet · Chain ID 42220
              </span>

              {activeVerifiedAt && (
                <span className="text-slate">
                  Verified{" "}
                  <time dateTime={activeVerifiedAt}>
                    {new Date(activeVerifiedAt).toLocaleString()}
                  </time>
                </span>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-6 flex items-center gap-4 rounded-2xl border border-dashed border-line-strong bg-ivory/65 p-5">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-line bg-surface text-slate">
              <TapIcon name="wallet" className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold text-navy">
                No receiving wallet verified yet
              </p>
              <p className="mt-0.5 text-xs text-slate">
                Connect MetaMask or a Celo-compatible browser wallet to complete
                this security check.
              </p>
            </div>
          </div>
        )}

        {/* Prerequisite Notice when Business Name Missing */}
        {!hasBusinessProfile && (
          <div
            role="note"
            className="mt-5 flex items-start gap-3 rounded-xl border border-[#efd596] bg-[#fef7e6] p-4 text-sm leading-6 text-[#7c4a08]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              Save your business name in <strong>Your merchant profile</strong>{" "}
              first before connecting and verifying your receiving wallet.
            </p>
          </div>
        )}

        {/* Action Button */}
        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={connectWallet}
            disabled={loading || !hasBusinessProfile}
            className={`inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-xl px-5 text-sm font-semibold transition-all active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-55 ${
              activeWalletAddress
                ? "border border-line-strong bg-ivory text-navy hover:border-navy hover:bg-ivory-subtle"
                : "bg-navy text-ivory hover:bg-navy-elevated"
            }`}
          >
            {loading ? (
              <>
                <span
                  aria-hidden="true"
                  className={`animate-subtle-spin h-4 w-4 rounded-full border-2 ${
                    activeWalletAddress
                      ? "border-navy/25 border-t-navy"
                      : "border-ivory/30 border-t-citron"
                  }`}
                />
                <span>{stageLabel[stage]}</span>
              </>
            ) : (
              <>
                <TapIcon
                  name={activeWalletAddress ? "refresh" : "wallet"}
                  className={`h-4 w-4 ${activeWalletAddress ? "text-navy" : "text-citron"}`}
                />
                <span>{stageLabel.idle}</span>
              </>
            )}
          </button>
        </div>

        {/* Status & Error Live Regions */}
        {message && (
          <div
            role="status"
            aria-live="polite"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#b7e1cc] bg-[#e7f6ee] px-4 py-3 text-sm text-[#0e6343]"
          >
            <TapIcon name="check" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{message}</p>
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] px-4 py-3.5 text-sm text-[#9b1636]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{error}</p>
          </div>
        )}

        <p className="mt-5 flex items-start gap-2 text-xs leading-5 text-slate-muted">
          <TapIcon name="lock" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Ownership is verified cryptographically with a signed challenge on
            Celo Mainnet. TapYeti never requests private keys or recovery
            phrases, and signing this message never authorizes a payment.
          </span>
        </p>
      </div>
    </section>
  );
}
