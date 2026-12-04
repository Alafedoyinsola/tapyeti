"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  NATIVE_TOKEN,
  signerFromPasskey,
  type BalancesResult,
  type Client as AltanaClient,
  type PasskeySigner,
  type Wallet as AltanaWallet,
} from "@altananetwork/sdk";
import {
  createWalletClient,
  custom,
  formatUnits,
  getAddress,
  type Address,
  type Hex,
} from "viem";
import { celo } from "viem/chains";
import { AssetPill } from "@/components/checkout/checkout-primitives";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon } from "@/components/ui/tap-icons";
import { LocalTime, useHydrated } from "@/components/ui/local-time";
import {
  ALTANA_SESSION_DEFAULT_TTL_SEC,
  TAPYETI_ALTANA_SESSION_STORAGE_KEY,
  TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
  checkPaymentStorageIntegrity,
  classifyBackendVerifyResponse,
  createCeloReadPublicClient,
  createTapYetiAltanaClient,
  executeBrowserWalletPayment,
  executeTapYetiSessionPayment,
  finalizeBrowserWalletAfterBackendVerification,
  finalizeSessionAfterBackendVerification,
  findAnyUnresolvedBrowserWalletPayments,
  findAnyUnresolvedPendingInvoiceSessions,
  formatAltanaUiError,
  getEffectiveTapYetiSessionStatus,
  getSafeSharedSessionStorage,
  grantTapYetiPaymentSession,
  hasModulePendingInvoiceLock,
  isAssetSupportedForAltanaSession,
  prepareTapYetiSessionGrant,
  quoteTapYetiSessionFees,
  reconcileActiveOnchainSessions,
  reconcilePendingBrowserWalletPayment,
  reconcilePendingSessionExecution,
  reconcileRecoveredPendingMetadata,
  revokeRecoveredOnchainSession,
  revokeTapYetiPaymentSession,
  type RecoveredOnchainSession,
  type StoredBrowserWalletPendingPayment,
  type StoredTapYetiSessionMetadata,
  type TapYetiPaymentSession,
  type ValidatedRelayFeeQuote,
} from "@/lib/altana/session-guard";
import {
  describeAltanaWalletSetupError,
  forgetAltanaWallet,
  parseSavedAltanaWallets,
  parseUnactivatedWalletAddress,
  readSavedAltanaWalletsRaw,
  rememberAltanaWallet,
  subscribeSavedAltanaWallets,
} from "@/lib/altana/saved-wallets";
import { withAttribution } from "@celo/attribution-tags";
import {
  TAPYETI_EVENT_ATTRIBUTION_TAG,
} from "@/lib/celo/attribution";
import {
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_USDT_ADDRESS,
  getAssetDisplaySymbol,
} from "@/lib/celo/tokens";
import {
  ERC20_PAYMENT_ABI,
  buildCheckoutPaymentPayload,
} from "@/lib/celo/verify-payment";
import {
  buildWalletDeepLinks,
  isMiniPayProvider,
} from "@/lib/payments/wallet-deeplinks";
import {
  CELOSCAN_ADDRESS_BASE_URL,
  CELOSCAN_TX_BASE_URL,
  formatShortAddress,
  formatShortTxHash,
  getEffectivePaymentStatus,
  normalizeTxHash,
  type PublicPaymentRequest,
} from "@/lib/payments/constants";

type EthereumProvider = Parameters<typeof custom>[0];

type WalletMode = "altana_session" | "browser_wallet";

type CheckoutStage =
  | "idle"
  | "connecting"
  | "quoting_fee"
  | "granting_session"
  | "executing_session"
  | "checking_pending"
  | "revoking_session"
  | "confirming_wallet"
  | "verifying_onchain";

type ConnectedAltanaAccount = {
  readonly wallet: AltanaWallet;
  readonly signer: PasskeySigner;
};

type AltanaBackendVerifyContext = {
  readonly walletAddress: Address;
  readonly keyHash: Hex;
  readonly sessionRecord?: TapYetiPaymentSession | null;
};

type BrowserWalletBackendVerifyContext = {
  readonly walletAddress: Address;
  readonly attemptId: string;
};

type WalletEnv = {
  readonly hasInjectedWallet: boolean;
  readonly isMiniPay: boolean;
  readonly pageUrl: string;
};

// The injected wallet and page URL are fixed for a page load, so the store
// never notifies; the snapshot is cached so React sees a stable value.
let cachedWalletEnv: WalletEnv | null = null;

function subscribeToWalletEnv(): () => void {
  return () => {};
}

function getWalletEnvSnapshot(): WalletEnv {
  const pageUrl = window.location.href;
  if (!cachedWalletEnv || cachedWalletEnv.pageUrl !== pageUrl) {
    const provider = (window as Window & { ethereum?: unknown }).ethereum;
    cachedWalletEnv = {
      hasInjectedWallet: Boolean(provider),
      isMiniPay: isMiniPayProvider(provider),
      pageUrl,
    };
  }
  return cachedWalletEnv;
}

function getServerWalletEnvSnapshot(): WalletEnv | null {
  return null;
}

function formatCountdown(expiresAt: string, nowMs: number): string {
  const remainingSec = Math.max(
    0,
    Math.floor((Date.parse(expiresAt) - nowMs) / 1000)
  );
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatEpochCountdown(expiresAtSec: number, nowMs: number): string {
  const remainingSec = Math.max(0, expiresAtSec - Math.floor(nowMs / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function formatCompactBalance(raw: bigint, decimals: number): string {
  const formatted = formatUnits(raw, decimals);
  const [whole, frac = ""] = formatted.split(".");
  const clipped = frac.slice(0, 4).replace(/0+$/, "");
  return clipped ? `${whole}.${clipped}` : whole;
}

export function PayCheckoutClient({
  initialInvoice,
}: {
  initialInvoice: PublicPaymentRequest;
}) {
  const [invoice, setInvoice] = useState<PublicPaymentRequest>(initialInvoice);
  const [walletMode, setWalletMode] = useState<WalletMode>(() =>
    isAssetSupportedForAltanaSession(initialInvoice.asset_symbol)
      ? "altana_session"
      : "browser_wallet"
  );
  const [connectedAddress, setConnectedAddress] = useState<Address | null>(null);
  const [altanaAccount, setAltanaAccount] =
    useState<ConnectedAltanaAccount | null>(null);
  const [altanaBalances, setAltanaBalances] = useState<BalancesResult | null>(
    null
  );
  const [preferredFeeToken, setPreferredFeeToken] =
    useState<Address>(NATIVE_TOKEN);
  const [feeQuote, setFeeQuote] = useState<ValidatedRelayFeeQuote | null>(null);
  const [feeQuoteError, setFeeQuoteError] = useState("");
  const [altanaSession, setAltanaSession] =
    useState<TapYetiPaymentSession | null>(null);
  const [recoveredSessions, setRecoveredSessions] = useState<
    RecoveredOnchainSession[]
  >([]);
  const [pendingInvoiceMetadata, setPendingInvoiceMetadata] = useState<
    StoredTapYetiSessionMetadata[]
  >([]);
  const [pendingBrowserWalletPayments, setPendingBrowserWalletPayments] =
    useState<StoredBrowserWalletPendingPayment[]>([]);
  const [storageIntegrityError, setStorageIntegrityError] = useState("");
  const [lastRevertedTxHash, setLastRevertedTxHash] = useState<Hex | null>(null);
  const [canAuthorizeAfterRevert, setCanAuthorizeAfterRevert] = useState(false);
  const [stage, setStage] = useState<CheckoutStage>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");
  const [submittedTxHash, setSubmittedTxHash] = useState<Hex | null>(
    (initialInvoice.tx_hash as Hex | null) ?? null
  );
  const [manualTxHash, setManualTxHash] = useState("");
  const [showManualVerify, setShowManualVerify] = useState(false);
  const [copiedRecipient, setCopiedRecipient] = useState(false);
  const [copiedAltanaAddress, setCopiedAltanaAddress] = useState<string | null>(
    null
  );
  // null = unknown; false = passkey not yet registered on chain (first payment pending).
  const [altanaWalletActivated, setAltanaWalletActivated] = useState<
    boolean | null
  >(null);
  // Altana wallets this device has used before (public addresses only).
  const savedAltanaWalletsRaw = useSyncExternalStore(
    subscribeSavedAltanaWallets,
    () => readSavedAltanaWalletsRaw(),
    () => null
  );
  const savedAltanaWallets = useMemo(
    () => parseSavedAltanaWallets(savedAltanaWalletsRaw),
    [savedAltanaWalletsRaw]
  );
  const [copiedPaymentLink, setCopiedPaymentLink] = useState(false);
  // null during server render and hydration; the browser's values after that.
  const walletEnv = useSyncExternalStore(
    subscribeToWalletEnv,
    getWalletEnvSnapshot,
    getServerWalletEnvSnapshot
  );
  const miniPayAutoConnectStartedRef = useRef(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // The countdown depends on the browser clock; render it only after hydration.
  const hydrated = useHydrated();
  const altanaClientRef = useRef<AltanaClient | null>(null);
  const celoPublicClientRef = useRef<ReturnType<
    typeof createCeloReadPublicClient
  > | null>(null);
  const actionInFlightRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const walletDeepLinks = useMemo(
    () => (walletEnv ? buildWalletDeepLinks(walletEnv.pageUrl) : []),
    [walletEnv]
  );

  const getAltanaClient = useCallback((): AltanaClient => {
    if (!altanaClientRef.current) {
      altanaClientRef.current = createTapYetiAltanaClient();
    }
    return altanaClientRef.current;
  }, []);

  const getCeloPublicClient = useCallback(() => {
    if (!celoPublicClientRef.current) {
      celoPublicClientRef.current = createCeloReadPublicClient();
    }
    return celoPublicClientRef.current;
  }, []);

  // Always query unresolved pending submissions across ALL wallets and payment
  // methods (Altana + Browser Wallet) in this browser profile for this invoice.
  const syncPendingInvoiceMetadata = useCallback(() => {
    const storage = getSafeSharedSessionStorage();
    if (storage) {
      const integrity = checkPaymentStorageIntegrity(storage);
      if (!integrity.ok) {
        if (isMountedRef.current) {
          setStorageIntegrityError(integrity.error);
        }
        return {
          altana: [] as StoredTapYetiSessionMetadata[],
          browserWallet: [] as StoredBrowserWalletPendingPayment[],
          storageCorrupt: true,
          storageError: integrity.error,
        };
      }
    }
    if (isMountedRef.current) {
      setStorageIntegrityError("");
    }
    const unresolvedAltana = findAnyUnresolvedPendingInvoiceSessions(
      storage,
      invoice.public_id
    );
    const unresolvedBrowserWallet = findAnyUnresolvedBrowserWalletPayments(
      storage,
      invoice.public_id
    );
    if (isMountedRef.current) {
      setPendingInvoiceMetadata(unresolvedAltana);
      setPendingBrowserWalletPayments(unresolvedBrowserWallet);
    }
    return {
      altana: unresolvedAltana,
      browserWallet: unresolvedBrowserWallet,
      storageCorrupt: false,
      storageError: "",
    };
  }, [invoice.public_id]);

  // Restore secret-free pending metadata on mount and react to same-browser localStorage updates
  useEffect(() => {
    syncPendingInvoiceMetadata();
    const handleStorageEvent = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === TAPYETI_ALTANA_SESSION_STORAGE_KEY ||
        event.key === TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY
      ) {
        syncPendingInvoiceMetadata();
      }
    };
    window.addEventListener("storage", handleStorageEvent);
    return () => window.removeEventListener("storage", handleStorageEvent);
  }, [syncPendingInvoiceMetadata]);

  const isAltanaSupportedForInvoice = isAssetSupportedForAltanaSession(
    invoice.asset_symbol
  );

  const effectiveStatus = getEffectivePaymentStatus(
    invoice.status,
    invoice.expires_at,
    nowMs
  );

  const builtPayload = useMemo(
    () => buildCheckoutPaymentPayload(invoice),
    [invoice]
  );

  const preparedSessionGrant = useMemo(
    () =>
      prepareTapYetiSessionGrant({
        invoice,
        feeQuote,
        requestedDurationSec: ALTANA_SESSION_DEFAULT_TTL_SEC,
        walletAddress: altanaAccount?.wallet.address,
        blockingPendingSessions: pendingInvoiceMetadata,
        blockingBrowserWalletPayments: pendingBrowserWalletPayments,
        nowMs,
      }),
    [
      invoice,
      feeQuote,
      altanaAccount?.wallet.address,
      pendingInvoiceMetadata,
      pendingBrowserWalletPayments,
      nowMs,
    ]
  );

  const effectiveSessionStatus = useMemo(
    () =>
      altanaSession
        ? getEffectiveTapYetiSessionStatus(altanaSession, nowMs)
        : null,
    [altanaSession, nowMs]
  );

  const hasUnresolvedAltanaExecution =
    pendingInvoiceMetadata.length > 0 ||
    effectiveSessionStatus === "pending_confirmation" ||
    effectiveSessionStatus === "ambiguous" ||
    effectiveSessionStatus === "executing";

  const hasUnresolvedBrowserWalletExecution =
    pendingBrowserWalletPayments.length > 0;

  const hasUnresolvedInvoiceExecution =
    Boolean(storageIntegrityError) ||
    hasUnresolvedAltanaExecution ||
    hasUnresolvedBrowserWalletExecution ||
    hasModulePendingInvoiceLock(invoice.public_id);

  // Live 1-second expiry countdown while invoice or Altana session is pending/active
  useEffect(() => {
    if (
      invoice.status !== "pending" &&
      effectiveSessionStatus !== "active" &&
      effectiveSessionStatus !== "pending_confirmation" &&
      effectiveSessionStatus !== "ambiguous"
    ) {
      return;
    }
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [invoice.status, effectiveSessionStatus]);

  const verifyTxOnBackend = useCallback(
    async (
      txHash: Hex,
      altanaCtx?: AltanaBackendVerifyContext,
      browserWalletCtx?: BrowserWalletBackendVerifyContext
    ): Promise<"settled" | "reverted_no_transfer" | "error"> => {
      if (!isMountedRef.current) return "error";
      setStage("verifying_onchain");
      setError("");
      setStatusMessage(
        "Transaction broadcast. Independently verifying receipt and merchant transfer on Celo Mainnet..."
      );

      const maxAttempts = 20;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!isMountedRef.current) return "error";
        try {
          const response = await fetch("/api/payments/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              publicId: invoice.public_id,
              txHash,
            }),
          });

          const data = (await response.json().catch(() => null)) as {
            verified?: boolean;
            pending?: boolean;
            invoice?: PublicPaymentRequest;
            code?: string;
            message?: string;
            error?: string;
          } | null;

          if (!isMountedRef.current) return "error";

          const classification = classifyBackendVerifyResponse({
            httpStatus: response.status,
            body: data,
            assetSymbol: invoice.asset_symbol,
            verifiedAltanaBundleTx: Boolean(altanaCtx),
          });

          if (classification === "pending") {
            setStatusMessage(
              `Waiting for Celo Mainnet block confirmation (check ${attempt}/${maxAttempts})...`
            );
            await new Promise((resolve) => window.setTimeout(resolve, 2500));
            continue;
          }

          if (classification === "reverted_no_transfer") {
            if (altanaCtx) {
              const finalized = finalizeSessionAfterBackendVerification({
                walletAddress: altanaCtx.walletAddress,
                invoicePublicId: invoice.public_id,
                keyHash: altanaCtx.keyHash,
                txHash,
                outcome: "reverted_no_transfer",
                sessionRecord: altanaCtx.sessionRecord ?? null,
                storage: getSafeSharedSessionStorage(),
              });
              if (finalized) {
                setAltanaSession(finalized);
              }
              setLastRevertedTxHash(txHash);
              setCanAuthorizeAfterRevert(true);
            }
            if (browserWalletCtx) {
              finalizeBrowserWalletAfterBackendVerification({
                walletAddress: browserWalletCtx.walletAddress,
                invoicePublicId: invoice.public_id,
                attemptId: browserWalletCtx.attemptId,
                outcome: "reverted_no_transfer",
                storage: getSafeSharedSessionStorage(),
              });
              setLastRevertedTxHash(txHash);
            }
            syncPendingInvoiceMetadata();
            setStatusMessage("");
            setError(
              data?.error
                ? `On-chain verification confirmed no payment settled to the merchant (${data.error}). Inspect on Celoscan before retrying.`
                : "On-chain verification confirmed this transaction reverted or did not transfer funds to the merchant. Inspect on Celoscan before retrying."
            );
            setStage("idle");
            return "reverted_no_transfer";
          }

          if (classification !== "settled") {
            // Generic HTTP 400, USD₮ AMOUNT_MISMATCH, 409, 429, 5xx, RPC outages,
            // or malformed responses MUST keep pending locks & ambiguous status!
            throw new Error(
              data?.error ??
                "Backend verification could not confirm this transaction."
            );
          }

          if (altanaCtx) {
            const finalized = finalizeSessionAfterBackendVerification({
              walletAddress: altanaCtx.walletAddress,
              invoicePublicId: invoice.public_id,
              keyHash: altanaCtx.keyHash,
              txHash,
              outcome: "settled",
              sessionRecord: altanaCtx.sessionRecord ?? null,
              storage: getSafeSharedSessionStorage(),
            });
            if (finalized) {
              setAltanaSession(finalized);
            }
            setLastRevertedTxHash(null);
          }
          if (browserWalletCtx) {
            finalizeBrowserWalletAfterBackendVerification({
              walletAddress: browserWalletCtx.walletAddress,
              invoicePublicId: invoice.public_id,
              attemptId: browserWalletCtx.attemptId,
              outcome: "settled",
              storage: getSafeSharedSessionStorage(),
            });
            setLastRevertedTxHash(null);
          }
          syncPendingInvoiceMetadata();

          if (data?.invoice) {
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
          return "settled";
        } catch (err) {
          if (!isMountedRef.current) return "error";
          setStatusMessage("");
          setError(
            err instanceof Error
              ? err.message
              : "Could not verify transaction on Celo Mainnet."
          );
          setStage("idle");
          return "error";
        }
      }

      if (!isMountedRef.current) return "error";
      setStatusMessage("");
      setError(
        "Transaction is taking longer than expected to confirm on Celo Mainnet. Use 'Verify transaction hash' below once confirmed."
      );
      setShowManualVerify(true);
      setManualTxHash(txHash);
      setStage("idle");
      return "error";
    },
    [invoice.asset_symbol, invoice.public_id, syncPendingInvoiceMetadata]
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

  async function copyAltanaAddress(address: string) {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopiedAltanaAddress(address);
      window.setTimeout(() => setCopiedAltanaAddress(null), 2000);
    } catch {
      setCopiedAltanaAddress(null);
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

  // MiniPay is a plain injected wallet with no passkey/Altana support, and it
  // expects apps to connect automatically on page load. Connecting only reads
  // the account and chain; the payment still needs an explicit tap.
  function startMiniPayCheckout() {
    setWalletMode("browser_wallet");
    void connectWallet();
  }

  useEffect(() => {
    if (!walletEnv?.isMiniPay || miniPayAutoConnectStartedRef.current) return;
    miniPayAutoConnectStartedRef.current = true;
    startMiniPayCheckout();
    // Runs once per page load (guarded by the ref); startMiniPayCheckout is
    // recreated every render and must not retrigger it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletEnv]);

  async function copyPaymentLink() {
    if (!walletEnv) return;
    try {
      await navigator.clipboard.writeText(walletEnv.pageUrl);
      setCopiedPaymentLink(true);
      window.setTimeout(() => setCopiedPaymentLink(false), 2000);
    } catch {
      setCopiedPaymentLink(false);
    }
  }

  async function confirmAndPay() {
    if (actionInFlightRef.current) return;
    if (!builtPayload.ok) {
      setError(builtPayload.error);
      return;
    }

    if (effectiveStatus !== "pending") {
      setError("This payment request is no longer open for new payments.");
      return;
    }

    const latestPending = syncPendingInvoiceMetadata();
    if (latestPending.storageCorrupt || storageIntegrityError) {
      setError(
        `${latestPending.storageError || storageIntegrityError} Persisted browser records were preserved without modification. Inspect or reconcile storage before paying.`
      );
      return;
    }
    if (
      hasUnresolvedInvoiceExecution ||
      latestPending.altana.length > 0 ||
      latestPending.browserWallet.length > 0 ||
      hasModulePendingInvoiceLock(invoice.public_id)
    ) {
      setError(
        "An unresolved payment submission already exists for this invoice in this browser. Reconcile its status before attempting another payment."
      );
      return;
    }

    actionInFlightRef.current = true;
    setStage("confirming_wallet");
    setError("");
    setStatusMessage(
      "Checking live invoice status, acquiring invoice lock, and preparing wallet confirmation..."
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
      }).extend(withAttribution(TAPYETI_EVENT_ATTRIBUTION_TAG));

      const account =
        connectedAddress ??
        getAddress((await walletClient.requestAddresses())[0]);
      setConnectedAddress(account);

      const chainId = await walletClient.getChainId();
      if (chainId !== CELO_MAINNET_CHAIN_ID) {
        await walletClient.switchChain({ id: CELO_MAINNET_CHAIN_ID });
      }

      const storage = getSafeSharedSessionStorage();
      setStatusMessage(
        "Review and approve the transaction directly in your wallet..."
      );

      const execRes = await executeBrowserWalletPayment({
        invoice,
        walletAddress: account,
        storage,
        verifyBackendBeforeExecute: true,
        submitTransaction: async (payload) => {
          if (payload.kind === "erc20") {
            return walletClient.writeContract({
              account,
              chain: celo,
              address: payload.tokenAddress,
              abi: ERC20_PAYMENT_ABI,
              functionName: "transfer",
              args: [payload.recipient, payload.amountAtomic],
            });
          }
          return walletClient.sendTransaction({
            account,
            chain: celo,
            to: payload.recipient,
            value: payload.amountAtomic,
          });
        },
      });

      if (!isMountedRef.current) return;
      syncPendingInvoiceMetadata();

      if (!execRes.ok) {
        setStatusMessage("");
        setError(execRes.error);
        setStage("idle");
        return;
      }

      if (execRes.outcome === "ambiguous") {
        setStatusMessage("");
        setError(execRes.error);
        setShowManualVerify(true);
        setStage("idle");
        return;
      }

      setSubmittedTxHash(execRes.txHash);
      await verifyTxOnBackend(execRes.txHash, undefined, {
        walletAddress: execRes.record.walletAddress,
        attemptId: execRes.record.attemptId,
      });
    } catch (err) {
      if (isMountedRef.current) {
        setStatusMessage("");
        setError(
          err instanceof Error
            ? err.message
            : "Payment could not be sent from your wallet."
        );
        setStage("idle");
      }
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function reconcileBrowserWalletPending(
    item: StoredBrowserWalletPendingPayment
  ) {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setStage("checking_pending");
    setError("");
    setStatusMessage(
      "Reconciling Browser Wallet payment against Celo Mainnet and TapYeti backend..."
    );

    try {
      const res = await reconcilePendingBrowserWalletPayment({
        record: item,
        storage: getSafeSharedSessionStorage(),
      });

      if (!isMountedRef.current) return;
      syncPendingInvoiceMetadata();

      if (res.status === "settled" || res.status === "already_settled") {
        setInvoice(res.invoice);
        setLastRevertedTxHash(null);
        if (res.txHash) {
          setSubmittedTxHash(res.txHash);
        }
        setStatusMessage(
          "Payment independently verified on Celo Mainnet and settled."
        );
        setStage("idle");
        return;
      }

      if (res.status === "pending") {
        setSubmittedTxHash(res.txHash);
        setStatusMessage(
          `Transaction ${formatShortTxHash(res.txHash)} is still awaiting Celo Mainnet confirmation. Retry remains locked.`
        );
        setStage("idle");
        return;
      }

      if (res.status === "reverted_no_transfer") {
        setLastRevertedTxHash(res.txHash);
        setStatusMessage("");
        setError(res.error);
        setStage("idle");
        return;
      }

      setStatusMessage("");
      setError(res.error);
      if (!res.txHash) {
        setShowManualVerify(true);
      }
      setStage("idle");
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function refreshAltanaBalancesAndRecovery(wallet: AltanaWallet) {
    try {
      const client = getAltanaClient();
      const publicClient = getCeloPublicClient();
      const storage = getSafeSharedSessionStorage();
      const [balRes, activeOnchain] = await Promise.all([
        client
          .balances({
            wallet,
            chainId: CELO_MAINNET_CHAIN_ID,
            tokens: [CELO_MAINNET_USDT_ADDRESS],
          })
          .catch(() => null),
        reconcileActiveOnchainSessions({
          walletAddress: wallet.address,
          publicClient,
          storage,
        }).catch(() => []),
      ]);
      if (!isMountedRef.current) return balRes;
      setAltanaBalances(balRes);
      setRecoveredSessions(activeOnchain);
      syncPendingInvoiceMetadata();
      return balRes;
    } catch {
      if (!isMountedRef.current) return null;
      setAltanaBalances(null);
      setRecoveredSessions([]);
      syncPendingInvoiceMetadata();
      return null;
    }
  }

  async function fetchRelayFeeQuote(
    account: ConnectedAltanaAccount,
    feeTokenToUse: Address,
    nativeBalanceOverride?: bigint
  ) {
    setStage("quoting_fee");
    setFeeQuoteError("");

    try {
      const client = getAltanaClient();
      const publicClient = getCeloPublicClient();
      const quoteRes = await quoteTapYetiSessionFees({
        client,
        wallet: account.wallet,
        signer: account.signer,
        invoice,
        preferredFeeToken: feeTokenToUse,
        nativeBalanceAtomic: nativeBalanceOverride ?? altanaBalances?.native,
        publicClient,
      });

      if (!isMountedRef.current) return;

      if (!quoteRes.ok) {
        setFeeQuote(null);
        setFeeQuoteError(quoteRes.error);
        return;
      }

      setFeeQuote(quoteRes.value);
    } finally {
      if (isMountedRef.current) {
        setStage("idle");
      }
    }
  }

  /**
   * recoverFromPasskey rebuilds the signer from chain state, which only exists
   * after the wallet's first transaction. For a wallet created on this device
   * that has not paid yet, rebuild the signer from the saved PUBLIC passkey
   * credential instead (signing still needs the device passkey).
   */
  async function recoverAltanaWalletWithSavedFallback(
    client: AltanaClient
  ): Promise<{ address: string; signer: PasskeySigner }> {
    try {
      return await client.recoverFromPasskey({
        chainId: CELO_MAINNET_CHAIN_ID,
      });
    } catch (err) {
      const messages = [
        err instanceof Error ? err.message : String(err),
        err instanceof Error && err.cause instanceof Error ? err.cause.message : "",
      ];
      const address = messages
        .map(parseUnactivatedWalletAddress)
        .find((a): a is Address => a !== null);
      if (!address) throw err;
      const saved = savedAltanaWallets.find((w) => w.address === address);
      if (saved?.credential) {
        return { address, signer: signerFromPasskey(saved.credential) };
      }
      throw new Error(
        `This passkey belongs to Altana wallet ${address}, which was created but never activated (a wallet activates with its first payment). This device has no saved setup for it, so it cannot be reopened. Do not send funds to it: remove it, delete that passkey from your phone, and create a new wallet.`
      );
    }
  }

  async function connectAltanaPasskeyWallet(mode: "create" | "recover") {
    if (actionInFlightRef.current) return;
    if (
      mode === "create" &&
      savedAltanaWallets.length > 0 &&
      !window.confirm(
        `This device already has a TapYeti Altana wallet (${formatShortAddress(savedAltanaWallets[0].address)}). A new wallet is a separate, empty address, and funds in the old one stay there. Create a new wallet anyway?`
      )
    ) {
      return;
    }
    actionInFlightRef.current = true;
    setStage("connecting");
    setError("");
    setFeeQuote(null);
    setFeeQuoteError("");
    setCanAuthorizeAfterRevert(false);
    setStatusMessage(
      mode === "create"
        ? "Confirm your device passkey to create a non-custodial Altana wallet on Celo Mainnet..."
        : "Select your existing TapYeti Altana passkey..."
    );

    try {
      const client = getAltanaClient();
      const created =
        mode === "create"
          ? await client.createPasskeyWallet({
              name: "TapYeti Celo Wallet",
            })
          : await recoverAltanaWalletWithSavedFallback(client);

      const wallet: AltanaWallet = { address: getAddress(created.address) };
      const connected: ConnectedAltanaAccount = {
        wallet,
        signer: created.signer,
      };
      setAltanaAccount(connected);
      setAltanaSession(null);
      setAltanaWalletActivated(null);
      rememberAltanaWallet(wallet.address, created.signer.credential);
      void getCeloPublicClient()
        .getCode({ address: wallet.address })
        .then((code) => {
          if (isMountedRef.current) {
            setAltanaWalletActivated(Boolean(code && code !== "0x"));
          }
        })
        .catch(() => undefined);

      const bal = await refreshAltanaBalancesAndRecovery(wallet);

      // Prefer separate native CELO fee cap when wallet holds CELO; allow bounded USD₮ fee cap if 0 CELO on USD₮ invoice
      const initialFeeToken: Address =
        invoice.asset_symbol === "USDT" &&
        bal &&
        bal.native === BigInt(0) &&
        bal.tokens?.[0]?.ok &&
        bal.tokens[0].raw > BigInt(0)
          ? CELO_MAINNET_USDT_ADDRESS
          : NATIVE_TOKEN;
      setPreferredFeeToken(initialFeeToken);

      setStatusMessage(
        `Connected Altana Passkey Wallet ${formatShortAddress(wallet.address)} on Celo Mainnet. Fetching live Celo grant & execution fee quotes...`
      );
      await fetchRelayFeeQuote(connected, initialFeeToken, bal?.native);
      if (isMountedRef.current) {
        setStatusMessage(
          `Connected Altana Passkey Wallet ${formatShortAddress(wallet.address)}. Review the payment total, grant & max execution relay fees, and session bounds before authorizing.`
        );
      }
    } catch (err) {
      if (isMountedRef.current) {
        setStatusMessage("");
        setError(
          (mode === "create" && describeAltanaWalletSetupError(err)) ||
            formatAltanaUiError(err)
        );
      }
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) {
        setStage("idle");
      }
    }
  }

  function disconnectAltanaWallet() {
    if (actionInFlightRef.current) return;
    setAltanaAccount(null);
    setAltanaWalletActivated(null);
    setAltanaBalances(null);
    setFeeQuote(null);
    setFeeQuoteError("");
    setAltanaSession(null);
    setRecoveredSessions([]);
    setCanAuthorizeAfterRevert(false);
    setError("");
    syncPendingInvoiceMetadata();
    setStatusMessage(
      "Disconnected Altana wallet locally. Secret-free session key identifiers remain available so you can reconcile pending submissions or revoke active on-chain sessions."
    );
  }

  async function handleFeeTokenChange(nextFeeToken: Address) {
    if (!altanaAccount || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setPreferredFeeToken(nextFeeToken);
    setFeeQuote(null);
    setError("");
    try {
      await fetchRelayFeeQuote(altanaAccount, nextFeeToken);
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function authorizeAltanaSession() {
    if (!altanaAccount || actionInFlightRef.current) return;
    const latestPending = syncPendingInvoiceMetadata();
    if (latestPending.storageCorrupt || storageIntegrityError) {
      setError(
        `${latestPending.storageError || storageIntegrityError} Persisted browser records were preserved without modification. Inspect or reconcile storage before authorizing a session.`
      );
      return;
    }
    if (!preparedSessionGrant.ok) {
      setError(preparedSessionGrant.error);
      return;
    }

    actionInFlightRef.current = true;
    setStage("granting_session");
    setError("");
    setCanAuthorizeAfterRevert(false);
    setStatusMessage(
      "Checking live invoice status and waiting for passkey approval for your bounded 5-minute max session..."
    );

    try {
      const client = getAltanaClient();
      const res = await grantTapYetiPaymentSession({
        client,
        wallet: altanaAccount.wallet,
        signer: altanaAccount.signer,
        invoice,
        feeQuote,
        requestedDurationSec: ALTANA_SESSION_DEFAULT_TTL_SEC,
        register: false,
        storage: getSafeSharedSessionStorage(),
        verifyBackendBeforeGrant: true,
        onStatus: (status) => {
          if (status === "account-authorization" && isMountedRef.current) {
            setStatusMessage(
              "Authorizing scoped session key on Celo Mainnet..."
            );
          }
        },
      });

      if (!isMountedRef.current) return;

      if (!res.ok) {
        setStatusMessage("");
        setError(res.error);
        return;
      }

      setAltanaSession(res.value);
      setLastRevertedTxHash(null);
      setStatusMessage(
        `Scoped session authorized for ${invoice.amount_display} ${assetDisplay} (max execution relay fee ≤ ${res.value.maxFeeAllowanceDisplay} ${res.value.feeTokenSymbol}). Confirm explicitly below to execute or revoke at any time.`
      );
      void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) {
        setStage("idle");
      }
    }
  }

  async function applyReconciliationOutcome(
    result: Awaited<ReturnType<typeof reconcilePendingSessionExecution>>
  ) {
    if (!isMountedRef.current) return "done" as const;

    if (result.status === "confirmed") {
      setAltanaSession(result.updatedSession);
      setSubmittedTxHash(result.txHash);
      await verifyTxOnBackend(result.txHash, {
        walletAddress: result.updatedSession.walletAddress,
        keyHash: result.updatedSession.keyHash,
        sessionRecord: result.updatedSession,
      });
      if (altanaAccount) {
        void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
      }
      return "done" as const;
    }

    if (result.status === "needs_backend_verification") {
      setAltanaSession(result.updatedSession);
      setSubmittedTxHash(result.txHash);
      setStatusMessage(result.error);
      await verifyTxOnBackend(result.txHash, {
        walletAddress: result.updatedSession.walletAddress,
        keyHash: result.updatedSession.keyHash,
        sessionRecord: result.updatedSession,
      });
      if (altanaAccount) {
        void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
      }
      return "done" as const;
    }

    if (result.status === "already_settled") {
      setAltanaSession(result.updatedSession);
      setInvoice(result.invoice);
      setLastRevertedTxHash(null);
      if (result.txHash) {
        setSubmittedTxHash(result.txHash);
      }
      if (altanaAccount) {
        void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
      }
      setStatusMessage(
        "Payment is already verified and settled on Celo Mainnet."
      );
      setStage("idle");
      return "done" as const;
    }

    if (result.status === "pending") {
      setAltanaSession(result.updatedSession);
      return "pending" as const;
    }

    if (result.status === "failed_reverted") {
      setAltanaSession(result.updatedSession);
      if (result.txHash) {
        setLastRevertedTxHash(result.txHash);
      }
      setCanAuthorizeAfterRevert(result.canAuthorizeFreshSession);
      syncPendingInvoiceMetadata();
      setStatusMessage("");
      setError(result.error);
      setStage("idle");
      return "done" as const;
    }

    if (result.status === "failed_dropped") {
      setAltanaSession(result.updatedSession);
      setCanAuthorizeAfterRevert(result.canAuthorizeFreshSession);
      syncPendingInvoiceMetadata();
      setStatusMessage("");
      setError(result.error);
      setStage("idle");
      return "done" as const;
    }

    if (result.status === "ambiguous") {
      setAltanaSession(result.updatedSession);
      setCanAuthorizeAfterRevert(false);
      syncPendingInvoiceMetadata();
      setStatusMessage("");
      setError(result.error);
      setStage("idle");
      return "done" as const;
    }

    setStatusMessage("");
    setError(result.error);
    setStage("idle");
    return "error" as const;
  }

  async function payWithAltanaSession() {
    if (!altanaSession || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setStage("executing_session");
    setError("");
    setCanAuthorizeAfterRevert(false);
    setStatusMessage(
      "Verifying live Celo relay fee against your granted session and saving pre-submission safety marker..."
    );

    try {
      const client = getAltanaClient();
      const storage = getSafeSharedSessionStorage();
      const res = await executeTapYetiSessionPayment({
        client,
        sessionRecord: altanaSession,
        invoice,
        storage,
        requireStoragePersistence: true,
        verifyBackendBeforeExecute: true,
      });

      if (!isMountedRef.current) return;

      if (!res.ok) {
        setStatusMessage("");
        setError(res.error);
        setStage("idle");
        syncPendingInvoiceMetadata();
        return;
      }

      setAltanaSession(res.updatedSession);
      syncPendingInvoiceMetadata();

      if (res.outcome === "needs_backend_verification") {
        setSubmittedTxHash(res.txHash);
        setStatusMessage(res.error);
        await verifyTxOnBackend(res.txHash, {
          walletAddress: altanaSession.walletAddress,
          keyHash: altanaSession.keyHash,
          sessionRecord: res.updatedSession,
        });
        if (altanaAccount) {
          void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
        }
        return;
      }

      if (res.outcome === "reverted") {
        setLastRevertedTxHash(res.txHash);
        setStatusMessage("");
        setError(res.error);
        setStage("idle");
        return;
      }

      if (res.outcome === "ambiguous") {
        setStatusMessage("");
        setError(res.error);
        setStage("idle");
        return;
      }

      if (res.outcome === "pending_confirmation") {
        setStage("checking_pending");
        setStatusMessage(
          `Bundle ${formatShortTxHash(res.callsId)} submitted and saved safely. Waiting for Celo Mainnet inclusion...`
        );

        // Short bounded initial poll (8 x 2s = 16s); `pendingCallsId` is already persisted
        // in shared storage if the user refreshes or closes the tab mid-confirmation.
        let currentSession = res.updatedSession;
        const publicClient = getCeloPublicClient();
        for (let attempt = 1; attempt <= 8; attempt++) {
          await new Promise((resolve) => window.setTimeout(resolve, 2000));
          if (!isMountedRef.current) return;

          const reconciled = await reconcilePendingSessionExecution({
            sessionRecord: currentSession,
            publicClient,
            storage: getSafeSharedSessionStorage(),
          });
          if (!isMountedRef.current) return;

          // Continue polling on transient relay/network blips instead of aborting immediately
          if (reconciled.status === "error") {
            setStatusMessage(
              `Transient relay status error on check ${attempt}/8; retrying confirmation poll for bundle ${formatShortTxHash(res.callsId)}...`
            );
            continue;
          }

          const outcome = await applyReconciliationOutcome(reconciled);
          if (outcome === "done") {
            return;
          }
          if (reconciled.status === "pending") {
            currentSession = reconciled.updatedSession;
          }
          setStatusMessage(
            `Awaiting Celo Mainnet inclusion for bundle ${formatShortTxHash(res.callsId)} (check ${attempt}/8)...`
          );
        }

        if (isMountedRef.current) {
          setStatusMessage(
            `Payment bundle ${formatShortTxHash(res.callsId)} is still awaiting Celo Mainnet confirmation. Retry is locked — click "Check confirmation status" below.`
          );
          setStage("idle");
        }
        return;
      }

      setSubmittedTxHash(res.txHash);
      await verifyTxOnBackend(res.txHash, {
        walletAddress: altanaSession.walletAddress,
        keyHash: altanaSession.keyHash,
        sessionRecord: res.updatedSession,
      });
      if (altanaAccount) {
        void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
      }
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function checkPendingSessionStatus() {
    if (!altanaSession || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setStage("checking_pending");
    setError("");
    setStatusMessage(
      "Checking Altana relay, Celo Mainnet RPC, and TapYeti backend confirmation status..."
    );

    try {
      const result = await reconcilePendingSessionExecution({
        sessionRecord: altanaSession,
        publicClient: getCeloPublicClient(),
        storage: getSafeSharedSessionStorage(),
      });

      const outcome = await applyReconciliationOutcome(result);
      if (outcome === "pending" && isMountedRef.current) {
        setStatusMessage(
          "Bundle is still pending Celo Mainnet inclusion. Check again in a few seconds."
        );
        setStage("idle");
      }
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function checkRecoveredPendingMetadata(
    item: StoredTapYetiSessionMetadata
  ) {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setStage("checking_pending");
    setError("");
    setStatusMessage(
      "Reconciling restored payment submission against Altana relay, Celo Mainnet RPC, and TapYeti backend..."
    );

    try {
      const res = await reconcileRecoveredPendingMetadata({
        metadata: item,
        publicClient: getCeloPublicClient(),
        storage: getSafeSharedSessionStorage(),
      });

      if (!isMountedRef.current) return;

      if (res.status === "confirmed") {
        setSubmittedTxHash(res.txHash);
        await verifyTxOnBackend(res.txHash, {
          walletAddress: item.walletAddress,
          keyHash: item.keyHash,
          sessionRecord: null,
        });
        if (altanaAccount) {
          void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
        } else {
          syncPendingInvoiceMetadata();
        }
        return;
      }

      if (res.status === "needs_backend_verification") {
        setSubmittedTxHash(res.txHash);
        setStatusMessage(res.error);
        await verifyTxOnBackend(res.txHash, {
          walletAddress: item.walletAddress,
          keyHash: item.keyHash,
          sessionRecord: null,
        });
        if (altanaAccount) {
          void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
        } else {
          syncPendingInvoiceMetadata();
        }
        return;
      }

      if (res.status === "already_settled") {
        setInvoice(res.invoice);
        setLastRevertedTxHash(null);
        if (res.txHash) {
          setSubmittedTxHash(res.txHash);
        }
        if (altanaAccount) {
          void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
        } else {
          syncPendingInvoiceMetadata();
        }
        setStatusMessage(
          "Previous payment is already verified and settled on Celo Mainnet."
        );
        setStage("idle");
        return;
      }

      if (res.status === "pending") {
        setStatusMessage(
          "Restored bundle is still pending Celo Mainnet inclusion. New session grants remain locked until it settles."
        );
        setStage("idle");
        return;
      }

      if (res.status === "failed_reverted") {
        if (res.txHash) {
          setLastRevertedTxHash(res.txHash);
        }
        setCanAuthorizeAfterRevert(res.canAuthorizeFreshSession);
        if (altanaAccount) {
          await refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
        } else {
          syncPendingInvoiceMetadata();
        }
        setStatusMessage("");
        setError(res.error);
        setStage("idle");
        return;
      }

      if (res.status === "cleared_not_executed") {
        setCanAuthorizeAfterRevert(res.canAuthorizeFreshSession);
        if (altanaAccount) {
          await refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
        } else {
          syncPendingInvoiceMetadata();
        }
        setStatusMessage(res.message);
        setStage("idle");
        return;
      }

      if (altanaAccount) {
        await refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
      } else {
        syncPendingInvoiceMetadata();
      }
      setStatusMessage("");
      setError(res.error);
      setStage("idle");
    } finally {
      actionInFlightRef.current = false;
    }
  }

  async function revokeAltanaSession() {
    if (!altanaAccount || !altanaSession || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setStage("revoking_session");
    setError("");
    setStatusMessage(
      "Confirm with your passkey to revoke this session key immediately on Celo Mainnet..."
    );

    try {
      const client = getAltanaClient();
      const res = await revokeTapYetiPaymentSession({
        client,
        wallet: altanaAccount.wallet,
        signer: altanaAccount.signer,
        sessionRecord: altanaSession,
        storage: getSafeSharedSessionStorage(),
        onStatus: (status) => {
          if (status === "account-revoke" && isMountedRef.current) {
            setStatusMessage("Submitting session revocation on Celo Mainnet...");
          }
        },
      });

      if (!isMountedRef.current) return;

      if (!res.ok) {
        setStatusMessage("");
        setError(res.error);
        return;
      }

      setAltanaSession(res.updatedSession);
      if (res.pendingReconciliationRequired) {
        setStatusMessage(
          "Session key revoked on Celo Mainnet (future use blocked). Because a payment was previously submitted under this key, the invoice remains locked until you click 'Reconcile on-chain & invoice status' to confirm whether that submission settled."
        );
      } else {
        setStatusMessage(
          "Session key revoked on Celo Mainnet. This session can no longer execute any payment."
        );
      }
      void refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) {
        setStage("idle");
      }
    }
  }

  async function revokeRecoveredSession(item: {
    readonly publicKey: Hex;
    readonly keyHash: Hex;
  }) {
    if (!altanaAccount || actionInFlightRef.current) {
      if (!altanaAccount) {
        setError(
          "Sign in with your Altana Passkey first to revoke this session key on Celo Mainnet."
        );
      }
      return;
    }
    actionInFlightRef.current = true;
    setStage("revoking_session");
    setError("");
    setStatusMessage(
      `Confirm with your passkey to revoke recovered on-chain session ${formatShortTxHash(item.keyHash)}...`
    );

    try {
      const client = getAltanaClient();
      const res = await revokeRecoveredOnchainSession({
        client,
        wallet: altanaAccount.wallet,
        signer: altanaAccount.signer,
        publicKey: item.publicKey,
        keyHash: item.keyHash,
        storage: getSafeSharedSessionStorage(),
      });

      if (!isMountedRef.current) return;

      if (!res.ok) {
        setStatusMessage("");
        setError(res.error);
        return;
      }

      if (res.pendingReconciliationRequired) {
        setStatusMessage(
          `Session key ${formatShortTxHash(item.keyHash)} revoked on Celo Mainnet. Because a submission was pending under this key, click "Check confirmation status" to confirm on-chain nonce/spend before authorizing a new session.`
        );
      } else {
        setStatusMessage(
          `Recovered session ${formatShortTxHash(item.keyHash)} revoked on Celo Mainnet.`
        );
      }
      await refreshAltanaBalancesAndRecovery(altanaAccount.wallet);
    } finally {
      actionInFlightRef.current = false;
      if (isMountedRef.current) {
        setStage("idle");
      }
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
    // HIGH-2: Only bind manual verification to a pending Browser Wallet record
    // when that record already has an exact matching `txHash`. Never fall back to
    // `pendingBrowserWalletPayments[0]` or a lost-response (`!item.txHash`) record!
    const exactMatchBw = pendingBrowserWalletPayments.find(
      (item) =>
        Boolean(item.txHash) &&
        item.txHash!.toLowerCase() === normalized.toLowerCase()
    );
    const result = await verifyTxOnBackend(
      normalized,
      undefined,
      exactMatchBw
        ? {
            walletAddress: exactMatchBw.walletAddress,
            attemptId: exactMatchBw.attemptId,
          }
        : undefined
    );
    // If manual verification authoritatively SETTLED the invoice, clear any remaining
    // pending Browser Wallet markers for this now-terminally-paid invoice.
    if (result === "settled" && !exactMatchBw && pendingBrowserWalletPayments.length > 0) {
      const storage = getSafeSharedSessionStorage();
      for (const item of pendingBrowserWalletPayments) {
        finalizeBrowserWalletAfterBackendVerification({
          walletAddress: item.walletAddress,
          invoicePublicId: invoice.public_id,
          attemptId: item.attemptId,
          outcome: "settled",
          storage,
        });
      }
      syncPendingInvoiceMetadata();
    }
  }

  const assetDisplay = getAssetDisplaySymbol(invoice.asset_symbol);
  const initial = invoice.merchant_name.trim().charAt(0).toUpperCase() || "T";
  const busy = stage !== "idle";
  const usdtBalanceEntry = altanaBalances?.tokens?.[0];

  // Filter out the currently active in-memory session from the recovered-onchain list
  const otherRecoveredSessions = recoveredSessions.filter(
    (s) =>
      !altanaSession ||
      s.keyHash.toLowerCase() !== altanaSession.keyHash.toLowerCase()
  );
  const hasUnmatchedOnchainSessions = otherRecoveredSessions.some(
    (s) => !s.canRevokeWithSdk
  );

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
                ? hydrated
                  ? `Pending · ${formatCountdown(invoice.expires_at, nowMs)}`
                  : "Pending"
                : effectiveStatus === "expired"
                  ? "Expired"
                  : "Cancelled"
          }
        />
        <StatusBadge
          tone="network"
          label="Celo · 42220"
          className="text-[11px]"
        />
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
                    <LocalTime iso={invoice.paid_at} />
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
                  Tap opens invoice — explicit wallet authorization required
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate">
                  NFC tap or QR scan never moves funds. Authorize a strictly
                  capped, 5-minute max Altana session or sign directly with your
                  Celo wallet.
                </p>
              </div>
            </div>

            {/* Storage Integrity Fail-Closed Alert (Blocks Both Altana & Browser Wallet) */}
            {storageIntegrityError && (
              <div
                role="alert"
                className="mt-4 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-3.5 text-xs text-[#9b1636]"
              >
                <p className="font-semibold">
                  Payment actions paused — browser storage integrity error
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed">
                  {storageIntegrityError} Existing records were preserved
                  without being overwritten so unresolved payments cannot be
                  lost. Inspect browser storage or verify any sent transaction
                  hash manually below.
                </p>
              </div>
            )}

            {/* Payment Authorization Method Selector */}
            <div
              role="tablist"
              aria-label="Wallet authorization method"
              className="mt-4 grid grid-cols-2 gap-1.5 rounded-xl border border-line bg-ivory/75 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={walletMode === "altana_session"}
                disabled={busy}
                onClick={() => {
                  setWalletMode("altana_session");
                  setError("");
                }}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  walletMode === "altana_session"
                    ? "bg-navy text-ivory shadow-xs"
                    : "text-slate hover:text-navy"
                }`}
              >
                Altana Passkey Session
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={walletMode === "browser_wallet"}
                disabled={busy}
                onClick={() => {
                  setWalletMode("browser_wallet");
                  setError("");
                }}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  walletMode === "browser_wallet"
                    ? "bg-navy text-ivory shadow-xs"
                    : "text-slate hover:text-navy"
                }`}
              >
                Browser Wallet
              </button>
            </div>

            {/* ALTANA PASSKEY + SCOPED SESSION FLOW */}
            {walletMode === "altana_session" && !isAltanaSupportedForInvoice && (
              <div className="mt-4 rounded-xl border border-[#efd596] bg-[#fef7e6] p-4 text-xs text-[#7c4a08]">
                <p className="font-semibold">
                  Altana Passkey Session is currently enabled for USD₮ invoices only
                </p>
                <p className="mt-1 text-[11px] leading-relaxed">
                  {invoice.asset_symbol === "CNGN"
                    ? "cNGN invoices are paid directly via Browser Wallet (MetaMask, Trust Wallet, or another injected Celo wallet) and verified independently on Celo Mainnet."
                    : "To guarantee independent Celo Mainnet backend settlement verification, native CELO invoices must be paid directly via Browser Wallet (MetaMask, Valora/MiniPay, or an injected Celo wallet)."}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setWalletMode("browser_wallet");
                    setError("");
                  }}
                  className="mt-3 inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-navy px-4 text-xs font-semibold text-ivory hover:bg-navy-elevated"
                >
                  <TapIcon name="wallet" className="h-3.5 w-3.5 text-citron" />
                  <span>
                    {invoice.asset_symbol === "CNGN"
                      ? "Pay cNGN with Browser Wallet"
                      : "Pay native CELO with Browser Wallet"}
                  </span>
                </button>
              </div>
            )}

            {walletMode === "altana_session" && isAltanaSupportedForInvoice && (
              <div className="mt-4 space-y-3">
                {/* Unresolved Browser Wallet Payment Blocks Altana Session */}
                {pendingBrowserWalletPayments.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-3.5 text-xs text-[#9b1636]"
                  >
                    <p className="font-semibold">
                      Altana session locked — unresolved Browser Wallet payment
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed">
                      A Browser Wallet payment attempt for this invoice has not
                      been conclusively finalized in this browser. Reconcile its
                      status on Celo Mainnet before authorizing or executing an
                      Altana session.
                    </p>
                    <div className="mt-2.5 space-y-2">
                      {pendingBrowserWalletPayments.map((item) => (
                        <div
                          key={item.attemptId}
                          className="space-y-2 rounded-lg border border-[#f5c2cd] bg-surface/90 p-2.5 text-navy"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-mono font-semibold">
                              {formatShortAddress(item.walletAddress)}
                            </span>
                            <span className="rounded-full bg-[#fef7e6] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#7c4a08] uppercase">
                              {item.txHash ? "Submitted · verify" : "Outcome uncertain"}
                            </span>
                          </div>
                          {item.txHash && (
                            <p className="text-[11px]">
                              Tx:{" "}
                              <a
                                href={`${CELOSCAN_TX_BASE_URL}${item.txHash}`}
                                target="_blank"
                                rel="noreferrer"
                                className="font-mono font-semibold text-navy underline underline-offset-2"
                              >
                                {formatShortTxHash(item.txHash)}
                              </a>
                            </p>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => reconcileBrowserWalletPending(item)}
                            className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-navy px-3 text-[11px] font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                          >
                            <span>
                              {stage === "checking_pending"
                                ? "Reconciling..."
                                : "Reconcile Browser Wallet status"}
                            </span>
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Restored Unresolved Pending / Ambiguous Submission for THIS Invoice (Same-Browser Lock) */}
                {!altanaSession && pendingInvoiceMetadata.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-3.5 text-xs text-[#9b1636]"
                  >
                    <p className="font-semibold">
                      Unresolved payment submission for this invoice
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed">
                      A previous payment attempt for this invoice has not been
                      conclusively finalized. New session grants and Browser
                      Wallet payments are locked to prevent duplicate payments
                      until you reconcile its status on Celo Mainnet.
                    </p>
                    <div className="mt-2.5 space-y-2">
                      {pendingInvoiceMetadata.map((item) => (
                        <div
                          key={item.keyHash}
                          className="space-y-2 rounded-lg border border-[#f5c2cd] bg-surface/90 p-2.5 text-navy"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-mono font-semibold">
                              {item.pendingCallsId
                                ? `Bundle ${formatShortTxHash(item.pendingCallsId)}`
                                : `Session ${formatShortTxHash(item.keyHash)}`}
                            </span>
                            <span className="rounded-full bg-[#fef7e6] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#7c4a08] uppercase">
                              {item.keyRevoked
                                ? "Key revoked · reconcile"
                                : item.executionState === "ambiguous"
                                  ? "Ambiguous outcome"
                                  : "Pending confirmation"}
                            </span>
                          </div>
                          {item.revertedTxHash && (
                            <p className="text-[11px]">
                              Tx:{" "}
                              <a
                                href={`${CELOSCAN_TX_BASE_URL}${item.revertedTxHash}`}
                                target="_blank"
                                rel="noreferrer"
                                className="font-mono font-semibold text-navy underline underline-offset-2"
                              >
                                {formatShortTxHash(item.revertedTxHash)}
                              </a>
                            </p>
                          )}
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                checkRecoveredPendingMetadata(item)
                              }
                              className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-navy px-3 text-[11px] font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                            >
                              <span>
                                {stage === "checking_pending"
                                  ? "Reconciling..."
                                  : "Check confirmation status"}
                              </span>
                            </button>
                            {!item.keyRevoked && (
                              <button
                                type="button"
                                disabled={busy || !altanaAccount}
                                onClick={() => revokeRecoveredSession(item)}
                                title={
                                  altanaAccount
                                    ? "Revoke this session key on Celo Mainnet"
                                    : "Sign in with your Altana Passkey first to revoke this key"
                                }
                                className="inline-flex h-8 items-center justify-center rounded-lg border border-[#f5c2cd] bg-[#fff1f3] px-2.5 text-[11px] font-semibold text-[#9b1636] hover:bg-[#ffe4e8] disabled:opacity-55"
                              >
                                Revoke key
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Persisted Explorer Link after a Recovered Revert */}
                {!altanaSession && lastRevertedTxHash && (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-[#f5c2cd] bg-[#fff1f3]/80 px-3.5 py-2.5 text-[11px] text-[#9b1636]">
                    <span>Last reverted Celo transaction:</span>
                    <a
                      href={`${CELOSCAN_TX_BASE_URL}${lastRevertedTxHash}`}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-mono font-semibold underline underline-offset-2"
                    >
                      <span>{formatShortTxHash(lastRevertedTxHash)}</span>
                      <TapIcon name="arrow" className="h-3 w-3" />
                    </a>
                  </div>
                )}

                {!altanaAccount ? (
                  <div className="space-y-2.5">
                    {savedAltanaWallets.length > 0 && (
                      <div className="rounded-xl border border-[#b7e1cc] bg-[#e7f6ee]/60 px-3.5 py-3 text-xs">
                        <p className="font-semibold text-[#0e6343]">
                          {savedAltanaWallets.length === 1
                            ? "Your Altana wallet on this device"
                            : "Your Altana wallets on this device"}
                        </p>
                        <div className="mt-2 space-y-2">
                          {savedAltanaWallets.map((saved) => (
                            <div
                              key={saved.address}
                              className="rounded-lg border border-[#b7e1cc] bg-surface/80 px-2.5 py-2"
                            >
                              <p className="break-all font-mono text-[11px] font-semibold text-navy">
                                {saved.address}
                              </p>
                              {!saved.credential && (
                                <p className="mt-1 text-[10px] leading-relaxed text-[#7c4a08]">
                                  Saved before TapYeti kept setup details. If
                                  this wallet has never made a payment, it
                                  can&apos;t be reopened: don&apos;t fund it.
                                </p>
                              )}
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold">
                                <button
                                  type="button"
                                  onClick={() => copyAltanaAddress(saved.address)}
                                  className="inline-flex items-center gap-1 text-navy hover:underline"
                                >
                                  <TapIcon
                                    name={
                                      copiedAltanaAddress === saved.address
                                        ? "check"
                                        : "copy"
                                    }
                                    className="h-3 w-3 text-slate"
                                  />
                                  <span>
                                    {copiedAltanaAddress === saved.address
                                      ? "Copied"
                                      : "Copy address"}
                                  </span>
                                </button>
                                <a
                                  href={`${CELOSCAN_ADDRESS_BASE_URL}${saved.address}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-slate hover:text-navy hover:underline"
                                >
                                  View on Celoscan
                                </a>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => forgetAltanaWallet(saved.address)}
                                  className="text-slate hover:text-navy hover:underline disabled:opacity-50"
                                >
                                  Remove from this device
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                        <p className="mt-2 text-[11px] leading-relaxed text-slate">
                          To fund it, send USD₮ (and a little CELO for fees) on
                          the Celo network to this address. Then sign in with
                          the same passkey below.
                        </p>
                      </div>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => connectAltanaPasskeyWallet("recover")}
                      className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-colors hover:bg-navy-elevated disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {stage === "connecting" ? (
                        <>
                          <span className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-ivory/30 border-t-citron" />
                          <span>Waiting for passkey...</span>
                        </>
                      ) : (
                        <>
                          <TapIcon name="key" className="h-4 w-4 text-citron" />
                          <span>
                            {savedAltanaWallets.length > 0
                              ? "Open my Altana wallet (Passkey)"
                              : "Sign in with Altana Passkey"}
                          </span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => connectAltanaPasskeyWallet("create")}
                      className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-line-strong bg-surface px-4 text-xs font-semibold text-navy transition-colors hover:border-navy disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      <TapIcon name="wallet" className="h-3.5 w-3.5 text-slate" />
                      <span>Create new Altana Passkey Wallet</span>
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Connected Altana Smart Wallet Header */}
                    <div className="rounded-xl border border-[#b7e1cc] bg-[#e7f6ee]/60 px-3.5 py-2.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[#0e6343]">
                          Altana Smart Wallet
                        </span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={disconnectAltanaWallet}
                          className="text-[11px] font-semibold text-slate underline-offset-2 hover:text-navy hover:underline disabled:opacity-50"
                        >
                          Disconnect
                        </button>
                      </div>
                      <p className="mt-1.5 break-all font-mono text-[11px] font-semibold text-navy">
                        {altanaAccount.wallet.address}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold">
                        <button
                          type="button"
                          onClick={() =>
                            copyAltanaAddress(altanaAccount.wallet.address)
                          }
                          className="inline-flex items-center gap-1 text-navy hover:underline"
                        >
                          <TapIcon
                            name={
                              copiedAltanaAddress === altanaAccount.wallet.address
                                ? "check"
                                : "copy"
                            }
                            className="h-3 w-3 text-slate"
                          />
                          <span>
                            {copiedAltanaAddress === altanaAccount.wallet.address
                              ? "Copied"
                              : "Copy address to fund"}
                          </span>
                        </button>
                        <a
                          href={`${CELOSCAN_ADDRESS_BASE_URL}${altanaAccount.wallet.address}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-slate hover:text-navy hover:underline"
                        >
                          View on Celoscan
                        </a>
                      </div>
                      {altanaWalletActivated === false && (
                        <p
                          role="note"
                          className="mt-2 rounded-lg border border-[#efd596] bg-[#fef7e6] px-2.5 py-2 text-[11px] leading-relaxed text-[#7c4a08]"
                        >
                          Not activated yet: this wallet goes live with its
                          first payment. Until then it can only be reopened on
                          this device and browser, so fund it and pay from here,
                          and don&apos;t clear this browser&apos;s data first.
                        </p>
                      )}
                      {altanaBalances && (
                        <div className="mt-1.5 flex items-center justify-between border-t border-[#b7e1cc]/70 pt-1.5 font-mono text-[11px] text-slate">
                          <span>
                            CELO:{" "}
                            {formatCompactBalance(altanaBalances.native, 18)}
                          </span>
                          <span>
                            USD₮:{" "}
                            {usdtBalanceEntry?.ok
                              ? formatCompactBalance(
                                  usdtBalanceEntry.raw,
                                  usdtBalanceEntry.decimals
                                )
                              : "—"}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Recovered Active On-Chain Sessions (Post-Refresh / Cross-Device Revocation & Warning) */}
                    {otherRecoveredSessions.length > 0 && (
                      <div className="rounded-xl border border-[#efd596] bg-[#fef7e6] p-3.5 text-xs">
                        <p className="font-semibold text-[#7c4a08]">
                          Active on-chain session(s) detected
                        </p>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-[#7c4a08]/90">
                          Read authoritatively from Celo Mainnet. Ephemeral
                          keys are never stored, so recovered sessions are
                          revoke-only.
                        </p>
                        {hasUnmatchedOnchainSessions && (
                          <p
                            role="alert"
                            className="mt-2 rounded-lg border border-[#f5c2cd] bg-[#fff1f3] px-2.5 py-2 text-[11px] leading-relaxed text-[#9b1636]"
                          >
                            Warning: An active session key exists on-chain
                            without local browser metadata (for example, from
                            another device or cleared storage). Verify no
                            payment is already in flight before authorizing
                            another session.
                          </p>
                        )}
                        <div className="mt-2.5 space-y-2">
                          {otherRecoveredSessions.map((item) => (
                            <div
                              key={item.keyHash}
                              className="flex items-center justify-between gap-2 rounded-lg border border-[#efd596] bg-surface/80 px-2.5 py-2"
                            >
                              <div className="min-w-0">
                                <p className="truncate font-mono text-[11px] font-semibold text-navy">
                                  {formatShortTxHash(item.keyHash)}
                                </p>
                                <p className="truncate text-[10px] text-slate">
                                  {item.metadata
                                    ? `${item.metadata.merchantName} · ${item.metadata.amountDisplay} ${getAssetDisplaySymbol(item.metadata.assetSymbol)}`
                                    : "Active on-chain key"}{" "}
                                  · expires{" "}
                                  {item.expiry > 0
                                    ? formatEpochCountdown(item.expiry, nowMs)
                                    : "none"}
                                </p>
                              </div>
                              {item.canRevokeWithSdk ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => revokeRecoveredSession(item)}
                                  className="shrink-0 rounded-lg border border-[#f5c2cd] bg-[#fff1f3] px-2.5 py-1 text-[11px] font-semibold text-[#9b1636] hover:bg-[#ffe4e8] disabled:opacity-50"
                                >
                                  Revoke
                                </button>
                              ) : (
                                <span className="shrink-0 font-mono text-[10px] text-[#9b1636]">
                                  Unmatched key
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Relay Fee Token Selector (USD₮ invoices only: separate CELO fee vs bounded USD₮ fee) */}
                    {invoice.asset_symbol === "USDT" && !altanaSession && (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-[11px]">
                        <span className="font-medium text-slate">
                          Relay fee token
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleFeeTokenChange(NATIVE_TOKEN)}
                            className={`rounded-md px-2 py-1 font-mono font-semibold transition-colors ${
                              preferredFeeToken === NATIVE_TOKEN
                                ? "bg-navy text-ivory"
                                : "bg-ivory text-slate hover:text-navy"
                            }`}
                          >
                            CELO (separate)
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              handleFeeTokenChange(CELO_MAINNET_USDT_ADDRESS)
                            }
                            className={`rounded-md px-2 py-1 font-mono font-semibold transition-colors ${
                              preferredFeeToken === CELO_MAINNET_USDT_ADDRESS
                                ? "bg-navy text-ivory"
                                : "bg-ivory text-slate hover:text-navy"
                            }`}
                          >
                            USD₮
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Scoped Session Permission Boundaries (Honest On-Chain vs App-Enforced Disclosure) */}
                    <div className="rounded-xl border border-line bg-ivory/75 p-3.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-navy">
                          <TapIcon name="lock" className="h-3.5 w-3.5 text-slate" />
                          <span>Session permission bounds</span>
                        </span>
                        {effectiveSessionStatus && (
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                              effectiveSessionStatus === "active"
                                ? "bg-[#e7f6ee] text-[#0e6343]"
                                : effectiveSessionStatus === "pending_confirmation"
                                  ? "bg-[#fef7e6] text-[#7c4a08]"
                                  : effectiveSessionStatus === "ambiguous" ||
                                      effectiveSessionStatus === "reverted" ||
                                      effectiveSessionStatus === "revoked"
                                    ? "bg-[#fff1f3] text-[#9b1636]"
                                    : effectiveSessionStatus === "executed"
                                      ? "bg-navy text-citron"
                                      : "bg-ivory text-slate"
                            }`}
                          >
                            {effectiveSessionStatus === "active" && altanaSession
                              ? `Active · ${formatEpochCountdown(altanaSession.expiresAtSec, nowMs)}`
                              : effectiveSessionStatus === "pending_confirmation"
                                ? "Pending confirmation"
                                : effectiveSessionStatus === "ambiguous"
                                  ? altanaSession?.keyRevoked
                                    ? "Key revoked · reconcile"
                                    : "Ambiguous outcome"
                                  : effectiveSessionStatus === "reverted"
                                    ? "Reverted on-chain"
                                    : effectiveSessionStatus === "revoked"
                                      ? "Revoked"
                                      : effectiveSessionStatus === "executed"
                                        ? "Executed"
                                        : "Expired"}
                          </span>
                        )}
                      </div>

                      <dl className="mt-2.5 space-y-1.5 text-[11px]">
                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-slate">Payment amount (exact)</dt>
                          <dd className="font-mono font-semibold text-navy">
                            {invoice.amount_display} {assetDisplay}
                          </dd>
                        </div>

                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-slate">Max relay fee cap</dt>
                          <dd className="inline-flex items-center gap-1.5 font-mono font-semibold text-navy">
                            {altanaSession ? (
                              <span>
                                ≤ {altanaSession.maxFeeAllowanceDisplay}{" "}
                                {altanaSession.feeTokenSymbol}
                              </span>
                            ) : stage === "quoting_fee" ? (
                              <span className="text-slate">Quoting...</span>
                            ) : feeQuote ? (
                              <>
                                <span>
                                  ≤ {feeQuote.maxFeeAllowanceDisplay}{" "}
                                  {feeQuote.feeTokenSymbol}
                                </span>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    altanaAccount &&
                                    fetchRelayFeeQuote(
                                      altanaAccount,
                                      preferredFeeToken
                                    )
                                  }
                                  className="text-slate hover:text-navy"
                                  title="Refresh relay fee quote"
                                >
                                  <TapIcon name="refresh" className="h-3 w-3" />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  altanaAccount &&
                                  fetchRelayFeeQuote(
                                    altanaAccount,
                                    preferredFeeToken
                                  )
                                }
                                className="text-[#9b1636] underline underline-offset-2"
                              >
                                Retry fee quote
                              </button>
                            )}
                          </dd>
                        </div>

                        {!altanaSession && feeQuote?.grantFeeDisplay && (
                          <div className="flex items-baseline justify-between gap-2">
                            <dt className="text-slate">
                              Session grant fee (est.)
                            </dt>
                            <dd className="font-mono text-navy">
                              ~{feeQuote.grantFeeDisplay}{" "}
                              {feeQuote.grantFeeTokenSymbol ??
                                feeQuote.feeTokenSymbol}
                            </dd>
                          </div>
                        )}

                        {!altanaSession &&
                          feeQuote?.requiresFirstActionRegistration &&
                          feeQuote.registrationValueDisplay && (
                            <div className="flex items-baseline justify-between gap-2">
                              <dt className="text-slate">
                                1st-time KeyStore setup
                              </dt>
                              <dd className="font-mono text-[#7c4a08]">
                                {feeQuote.registrationValueDisplay} CELO
                              </dd>
                            </div>
                          )}

                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-slate">On-chain call scope</dt>
                          <dd className="font-mono text-navy">
                            {invoice.asset_symbol === "USDT"
                              ? "USD₮ transfer() only"
                              : `Send to ${formatShortAddress(invoice.recipient_wallet_address)}`}
                          </dd>
                        </div>

                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-slate">
                            {invoice.asset_symbol === "USDT"
                              ? "App-enforced recipient"
                              : "On-chain recipient lock"}
                          </dt>
                          <dd className="font-mono text-navy">
                            {formatShortAddress(invoice.recipient_wallet_address)}
                          </dd>
                        </div>

                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-slate">Invoice &amp; expiry</dt>
                          <dd className="font-mono text-navy">
                            {invoice.public_id.slice(0, 12)}… ·{" "}
                            {altanaSession
                              ? formatEpochCountdown(
                                  altanaSession.expiresAtSec,
                                  nowMs
                                )
                              : preparedSessionGrant.ok
                                ? `${Math.ceil(preparedSessionGrant.value.durationSec / 60)}m max`
                                : "≤ 5m (UTC-clamped)"}
                          </dd>
                        </div>

                        {altanaSession && (
                          <div className="flex items-baseline justify-between gap-2">
                            <dt className="text-slate">Session key hash</dt>
                            <dd className="font-mono text-navy">
                              {formatShortTxHash(altanaSession.keyHash)}
                            </dd>
                          </div>
                        )}
                      </dl>

                      {!altanaSession &&
                        feeQuote?.requiresFirstActionRegistration && (
                          <p className="mt-2.5 border-t border-line pt-2 text-[10px] leading-relaxed text-[#7c4a08]">
                            First-time Altana wallet setup on Celo Mainnet
                            prepends a one-time KeyStore root registration paid
                            in native CELO (includes a 10% oracle-drift margin
                            refunded on-chain by KeyStoreController).
                          </p>
                        )}

                      {invoice.asset_symbol === "USDT" && (
                        <p className="mt-2.5 border-t border-line pt-2 text-[10px] leading-relaxed text-slate">
                          On-chain Altana permissions enforce the official USD₮
                          contract,{" "}
                          <span className="font-mono">transfer()</span>{" "}
                          selector, spend cap, and UTC-clamped expiry (≤ 5m).
                          Recipient verification is enforced by TapYeti before
                          execution and by backend Celo RPC settlement. Live
                          execution fee is re-quoted against the granted session
                          before submitting.
                        </p>
                      )}
                    </div>

                    {feeQuoteError && !altanaSession && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] px-3.5 py-2.5 text-[11px] leading-5 text-[#9b1636]"
                      >
                        <TapIcon name="alert" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <p>{feeQuoteError}</p>
                      </div>
                    )}

                    {/* Actionable Stale-Quote / Pre-Grant Blocker Banner (Never Silently Disable!) */}
                    {!altanaSession &&
                      !feeQuoteError &&
                      feeQuote &&
                      !preparedSessionGrant.ok && (
                        <div
                          role="alert"
                          className="rounded-xl border border-[#efd596] bg-[#fef7e6] px-3.5 py-2.5 text-[11px] leading-5 text-[#7c4a08]"
                        >
                          <p className="font-semibold">
                            {preparedSessionGrant.code === "FEE_QUOTE_STALE"
                              ? "Relay fee quote expired"
                              : "Cannot authorize session yet"}
                          </p>
                          <p className="mt-0.5">{preparedSessionGrant.error}</p>
                          {preparedSessionGrant.code === "FEE_QUOTE_STALE" && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                altanaAccount &&
                                fetchRelayFeeQuote(
                                  altanaAccount,
                                  preferredFeeToken
                                )
                              }
                              className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-lg bg-navy px-3 text-[11px] font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                            >
                              <TapIcon name="refresh" className="h-3 w-3 text-citron" />
                              <span>Refresh fee quote</span>
                            </button>
                          )}
                        </div>
                      )}

                    {/* Grant / Execute / Pending / Ambiguous / Reverted / Revoke Controls */}
                    {!altanaSession ||
                    effectiveSessionStatus === "expired" ||
                    effectiveSessionStatus === "revoked" ? (
                      <button
                        type="button"
                        disabled={
                          busy ||
                          !preparedSessionGrant.ok ||
                          Boolean(storageIntegrityError)
                        }
                        onClick={authorizeAltanaSession}
                        className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-colors hover:bg-navy-elevated disabled:cursor-not-allowed disabled:opacity-55"
                      >
                        {stage === "granting_session" ? (
                          <>
                            <span className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-ivory/30 border-t-citron" />
                            <span>Authorizing session...</span>
                          </>
                        ) : (
                          <>
                            <TapIcon name="key" className="h-4 w-4 text-citron" />
                            <span>
                              {effectiveSessionStatus === "expired" ||
                              effectiveSessionStatus === "revoked"
                                ? "Authorize fresh scoped session"
                                : "Authorize scoped session (Passkey)"}
                            </span>
                          </>
                        )}
                      </button>
                    ) : effectiveSessionStatus === "pending_confirmation" ? (
                      <div className="space-y-2.5">
                        <div className="rounded-xl border border-[#efd596] bg-[#fef7e6] px-3.5 py-2.5 text-xs text-[#7c4a08]">
                          <p className="font-semibold">
                            Awaiting Celo Mainnet confirmation
                          </p>
                          <p className="mt-0.5 text-[11px]">
                            Payment retry is locked to prevent duplicate
                            transfers. Bundle:{" "}
                            <span className="font-mono font-semibold">
                              {altanaSession.pendingCallsId
                                ? formatShortTxHash(altanaSession.pendingCallsId)
                                : "—"}
                            </span>
                          </p>
                        </div>

                        <button
                          type="button"
                          disabled={busy}
                          onClick={checkPendingSessionStatus}
                          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-navy px-4 text-xs font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                        >
                          {stage === "checking_pending" ? (
                            <>
                              <span className="animate-subtle-spin h-3.5 w-3.5 rounded-full border-2 border-ivory/30 border-t-citron" />
                              <span>Checking Celo confirmation...</span>
                            </>
                          ) : (
                            <>
                              <TapIcon
                                name="refresh"
                                className="h-3.5 w-3.5 text-citron"
                              />
                              <span>Check confirmation status</span>
                            </>
                          )}
                        </button>

                        {!altanaSession.keyRevoked && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={revokeAltanaSession}
                            className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-[#f5c2cd] bg-[#fff1f3]/75 px-4 text-xs font-semibold text-[#9b1636] transition-colors hover:bg-[#fff1f3] disabled:cursor-not-allowed disabled:opacity-55"
                          >
                            <TapIcon name="lock" className="h-3.5 w-3.5" />
                            <span>Revoke session on-chain</span>
                          </button>
                        )}
                      </div>
                    ) : effectiveSessionStatus === "ambiguous" ? (
                      <div className="space-y-2.5">
                        <div className="rounded-xl border border-[#f5c2cd] bg-[#fff1f3] px-3.5 py-2.5 text-xs text-[#9b1636]">
                          <p className="font-semibold">
                            {altanaSession.keyRevoked
                              ? "Session key revoked — reconcile prior submission"
                              : "Ambiguous submission outcome — retry locked"}
                          </p>
                          <p className="mt-0.5 text-[11px] leading-relaxed">
                            {altanaSession.keyRevoked
                              ? "Future use of this session key is blocked on Celo Mainnet. Because a bundle was submitted before revocation, reconcile on-chain nonce, spend, and invoice status before authorizing a fresh session."
                              : "The relay did not return a conclusive confirmation or drop proof. Because the transaction may still settle on Celo Mainnet, blind retries and fresh sessions are locked until reconciled."}
                          </p>
                          {altanaSession.revertedTxHash && (
                            <p className="mt-1.5 text-[11px]">
                              Transaction:{" "}
                              <a
                                href={`${CELOSCAN_TX_BASE_URL}${altanaSession.revertedTxHash}`}
                                target="_blank"
                                rel="noreferrer"
                                className="font-mono font-semibold underline underline-offset-2"
                              >
                                {formatShortTxHash(altanaSession.revertedTxHash)}
                              </a>
                            </p>
                          )}
                        </div>

                        <button
                          type="button"
                          disabled={busy}
                          onClick={checkPendingSessionStatus}
                          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-navy px-4 text-xs font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                        >
                          {stage === "checking_pending" ? (
                            <>
                              <span className="animate-subtle-spin h-3.5 w-3.5 rounded-full border-2 border-ivory/30 border-t-citron" />
                              <span>Reconciling on-chain status...</span>
                            </>
                          ) : (
                            <>
                              <TapIcon
                                name="refresh"
                                className="h-3.5 w-3.5 text-citron"
                              />
                              <span>Reconcile on-chain &amp; invoice status</span>
                            </>
                          )}
                        </button>

                        {!altanaSession.keyRevoked && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={revokeAltanaSession}
                            className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-[#f5c2cd] bg-[#fff1f3]/75 px-4 text-xs font-semibold text-[#9b1636] transition-colors hover:bg-[#fff1f3] disabled:cursor-not-allowed disabled:opacity-55"
                          >
                            <TapIcon name="lock" className="h-3.5 w-3.5" />
                            <span>Revoke session on-chain</span>
                          </button>
                        )}
                      </div>
                    ) : effectiveSessionStatus === "reverted" ? (
                      <div className="space-y-2.5">
                        <div className="rounded-xl border border-[#f5c2cd] bg-[#fff1f3] px-3.5 py-2.5 text-xs text-[#9b1636]">
                          <p className="font-semibold">
                            Transaction reverted on Celo Mainnet
                          </p>
                          <p className="mt-0.5 text-[11px] leading-relaxed">
                            This session key is permanently locked against
                            retry. Inspect the reverted transaction on Celoscan
                            and revoke this session key.
                          </p>
                          {(altanaSession.revertedTxHash || lastRevertedTxHash) && (
                            <p className="mt-1.5 text-[11px]">
                              Reverted tx:{" "}
                              <a
                                href={`${CELOSCAN_TX_BASE_URL}${altanaSession.revertedTxHash ?? lastRevertedTxHash}`}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 font-mono font-semibold underline underline-offset-2"
                              >
                                <span>
                                  {formatShortTxHash(
                                    (altanaSession.revertedTxHash ??
                                      lastRevertedTxHash)!
                                  )}
                                </span>
                                <TapIcon name="arrow" className="h-3 w-3" />
                              </a>
                            </p>
                          )}
                        </div>

                        {!altanaSession.keyRevoked && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={revokeAltanaSession}
                            className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-[#f5c2cd] bg-[#fff1f3]/75 px-4 text-xs font-semibold text-[#9b1636] transition-colors hover:bg-[#fff1f3] disabled:cursor-not-allowed disabled:opacity-55"
                          >
                            <TapIcon name="lock" className="h-3.5 w-3.5" />
                            <span>Revoke reverted session on-chain</span>
                          </button>
                        )}

                        {canAuthorizeAfterRevert && (
                          <button
                            type="button"
                            disabled={busy || !preparedSessionGrant.ok}
                            onClick={authorizeAltanaSession}
                            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-navy px-4 text-xs font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                          >
                            <TapIcon name="key" className="h-3.5 w-3.5 text-citron" />
                            <span>Authorize fresh scoped session</span>
                          </button>
                        )}
                      </div>
                    ) : effectiveSessionStatus === "active" ? (
                      <div className="space-y-2.5">
                        <button
                          type="button"
                          disabled={
                            busy ||
                            !builtPayload.ok ||
                            Boolean(storageIntegrityError)
                          }
                          onClick={payWithAltanaSession}
                          className="focus-citron inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-citron px-5 text-sm font-bold text-navy transition-colors hover:bg-citron-hover disabled:cursor-not-allowed disabled:opacity-55"
                        >
                          {stage === "executing_session" ||
                          stage === "checking_pending" ||
                          stage === "verifying_onchain" ? (
                            <>
                              <span className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-navy/25 border-t-navy" />
                              <span>
                                {stage === "executing_session"
                                  ? "Quoting & submitting payment..."
                                  : stage === "checking_pending"
                                    ? "Waiting for Celo confirmation..."
                                    : "Verifying on Celo Mainnet..."}
                              </span>
                            </>
                          ) : (
                            <>
                              <span>
                                Confirm &amp; pay {invoice.amount_display}{" "}
                                {assetDisplay} via session
                              </span>
                              <TapIcon name="arrow-right" className="h-4 w-4" />
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          disabled={busy}
                          onClick={revokeAltanaSession}
                          className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-[#f5c2cd] bg-[#fff1f3]/75 px-4 text-xs font-semibold text-[#9b1636] transition-colors hover:bg-[#fff1f3] disabled:cursor-not-allowed disabled:opacity-55"
                        >
                          {stage === "revoking_session" ? (
                            <>
                              <span className="animate-subtle-spin h-3.5 w-3.5 rounded-full border-2 border-[#9b1636]/25 border-t-[#9b1636]" />
                              <span>Revoking session on-chain...</span>
                            </>
                          ) : (
                            <>
                              <TapIcon name="lock" className="h-3.5 w-3.5" />
                              <span>Revoke session on-chain</span>
                            </>
                          )}
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            )}

            {/* DIRECT BROWSER WALLET FLOW (SHARED INVOICE LOCK WITH ALTANA) */}
            {walletMode === "browser_wallet" && (
              <div className="mt-4 space-y-3">
                {pendingBrowserWalletPayments.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-3.5 text-xs text-[#9b1636]"
                  >
                    <p className="font-semibold">
                      Browser Wallet payment locked — unresolved submission
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed">
                      A Browser Wallet payment for this invoice is already
                      pending or had an uncertain response in this browser.
                      Reconcile its status on Celo Mainnet before retrying so
                      you do not pay twice.
                    </p>
                    <div className="mt-2.5 space-y-2">
                      {pendingBrowserWalletPayments.map((item) => (
                        <div
                          key={item.attemptId}
                          className="space-y-2 rounded-lg border border-[#f5c2cd] bg-surface/90 p-2.5 text-navy"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-mono font-semibold">
                              {formatShortAddress(item.walletAddress)}
                            </span>
                            <span className="rounded-full bg-[#fef7e6] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#7c4a08] uppercase">
                              {item.txHash ? "Submitted · verify" : "Outcome uncertain"}
                            </span>
                          </div>
                          {item.txHash && (
                            <p className="text-[11px]">
                              Tx:{" "}
                              <a
                                href={`${CELOSCAN_TX_BASE_URL}${item.txHash}`}
                                target="_blank"
                                rel="noreferrer"
                                className="font-mono font-semibold text-navy underline underline-offset-2"
                              >
                                {formatShortTxHash(item.txHash)}
                              </a>
                            </p>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => reconcileBrowserWalletPending(item)}
                            className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-navy px-3 text-[11px] font-semibold text-ivory hover:bg-navy-elevated disabled:opacity-55"
                          >
                            <span>
                              {stage === "checking_pending"
                                ? "Reconciling..."
                                : "Check confirmation status"}
                            </span>
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {hasUnresolvedAltanaExecution && (
                  <div
                    role="alert"
                    className="rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-3.5 text-xs text-[#9b1636]"
                  >
                    <p className="font-semibold">
                      Browser Wallet payment locked — unresolved Altana execution
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed">
                      An Altana session payment for this invoice is still
                      pending or unresolved. Reconcile its status on Celo
                      Mainnet first so you do not pay this invoice twice.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setWalletMode("altana_session");
                        setError("");
                      }}
                      className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-lg bg-navy px-3 text-[11px] font-semibold text-ivory hover:bg-navy-elevated"
                    >
                      <span>Return to Altana Passkey Session</span>
                    </button>
                  </div>
                )}

                {walletEnv?.isMiniPay && invoice.asset_symbol !== "USDT" && (
                  <div
                    role="note"
                    className="rounded-xl border border-[#efd596] bg-[#fef7e6] p-3.5 text-xs text-[#7c4a08]"
                  >
                    <p className="font-semibold">
                      MiniPay can&apos;t pay {assetDisplay} invoices
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed">
                      MiniPay holds USD₮, USDC and USDm only. Ask the merchant for
                      a USD₮ invoice to pay with MiniPay.
                    </p>
                  </div>
                )}

                {invoice.asset_symbol === "CNGN" && !walletEnv?.isMiniPay && (
                  <p className="rounded-xl border border-line bg-ivory/75 px-3.5 py-2.5 text-[11px] leading-relaxed text-slate">
                    You need cNGN on Celo Mainnet for the amount, plus a little
                    CELO in the same wallet for the network fee.
                  </p>
                )}

                {walletEnv && !walletEnv.hasInjectedWallet && !connectedAddress && (
                  <div className="rounded-xl border border-line bg-ivory/75 p-3.5 text-xs text-navy">
                    <p className="font-semibold">No wallet in this browser</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-slate">
                      Open this payment in your wallet app to pay. You will see
                      the same merchant, amount and recipient there.
                    </p>
                    {walletDeepLinks.length > 0 && (
                      <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                        {walletDeepLinks.map((link) => (
                          <a
                            key={link.id}
                            href={link.href}
                            rel="noreferrer"
                            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg bg-navy px-3 text-[11px] font-semibold text-ivory hover:bg-navy-elevated"
                          >
                            <TapIcon name="wallet" className="h-3.5 w-3.5 text-citron" />
                            <span>Open in {link.label}</span>
                          </a>
                        ))}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={copyPaymentLink}
                      className="mt-2 inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-line-strong bg-surface px-3 text-[11px] font-semibold text-navy hover:bg-ivory"
                    >
                      <span>
                        {copiedPaymentLink
                          ? "Payment link copied"
                          : "Copy payment link (MiniPay or another wallet)"}
                      </span>
                    </button>
                    <p className="mt-1.5 text-[10px] leading-relaxed text-slate">
                      Using MiniPay or another wallet? Paste the link into your
                      wallet&apos;s built-in browser.
                    </p>
                  </div>
                )}

                {!connectedAddress ? (
                  <button
                    type="button"
                    disabled={busy || hasUnresolvedInvoiceExecution}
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
                        <span>Connect browser wallet on Celo Mainnet</span>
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
                      disabled={
                        busy || !builtPayload.ok || hasUnresolvedInvoiceExecution
                      }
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
                            Confirm &amp; pay {invoice.amount_display}{" "}
                            {assetDisplay}
                          </span>
                          <TapIcon name="arrow-right" className="h-4 w-4" />
                        </>
                      )}
                    </button>
                  </>
                )}
              </div>
            )}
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
