import {
  CELO,
  NATIVE_TOKEN,
  accountHasKey,
  altanaErrorOf,
  createClient,
  createPrivateKeySigner,
  getKeys,
  isAltanaError,
  keyHashForSessionOrKey,
  keyIdForSessionOrKey,
  registrationValueFor,
  serializeSession,
  startOfSpendPeriod,
  type AccountKey,
  type Call,
  type CallsQuote,
  type Client,
  type ExecuteResult,
  type GrantSessionStatus,
  type RevokeSessionStatus,
  type SerializedSession,
  type Session,
  type SessionPermissions,
  type SessionQuote,
  type SessionStatusDetail,
  type Signer,
  type Wallet,
} from "@altananetwork/sdk";
import {
  createPublicClient,
  encodeFunctionData,
  formatUnits,
  getAddress,
  http,
  isAddress,
  isHex,
  keccak256,
  parseUnits,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_USDT_ADDRESS,
  type AssetSymbol,
} from "../celo/tokens.ts";
import {
  ERC20_PAYMENT_ABI,
  ZERO_ADDRESS,
  buildCheckoutPaymentPayload,
  type CheckoutTransactionPayload,
} from "../celo/verify-payment.ts";
import {
  getEffectivePaymentStatus,
  isValidPublicInvoiceId,
  normalizeTxHash,
  type PublicPaymentRequest,
} from "../payments/constants.ts";
import { TAPYETI_ALTANA_APP_CODES, TAPYETI_ALTANA_NETWORK } from "./config.ts";

/** Hard session TTL bounds: 1 minute minimum, 5 minutes default & hard maximum. */
export const ALTANA_SESSION_MIN_TTL_SEC = 60;
export const ALTANA_SESSION_DEFAULT_TTL_SEC = 5 * 60; // 5 minutes
export const ALTANA_SESSION_MAX_TTL_SEC = 5 * 60; // 5 minutes hard maximum
const MIN_REMAINING_WINDOW_SEC = 15;

/** Fixed UTC spend period used for TapYeti checkout sessions. */
export const ALTANA_SESSION_SPEND_PERIOD = "day" as const;
const UTC_DAY_SECONDS = 86_400;

/** Strict hard maximum relay fee ceilings (never bypassed or silently widened). */
export const ALTANA_MAX_CELO_FEE_LIMIT = parseUnits("0.05", 18); // 0.05 CELO
export const ALTANA_MAX_USDT_FEE_LIMIT = parseUnits("0.05", 6); // 0.05 USD₮
export const ALTANA_MAX_GRANT_CELO_FEE_LIMIT = parseUnits("0.05", 18); // 0.05 CELO
export const ALTANA_MAX_GRANT_USDT_FEE_LIMIT = parseUnits("0.05", 6); // 0.05 USD₮
export const ALTANA_FEE_QUOTE_MAX_AGE_SEC = 120; // 2 minutes
const FEE_QUOTE_FUTURE_SKEW_MS = 30_000;
const FEE_BUFFER_PERCENT = BigInt(20); // +20% gas buffer, strictly capped at hard ceiling

export const TAPYETI_ALTANA_SESSION_STORAGE_KEY = "tapyeti.altana.sessions.v1";
export const TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY =
  "tapyeti.browser-wallet.pending.v1";
const MAX_STORED_SESSION_ENTRIES = 10;
const MAX_STORED_NON_PENDING_TTL_SEC = 60 * 60; // 1 hour short-TTL pruning for non-pending entries

/**
 * Matches `@altananetwork/sdk/dist/internal/appNonceLane.js`:
 * `APP_LANE_PREFIX = 0xa17an`, `laneForKeyHash(keyHash) = (0xa17an << 176n) | (BigInt(keccak256(keyHash)) & ((1n << 176n) - 1n))`
 */
const ALTANA_APP_LANE_PREFIX = BigInt("0xa17a");
const LANE_MASK_176 = (BigInt(1) << BigInt(176)) - BigInt(1);
const NONCE_COUNTER_MASK_64 = (BigInt(1) << BigInt(64)) - BigInt(1);

const ITHACA_ACCOUNT_AUDIT_ABI = [
  {
    name: "getNonce",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "seqKey", type: "uint192" }],
    outputs: [{ type: "uint256" }],
  },
  {
    name: "spendInfos",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "keyHash", type: "bytes32" }],
    outputs: [
      {
        name: "results",
        type: "tuple[]",
        components: [
          { name: "token", type: "address" },
          { name: "period", type: "uint8" },
          { name: "limit", type: "uint256" },
          { name: "spent", type: "uint256" },
          { name: "lastUpdated", type: "uint256" },
          { name: "currentSpent", type: "uint256" },
          { name: "current", type: "uint256" },
        ],
      },
    ],
  },
] as const;

const CELO_KEYSTORE_ABI = [
  {
    name: "getKeys",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [{ type: "bytes32[]" }],
  },
] as const;

const CELO_KEYSTORE_CONTROLLER_ABI = [
  {
    name: "getRegistrationFeeInWei",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
] as const;

export type TapYetiSessionStatus =
  | "active"
  | "executing"
  | "pending_confirmation"
  | "ambiguous"
  | "reverted"
  | "executed"
  | "revoked"
  | "expired";

export type TapYetiExecutionGuardState =
  | "in_flight"
  | "pending_confirmation"
  | "ambiguous"
  | "reverted"
  | "executed";

export type TapYetiAuthorizationErrorCode =
  | "INVALID_INVOICE"
  | "INVOICE_NOT_PAYABLE"
  | "ASSET_NOT_SUPPORTED"
  | "WRONG_CHAIN"
  | "INVALID_EXPIRY"
  | "FEE_QUOTE_REQUIRED"
  | "FEE_QUOTE_INVALID"
  | "FEE_QUOTE_STALE"
  | "FEE_LIMIT_EXCEEDED"
  | "INSUFFICIENT_NATIVE_CELO"
  | "INSUFFICIENT_FUNDS"
  | "PENDING_EXECUTION_EXISTS"
  | "STORAGE_UNAVAILABLE"
  | "SESSION_MISSING"
  | "SESSION_INVALID"
  | "SESSION_EXPIRED"
  | "SESSION_REVOKED"
  | "SESSION_ALREADY_USED"
  | "SESSION_IN_FLIGHT"
  | "SESSION_PENDING_CONFIRMATION"
  | "SESSION_AMBIGUOUS"
  | "SESSION_REVERTED"
  | "INVOICE_MISMATCH"
  | "RECIPIENT_MISMATCH"
  | "TOKEN_MISMATCH"
  | "AMOUNT_MISMATCH"
  | "AMOUNT_EXCEEDED"
  | "PERMISSION_MISMATCH"
  | "UNRESTRICTED_SESSION"
  | "GRANT_FAILED"
  | "EXECUTION_FAILED"
  | "REVOKE_FAILED"
  | "USER_REJECTED";

export type FirstActionRegistrationInfo = {
  readonly requiresFirstActionRegistration: boolean;
  /** Exact native CELO value SDK sends to `KeyStoreController.initialRegisterKey` (includes 10% refundable margin). */
  readonly registrationValueAtomic: bigint;
  readonly registrationValueDisplay: string;
  readonly nativeBalanceAtomic?: bigint;
  readonly insufficientNativeCeloForRegistration: boolean;
};

export type ValidatedRelayFeeQuote = {
  readonly feeToken: Address;
  readonly feeTokenSymbol: "CELO" | "USD₮";
  readonly feeTokenDecimals: 18 | 6;
  readonly quotedFeeAtomic: bigint;
  readonly maxFeeAllowanceAtomic: bigint;
  /** Rounded UP so displayed maximum cap NEVER understates actual on-chain cap. */
  readonly maxFeeAllowanceDisplay: string;
  readonly hardCapAtomic: bigint;
  readonly quotedAtMs: number;
  /** True when the relay fee token differs from the payment asset (separate spend cap). */
  readonly separateFeeToken: boolean;
  /** Grant-session admin transaction fee estimated via `client.quoteGrantSession`. */
  readonly grantFeeAtomic?: bigint;
  readonly grantFeeToken?: Address;
  readonly grantFeeTokenSymbol?: "CELO" | "USD₮";
  readonly grantFeeDisplay?: string;
  /** True when the wallet has never registered in Celo KeyStore and first admin action prepends `initialRegisterKey`. */
  readonly requiresFirstActionRegistration: boolean;
  readonly registrationValueAtomic?: bigint;
  readonly registrationValueDisplay?: string;
  readonly nativeCeloRequiredForGrantAtomic?: bigint;
  readonly nativeCeloBalanceAtomic?: bigint;
  readonly insufficientNativeCeloForSetup: boolean;
  readonly grantBalancesSufficient: boolean;
  readonly grantInsufficientReason?: string;
  /** True when pre-grant quote came from admin `quoteExecute` (always re-quoted with granted session before execute). */
  readonly preGrantEstimate: boolean;
};

export type PreparedTapYetiSessionGrant = {
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly invoicePublicId: string;
  readonly merchantName: string;
  readonly recipientAddress: Address;
  readonly assetSymbol: AssetSymbol;
  readonly tokenAddress: Address | null;
  readonly amountAtomic: bigint;
  readonly amountDisplay: string;
  readonly feeQuote: ValidatedRelayFeeQuote;
  readonly permissions: SessionPermissions;
  readonly expiry: number;
  readonly durationSec: number;
  readonly utcPeriodBoundaryCapSec: number;
};

export type TapYetiPaymentSession = {
  readonly session: Session;
  readonly walletAddress: Address;
  readonly keyHash: Hex;
  readonly keyId: Hex;
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly invoicePublicId: string;
  readonly merchantName: string;
  readonly recipientAddress: Address;
  readonly assetSymbol: AssetSymbol;
  readonly tokenAddress: Address | null;
  readonly amountAtomic: bigint;
  readonly amountDisplay: string;
  readonly feeToken: Address;
  readonly feeTokenSymbol: "CELO" | "USD₮";
  readonly feeTokenDecimals: 18 | 6;
  readonly maxFeeAllowanceAtomic: bigint;
  readonly maxFeeAllowanceDisplay: string;
  readonly separateFeeToken: boolean;
  readonly grantedAtSec: number;
  readonly expiresAtSec: number;
  readonly grantTxHash?: Hex;
  readonly status: TapYetiSessionStatus;
  /** True when the session key has been revoked on-chain, even if an earlier submission still needs reconciliation. */
  readonly keyRevoked?: boolean;
  readonly pendingCallsId?: Hex;
  readonly revertedTxHash?: Hex;
  readonly executedAtSec?: number;
  readonly executedTxHash?: Hex;
  readonly revokedAtSec?: number;
  readonly revokeTxHash?: Hex;
};

/**
 * Secret-free metadata safe to store in same-origin `localStorage` solely for
 * same-browser cross-tab/post-refresh session discovery, pending/ambiguous
 * reconciliation, and on-chain revocation.
 * NEVER contains private keys, signers, or passkey credentials, and is NEVER
 * treated as proof of on-chain authorization.
 *
 * Scope: same-origin tabs/windows in the same browser profile (not cross-device).
 */
export type StoredTapYetiSessionMetadata = {
  readonly version: 1;
  readonly walletAddress: Address;
  readonly publicKey: Hex;
  readonly keyHash: Hex;
  readonly keyId: Hex;
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly invoicePublicId: string;
  readonly merchantName: string;
  readonly recipientAddress: Address;
  readonly assetSymbol: AssetSymbol;
  readonly tokenAddress: Address | null;
  readonly amountAtomic: string;
  readonly amountDisplay: string;
  readonly feeToken: Address;
  readonly maxFeeAllowanceAtomic: string;
  readonly grantedAtSec: number;
  readonly expiresAtSec: number;
  readonly executionState?: "active" | "pending_confirmation" | "ambiguous" | "reverted";
  readonly keyRevoked?: boolean;
  readonly grantTxHash?: Hex;
  readonly pendingCallsId?: Hex;
  readonly revertedTxHash?: Hex;
  readonly serializedSession: SerializedSession;
};

export type BrowserWalletExecutionState =
  | "pending_submission"
  | "submitted"
  | "ambiguous";

/**
 * Secret-free pending payment record for direct Browser Wallet checkout, stored
 * in same-origin `localStorage` BEFORE initiating wallet signing/broadcast and
 * updated immediately once a transaction hash is returned.
 *
 * Scope: same-origin tabs/windows in the same browser profile (not cross-device).
 */
export type StoredBrowserWalletPendingPayment = {
  readonly version: 1;
  readonly attemptId: string;
  readonly walletAddress: Address;
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly invoicePublicId: string;
  readonly merchantName: string;
  readonly recipientAddress: Address;
  readonly assetSymbol: AssetSymbol;
  readonly tokenAddress: Address | null;
  readonly amountAtomic: string;
  readonly amountDisplay: string;
  readonly state: BrowserWalletExecutionState;
  readonly startedAtSec: number;
  readonly updatedAtSec: number;
  readonly txHash?: Hex;
};

export type BrowserWalletExecutionOutcome =
  | {
      readonly ok: true;
      readonly outcome: "submitted";
      readonly txHash: Hex;
      readonly record: StoredBrowserWalletPendingPayment;
    }
  | {
      readonly ok: true;
      readonly outcome: "ambiguous";
      readonly record: StoredBrowserWalletPendingPayment;
      readonly error: string;
    }
  | {
      readonly ok: false;
      readonly code: TapYetiAuthorizationErrorCode;
      readonly error: string;
    };

export type BrowserWalletReconciliationOutcome =
  | {
      readonly status: "settled";
      readonly invoice: PublicPaymentRequest;
      readonly txHash: Hex;
    }
  | {
      readonly status: "already_settled";
      readonly invoice: PublicPaymentRequest;
      readonly txHash?: Hex;
    }
  | {
      readonly status: "pending";
      readonly txHash: Hex;
    }
  | {
      readonly status: "reverted_no_transfer";
      readonly txHash: Hex;
      readonly canRetryPayment: true;
      readonly error: string;
    }
  | {
      readonly status: "ambiguous";
      readonly txHash?: Hex;
      readonly error: string;
    };

export type RecoveredOnchainSession = {
  readonly walletAddress: Address;
  readonly keyHash: Hex;
  readonly publicKey: Hex;
  readonly expiry: number;
  readonly keyType: number;
  /** Always false: ephemeral private key is never persisted across page reloads. */
  readonly canExecute: false;
  /** True when a full 65-byte uncompressed secp256k1 public key is available for SDK revokeSession. */
  readonly canRevokeWithSdk: boolean;
  readonly metadata: StoredTapYetiSessionMetadata | null;
};

export type TapYetiSafeSessionExport = {
  readonly serializedSession: SerializedSession;
  readonly keyHash: Hex;
  readonly keyId: Hex;
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly invoicePublicId: string;
  readonly merchantName: string;
  readonly recipientAddress: Address;
  readonly assetSymbol: AssetSymbol;
  readonly tokenAddress: Address | null;
  readonly amountAtomic: string;
  readonly amountDisplay: string;
  readonly feeToken: Address;
  readonly maxFeeAllowanceAtomic: string;
  readonly status: TapYetiSessionStatus;
  readonly keyRevoked?: boolean;
  readonly grantedAtSec: number;
  readonly expiresAtSec: number;
  readonly grantTxHash?: Hex;
  readonly pendingCallsId?: Hex;
  readonly revertedTxHash?: Hex;
  readonly executedTxHash?: Hex;
  readonly revokeTxHash?: Hex;
};

export type ValidationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: TapYetiAuthorizationErrorCode;
      readonly error: string;
    };

export type AltanaClientLike = Pick<
  Client,
  "grantSession" | "execute" | "revokeSession" | "quoteExecute"
> &
  Partial<Pick<Client, "quoteGrantSession">>;

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type StoredRecordsReadResult<T> =
  | { readonly ok: true; readonly records: readonly T[] }
  | { readonly ok: false; readonly error: string };

export type PaymentStorageIntegrityCheck =
  | {
      readonly ok: true;
      readonly altanaSessions: readonly StoredTapYetiSessionMetadata[];
      readonly browserWalletPayments: readonly StoredBrowserWalletPendingPayment[];
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type SessionOnchainExecutionEvidence = {
  readonly keyStillAuthorized: boolean;
  /** Lower 64-bit counter on the session key's app nonce lane (`getNonce(laneForKeyHash(keyHash))`). */
  readonly laneNonceCounter: bigint;
  /** Sum of `spent` and `currentSpent` across all `spendInfos(keyHash)` entries on-chain. */
  readonly totalOnchainSpent: bigint;
};

export type BackendInvoiceStatusCheck =
  | {
      readonly ok: true;
      readonly invoice: PublicPaymentRequest;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

/**
 * Module-level in-flight / pending / ambiguous / reverted / consumed guard keyed
 * by normalized `keyHash`. Prevents concurrent or blind repeated `client.execute`
 * submissions for the same session key even if callers hold stale object references.
 */
const sessionExecutionGuards = new Map<string, TapYetiExecutionGuardState>();

/**
 * Returns true if the invoice asset is currently supported by Altana Passkey Session
 * checkout AND backend smart-account settlement verification.
 *
 * Currently USD₮ ONLY: TapYeti's backend `/api/payments/verify` verifies smart-account
 * relayed USD₮ transfers via official ERC-20 `Transfer` logs, whereas native CELO
 * verification inspects top-level `tx.to`/`tx.value` (direct Browser Wallet EOA path).
 */
export function isAssetSupportedForAltanaSession(
  assetSymbol: AssetSymbol
): boolean {
  return assetSymbol === "USDT";
}

/**
 * Module-level pending-invoice guard keyed globally by `invoicePublicId` ->
 * set of unresolved execution lock IDs (Altana `keyHash` or Browser Wallet
 * `attemptId`) across ALL connected wallets and payment methods.
 */
const pendingInvoiceLocks = new Map<string, Set<string>>();

function addModulePendingInvoiceLock(
  _walletAddress: Address,
  invoicePublicId: string,
  lockId: string
): void {
  let set = pendingInvoiceLocks.get(invoicePublicId);
  if (!set) {
    set = new Set<string>();
    pendingInvoiceLocks.set(invoicePublicId, set);
  }
  set.add(lockId.toLowerCase());
}

function clearModulePendingInvoiceLock(
  _walletAddress: Address,
  invoicePublicId: string,
  lockId: string
): void {
  const set = pendingInvoiceLocks.get(invoicePublicId);
  if (!set) return;
  set.delete(lockId.toLowerCase());
  if (set.size === 0) {
    pendingInvoiceLocks.delete(invoicePublicId);
  }
}

export function hasModulePendingInvoiceLock(
  invoicePublicId: string,
  excludeLockId?: string
): boolean {
  if (!isValidPublicInvoiceId(invoicePublicId)) {
    return false;
  }
  const set = pendingInvoiceLocks.get(invoicePublicId);
  if (!set || set.size === 0) {
    return false;
  }
  if (!excludeLockId) {
    return true;
  }
  const excluded = excludeLockId.toLowerCase();
  for (const lockId of set) {
    if (lockId !== excluded) {
      return true;
    }
  }
  return false;
}

export type WebLockManagerLike = {
  request<T>(
    name: string,
    options: {
      readonly mode?: "exclusive" | "shared";
      readonly ifAvailable?: boolean;
    },
    callback: (lock: { readonly name: string } | null) => Promise<T> | T
  ): Promise<T>;
};

const STORAGE_PROBE_KEY = "__tapyeti_storage_probe__";

/**
 * Verifies that a `StorageLike` instance (expected to be same-origin
 * `localStorage`) supports read/write/remove round-trips without throwing.
 */
export function isWritableStorage(
  storage: StorageLike | null | undefined
): storage is StorageLike {
  if (
    !storage ||
    typeof storage.getItem !== "function" ||
    typeof storage.setItem !== "function" ||
    typeof storage.removeItem !== "function"
  ) {
    return false;
  }
  const probeValue = "1";
  try {
    storage.setItem(STORAGE_PROBE_KEY, probeValue);
    const readBack = storage.getItem(STORAGE_PROBE_KEY);
    storage.removeItem(STORAGE_PROBE_KEY);
    return readBack === probeValue;
  } catch {
    return false;
  }
}

/**
 * Acquires an exclusive same-browser cross-tab invoice coordination lock before
 * submitting ANY payment (Altana session OR Browser Wallet) for `invoicePublicId`.
 *
 * Security invariants (Batch 4K):
 * 1. Requires BOTH the browser Web Locks API (`navigator.locks.request(..., { mode: "exclusive", ifAvailable: true })`)
 *    AND working same-origin `localStorage`.
 * 2. Never falls back to an unsafe check-then-set storage lease or `sessionStorage`.
 * 3. Fails closed (`{ acquired: false, reason: "unavailable" }`) whenever either
 *    Web Locks or writable `localStorage` is unavailable.
 * 4. Propagates errors thrown inside `run()` while Web Locks automatically releases
 *    the lock when the callback settles.
 *
 * Architectural limitation: browser coordination primitives (`navigator.locks` +
 * `localStorage`) coordinate only same-origin tabs/windows within the same browser
 * profile — they do NOT provide cross-device protection.
 */
export async function withCrossTabInvoiceLock<T>(params: {
  readonly invoicePublicId: string;
  readonly storage?: StorageLike | null;
  readonly webLocks?: WebLockManagerLike | null;
  readonly run: () => Promise<T>;
}): Promise<
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false; readonly reason: "busy" | "unavailable" }
> {
  if (!isValidPublicInvoiceId(params.invoicePublicId)) {
    return { acquired: false, reason: "unavailable" };
  }

  const webLocks: WebLockManagerLike | undefined =
    params.webLocks !== undefined
      ? (params.webLocks ?? undefined)
      : typeof navigator !== "undefined" &&
          navigator.locks &&
          typeof navigator.locks.request === "function"
        ? (navigator.locks as unknown as WebLockManagerLike)
        : undefined;

  const storage: StorageLike | null =
    params.storage !== undefined
      ? params.storage
      : getSafeSharedSessionStorage();

  if (!webLocks || !isWritableStorage(storage)) {
    return { acquired: false, reason: "unavailable" };
  }

  const lockName = `tapyeti.invoice.exec.${params.invoicePublicId}`;
  let callbackEntered = false;

  try {
    return await webLocks.request(
      lockName,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) {
          return { acquired: false as const, reason: "busy" as const };
        }
        callbackEntered = true;
        const value = await params.run();
        return { acquired: true as const, value };
      }
    );
  } catch (err) {
    if (!callbackEntered) {
      // Web Locks API itself rejected before entering callback (e.g. SecurityError)
      return { acquired: false, reason: "unavailable" };
    }
    throw err;
  }
}

export function resetSessionExecutionGuardsForTests(): void {
  sessionExecutionGuards.clear();
  pendingInvoiceLocks.clear();
}

export function getSessionExecutionGuardState(
  keyHash: Hex
): TapYetiExecutionGuardState | undefined {
  return sessionExecutionGuards.get(keyHash.toLowerCase());
}

/**
 * Returns working same-origin `localStorage` for same-browser cross-tab
 * pending-execution coordination. NEVER falls back to `sessionStorage` (which is
 * tab-isolated and cannot coordinate across tabs). Returns `null` if `localStorage`
 * is missing, blocked, or fails a write/read/remove probe so callers fail closed.
 *
 * Strictly used for secret-free metadata only. Same-browser profile only (not cross-device).
 */
export function getSafeSharedSessionStorage(
  windowLike?: {
    readonly localStorage?: StorageLike | null;
    readonly sessionStorage?: StorageLike | null;
  } | null
): StorageLike | null {
  const target =
    windowLike !== undefined
      ? windowLike
      : typeof window !== "undefined"
        ? window
        : null;
  if (!target) {
    return null;
  }
  try {
    const store = target.localStorage ?? null;
    if (!isWritableStorage(store)) {
      return null;
    }
    return store;
  } catch {
    return null;
  }
}

/**
 * Derives the exact 192-bit app nonce lane `seqKey` that `@altananetwork/sdk`
 * uses for `execute(session, ...)` (`appNonceLane.js:57-60`).
 */
export function computeAltanaAppNonceLane(keyHash: Hex): bigint {
  const hashed = BigInt(keccak256(keyHash));
  return (ALTANA_APP_LANE_PREFIX << BigInt(176)) | (hashed & LANE_MASK_176);
}

/**
 * Creates TapYeti's Celo Mainnet Altana client with ERC-8004 auto-registration
 * explicitly disabled (`agentIdentity: false`) so customer wallet creation and
 * scoped checkout sessions never trigger unintended identity mints.
 */
export function createTapYetiAltanaClient(): Client {
  return createClient({
    chains: [TAPYETI_ALTANA_NETWORK],
    defaultChainId: CELO_MAINNET_CHAIN_ID,
    appCode: TAPYETI_ALTANA_APP_CODES,
    agentIdentity: false,
  });
}

export function createCeloReadPublicClient(): PublicClient {
  return createPublicClient({
    chain: CELO.chain,
    transport: http(CELO.publicRpcUrl),
  });
}

function normalizeTokenAddress(token: Address | undefined): Address {
  if (!token) {
    return NATIVE_TOKEN;
  }
  return getAddress(token);
}

/**
 * Computes the last valid Unix second inside the current UTC spend period
 * (`startOfSpendPeriod(nowSec, "day") + 86400 - 1`, i.e., `23:59:59 UTC`) so a
 * session can NEVER span a UTC midnight spend-counter reset.
 */
export function computeUtcSpendPeriodBoundaryCapSec(
  nowSec: number,
  period: typeof ALTANA_SESSION_SPEND_PERIOD = ALTANA_SESSION_SPEND_PERIOD
): number {
  const periodStartSec = startOfSpendPeriod(nowSec, period);
  return periodStartSec + UTC_DAY_SECONDS - 1;
}

function getHardFeeCap(feeToken: Address): {
  readonly hardCapAtomic: bigint;
  readonly grantHardCapAtomic: bigint;
  readonly symbol: "CELO" | "USD₮";
  readonly decimals: 18 | 6;
} | null {
  const normalized = getAddress(feeToken);
  if (normalized === NATIVE_TOKEN) {
    return {
      hardCapAtomic: ALTANA_MAX_CELO_FEE_LIMIT,
      grantHardCapAtomic: ALTANA_MAX_GRANT_CELO_FEE_LIMIT,
      symbol: "CELO",
      decimals: 18,
    };
  }
  if (normalized === CELO_MAINNET_USDT_ADDRESS) {
    return {
      hardCapAtomic: ALTANA_MAX_USDT_FEE_LIMIT,
      grantHardCapAtomic: ALTANA_MAX_GRANT_USDT_FEE_LIMIT,
      symbol: "USD₮",
      decimals: 6,
    };
  }
  return null;
}

/**
 * Formats a maximum fee or required native setup cost using pure `BigInt`
 * ceiling rounding to 6 decimal places so the disclosed display amount can
 * NEVER understate the actual on-chain cap (and never floors a positive wei
 * cap to `"0"`).
 */
export function formatMaxFeeCeilingDisplay(
  amount: bigint,
  decimals: 18 | 6,
  displayDecimals = 6
): string {
  if (amount <= BigInt(0)) {
    return "0";
  }

  let scaled = amount;
  let effectiveDecimals = decimals;

  if (decimals > displayDecimals) {
    const shift = BigInt(10) ** BigInt(decimals - displayDecimals);
    // Strict ceiling division: guarantees displayed value >= exact value
    scaled = (amount + shift - BigInt(1)) / shift;
    effectiveDecimals = displayDecimals as 6;
  }

  const raw = formatUnits(scaled, effectiveDecimals);
  const [whole, frac = ""] = raw.split(".");
  const trimmedFrac = frac.replace(/0+$/, "");
  return trimmedFrac ? `${whole}.${trimmedFrac}` : whole;
}

/**
 * Reads Celo Mainnet KeyStore state for a wallet to determine whether its first
 * admin action (`grantSession`) will prepend `KeyStoreController.initialRegisterKey`
 * and require native CELO (`registrationValueFor(fee)`, including 10% refundable
 * oracle-drift margin).
 */
export async function inspectCeloFirstActionRegistration(params: {
  readonly walletAddress: Address;
  readonly nativeBalanceAtomic?: bigint;
  readonly publicClient?: PublicClient;
  readonly readKeyStoreState?: (walletAddress: Address) => Promise<{
    readonly activeKeyIds: readonly Hex[];
    readonly registrationFeeWei: bigint;
    readonly nativeBalanceAtomic: bigint;
  }>;
}): Promise<FirstActionRegistrationInfo> {
  const walletAddress = getAddress(params.walletAddress);

  if (params.readKeyStoreState) {
    const state = await params.readKeyStoreState(walletAddress);
    const requiresFirstActionRegistration = state.activeKeyIds.length === 0;
    const registrationValueAtomic = requiresFirstActionRegistration
      ? registrationValueFor(state.registrationFeeWei)
      : BigInt(0);
    const nativeBalanceAtomic =
      params.nativeBalanceAtomic ?? state.nativeBalanceAtomic;

    return {
      requiresFirstActionRegistration,
      registrationValueAtomic,
      registrationValueDisplay: formatMaxFeeCeilingDisplay(
        registrationValueAtomic,
        18
      ),
      nativeBalanceAtomic,
      insufficientNativeCeloForRegistration:
        requiresFirstActionRegistration &&
        nativeBalanceAtomic < registrationValueAtomic,
    };
  }

  const publicClient = params.publicClient ?? createCeloReadPublicClient();
  const [activeKeyIds, registrationFeeWei, queriedNativeBalance] =
    await Promise.all([
      publicClient.readContract({
        address: CELO.keyStore,
        abi: CELO_KEYSTORE_ABI,
        functionName: "getKeys",
        args: [walletAddress],
      }),
      publicClient.readContract({
        address: CELO.keyStoreController,
        abi: CELO_KEYSTORE_CONTROLLER_ABI,
        functionName: "getRegistrationFeeInWei",
      }),
      params.nativeBalanceAtomic !== undefined
        ? Promise.resolve(params.nativeBalanceAtomic)
        : publicClient.getBalance({ address: walletAddress }),
    ]);

  const requiresFirstActionRegistration = activeKeyIds.length === 0;
  const registrationValueAtomic = requiresFirstActionRegistration
    ? registrationValueFor(registrationFeeWei)
    : BigInt(0);

  return {
    requiresFirstActionRegistration,
    registrationValueAtomic,
    registrationValueDisplay: formatMaxFeeCeilingDisplay(
      registrationValueAtomic,
      18
    ),
    nativeBalanceAtomic: queriedNativeBalance,
    insufficientNativeCeloForRegistration:
      requiresFirstActionRegistration &&
      queriedNativeBalance < registrationValueAtomic,
  };
}

/**
 * Validates a relay `CallsQuote` against TapYeti's strict fee policy:
 * - Rejects missing, malformed, zero/negative, stale, wrong-token, or excessive quotes.
 * - Rejects excessive grant fees above `ALTANA_MAX_GRANT_CELO_FEE_LIMIT` / `ALTANA_MAX_GRANT_USDT_FEE_LIMIT`.
 * - Adds a bounded +20% gas-volatility margin using pure `BigInt` ceiling arithmetic,
 *   strictly capped at the hard ceiling (`0.05 CELO` or `0.05 USD₮`).
 * - Formats displayed max cap using ceiling rounding so it never understates the cap.
 */
export function validateRelayFeeQuote(params: {
  readonly quote: Pick<CallsQuote, "fee" | "feeToken"> | null | undefined;
  readonly assetSymbol: AssetSymbol;
  readonly expectedFeeToken?: Address;
  readonly quotedAtMs: number;
  readonly nowMs?: number;
  readonly grantFeeAtomic?: bigint;
  readonly grantFeeToken?: Address;
  readonly grantFeeTokenSymbol?: "CELO" | "USD₮";
  readonly grantFeeDisplay?: string;
  readonly requiresFirstActionRegistration?: boolean;
  readonly registrationValueAtomic?: bigint;
  readonly registrationValueDisplay?: string;
  readonly nativeCeloRequiredForGrantAtomic?: bigint;
  readonly nativeCeloBalanceAtomic?: bigint;
  readonly insufficientNativeCeloForSetup?: boolean;
  readonly grantBalancesSufficient?: boolean;
  readonly grantInsufficientReason?: string;
  readonly preGrantEstimate?: boolean;
}): ValidationOutcome<ValidatedRelayFeeQuote> {
  const nowMs = params.nowMs ?? Date.now();
  const { quote } = params;

  if (!quote || typeof quote !== "object") {
    return {
      ok: false,
      code: "FEE_QUOTE_REQUIRED",
      error: "A verified relay fee quote is required before authorizing a session.",
    };
  }

  if (
    !Number.isFinite(params.quotedAtMs) ||
    params.quotedAtMs <= 0 ||
    params.quotedAtMs > nowMs + FEE_QUOTE_FUTURE_SKEW_MS
  ) {
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: "Relay fee quote timestamp is invalid.",
    };
  }

  if (nowMs - params.quotedAtMs > ALTANA_FEE_QUOTE_MAX_AGE_SEC * 1000) {
    return {
      ok: false,
      code: "FEE_QUOTE_STALE",
      error: "Relay fee quote has expired. Refresh the fee quote before authorizing.",
    };
  }

  if (typeof quote.fee !== "bigint" || quote.fee <= BigInt(0)) {
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: "Relay returned a missing or non-positive execution fee quote.",
    };
  }

  if (!quote.feeToken || !isAddress(quote.feeToken)) {
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: "Relay fee quote did not specify a valid fee token address.",
    };
  }

  const feeToken = getAddress(quote.feeToken);
  if (
    params.expectedFeeToken &&
    getAddress(params.expectedFeeToken) !== feeToken
  ) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Relay fee quote token did not match the requested fee token.",
    };
  }

  const tokenMeta = getHardFeeCap(feeToken);
  if (!tokenMeta) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Relay fee token must be native CELO or official Celo Mainnet USD₮.",
    };
  }

  // Native CELO sessions only pay fees in native CELO to avoid extra token caps
  if (params.assetSymbol === "CELO" && feeToken !== NATIVE_TOKEN) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Native CELO checkout sessions must pay relay fees in native CELO.",
    };
  }

  if (quote.fee > tokenMeta.hardCapAtomic) {
    return {
      ok: false,
      code: "FEE_LIMIT_EXCEEDED",
      error: `Quoted relay fee (${formatMaxFeeCeilingDisplay(quote.fee, tokenMeta.decimals)} ${tokenMeta.symbol}) exceeds TapYeti's strict maximum fee cap (${formatMaxFeeCeilingDisplay(tokenMeta.hardCapAtomic, tokenMeta.decimals)} ${tokenMeta.symbol}).`,
    };
  }

  // Enforce explicit maximum grant-fee ceiling whenever a grant fee was quoted
  if (params.grantFeeAtomic !== undefined) {
    const grantTokenMeta = params.grantFeeToken
      ? getHardFeeCap(params.grantFeeToken)
      : tokenMeta;
    if (
      !grantTokenMeta ||
      typeof params.grantFeeAtomic !== "bigint" ||
      params.grantFeeAtomic <= BigInt(0)
    ) {
      return {
        ok: false,
        code: "FEE_QUOTE_INVALID",
        error: "Session grant fee quote is invalid or uses an unsupported token.",
      };
    }
    if (params.grantFeeAtomic > grantTokenMeta.grantHardCapAtomic) {
      return {
        ok: false,
        code: "FEE_LIMIT_EXCEEDED",
        error: `Quoted session grant relay fee (${formatMaxFeeCeilingDisplay(params.grantFeeAtomic, grantTokenMeta.decimals)} ${grantTokenMeta.symbol}) exceeds TapYeti's strict maximum grant fee cap (${formatMaxFeeCeilingDisplay(grantTokenMeta.grantHardCapAtomic, grantTokenMeta.decimals)} ${grantTokenMeta.symbol}).`,
      };
    }
  }

  const bufferedFee =
    quote.fee +
    (quote.fee * FEE_BUFFER_PERCENT + BigInt(99)) / BigInt(100);
  const maxFeeAllowanceAtomic =
    bufferedFee > tokenMeta.hardCapAtomic
      ? tokenMeta.hardCapAtomic
      : bufferedFee;

  const paymentToken =
    params.assetSymbol === "USDT" ? CELO_MAINNET_USDT_ADDRESS : NATIVE_TOKEN;
  const separateFeeToken = feeToken !== paymentToken;

  return {
    ok: true,
    value: {
      feeToken,
      feeTokenSymbol: tokenMeta.symbol,
      feeTokenDecimals: tokenMeta.decimals,
      quotedFeeAtomic: quote.fee,
      maxFeeAllowanceAtomic,
      maxFeeAllowanceDisplay: formatMaxFeeCeilingDisplay(
        maxFeeAllowanceAtomic,
        tokenMeta.decimals
      ),
      hardCapAtomic: tokenMeta.hardCapAtomic,
      quotedAtMs: params.quotedAtMs,
      separateFeeToken,
      ...(params.grantFeeAtomic !== undefined
        ? { grantFeeAtomic: params.grantFeeAtomic }
        : {}),
      ...(params.grantFeeToken ? { grantFeeToken: params.grantFeeToken } : {}),
      ...(params.grantFeeTokenSymbol
        ? { grantFeeTokenSymbol: params.grantFeeTokenSymbol }
        : {}),
      ...(params.grantFeeDisplay
        ? { grantFeeDisplay: params.grantFeeDisplay }
        : {}),
      requiresFirstActionRegistration: Boolean(
        params.requiresFirstActionRegistration
      ),
      ...(params.registrationValueAtomic !== undefined
        ? { registrationValueAtomic: params.registrationValueAtomic }
        : {}),
      ...(params.registrationValueDisplay
        ? { registrationValueDisplay: params.registrationValueDisplay }
        : {}),
      ...(params.nativeCeloRequiredForGrantAtomic !== undefined
        ? {
            nativeCeloRequiredForGrantAtomic:
              params.nativeCeloRequiredForGrantAtomic,
          }
        : {}),
      ...(params.nativeCeloBalanceAtomic !== undefined
        ? { nativeCeloBalanceAtomic: params.nativeCeloBalanceAtomic }
        : {}),
      insufficientNativeCeloForSetup: Boolean(
        params.insufficientNativeCeloForSetup
      ),
      grantBalancesSufficient: params.grantBalancesSufficient ?? true,
      ...(params.grantInsufficientReason
        ? { grantInsufficientReason: params.grantInsufficientReason }
        : {}),
      preGrantEstimate: params.preGrantEstimate ?? true,
    },
  };
}

function summarizeGrantSessionQuote(
  sessionQuote: SessionQuote,
  fallbackRegistration: FirstActionRegistrationInfo | null
):
  | {
      readonly ok: true;
      readonly grantFeeAtomic: bigint;
      readonly grantFeeToken: Address;
      readonly grantFeeTokenSymbol: "CELO" | "USD₮";
      readonly grantFeeDisplay: string;
      readonly requiresFirstActionRegistration: boolean;
      readonly registrationValueAtomic?: bigint;
      readonly registrationValueDisplay?: string;
      readonly nativeCeloRequiredForGrantAtomic?: bigint;
      readonly nativeCeloBalanceAtomic?: bigint;
      readonly insufficientNativeCeloForSetup: false;
      readonly grantBalancesSufficient: true;
    }
  | {
      readonly ok: false;
      readonly code: TapYetiAuthorizationErrorCode;
      readonly error: string;
    } {
  if (!sessionQuote || !Array.isArray(sessionQuote.lines)) {
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: "Relay returned a malformed session grant quote.",
    };
  }

  const accountLine = sessionQuote.lines.find(
    (line) =>
      line.chainId === CELO_MAINNET_CHAIN_ID && line.kind === "account"
  );

  const lineHasRegValue = (accountLine?.value ?? BigInt(0)) > BigInt(0);
  const requiresFirstActionRegistration =
    lineHasRegValue ||
    Boolean(fallbackRegistration?.requiresFirstActionRegistration);
  const registrationValueAtomic = lineHasRegValue
    ? accountLine!.value
    : fallbackRegistration?.requiresFirstActionRegistration
      ? fallbackRegistration.registrationValueAtomic
      : BigInt(0);
  const registrationValueDisplay =
    registrationValueAtomic > BigInt(0)
      ? formatMaxFeeCeilingDisplay(registrationValueAtomic, 18)
      : undefined;

  const nativeBalanceRow = (sessionQuote.balances ?? []).find(
    (b) =>
      b.chainId === CELO_MAINNET_CHAIN_ID &&
      b.token.toLowerCase() === NATIVE_TOKEN.toLowerCase()
  );

  const nativeCeloBalanceAtomic =
    nativeBalanceRow?.balance ?? fallbackRegistration?.nativeBalanceAtomic;
  const nativeCeloRequiredForGrantAtomic =
    nativeBalanceRow?.needed ??
    (requiresFirstActionRegistration ? registrationValueAtomic : undefined);

  const insufficientNativeCeloForSetup = Boolean(
    (requiresFirstActionRegistration &&
      nativeCeloBalanceAtomic !== undefined &&
      nativeCeloRequiredForGrantAtomic !== undefined &&
      nativeCeloBalanceAtomic < nativeCeloRequiredForGrantAtomic) ||
      fallbackRegistration?.insufficientNativeCeloForRegistration ||
      (nativeBalanceRow &&
        !nativeBalanceRow.sufficient &&
        requiresFirstActionRegistration)
  );

  if (insufficientNativeCeloForSetup) {
    const needText = nativeCeloRequiredForGrantAtomic
      ? formatMaxFeeCeilingDisplay(nativeCeloRequiredForGrantAtomic, 18)
      : registrationValueDisplay ?? "native CELO";
    const haveText =
      nativeCeloBalanceAtomic !== undefined
        ? formatMaxFeeCeilingDisplay(nativeCeloBalanceAtomic, 18)
        : "0";
    return {
      ok: false,
      code: "INSUFFICIENT_NATIVE_CELO",
      error: `First-time Altana wallet setup on Celo Mainnet requires at least ${needText} CELO for KeyStore root registration (10% margin refunded on-chain; wallet holds ${haveText} CELO). Fund native CELO before authorizing a session.`,
    };
  }

  // Immediately fail closed with structured INSUFFICIENT_FUNDS if any balance row is insufficient
  // so subsequent quoteExecute calls never overwrite this clear diagnosis!
  const shortRow = (sessionQuote.balances ?? []).find((b) => !b.sufficient);
  if (shortRow) {
    const decimals = shortRow.decimals === 6 ? 6 : 18;
    const needDisp = formatMaxFeeCeilingDisplay(shortRow.needed, decimals);
    const haveDisp = formatMaxFeeCeilingDisplay(shortRow.balance, decimals);
    const sym = shortRow.symbol || (decimals === 6 ? "USD₮" : "CELO");
    return {
      ok: false,
      code: "INSUFFICIENT_FUNDS",
      error:
        shortRow.reason ??
        `Wallet needs at least ${needDisp} ${sym} to authorize this session on Celo Mainnet (holds ${haveDisp} ${sym}).`,
    };
  }

  if (
    !sessionQuote.complete ||
    !accountLine ||
    typeof accountLine.fee !== "bigint" ||
    accountLine.fee <= BigInt(0)
  ) {
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error:
        accountLine?.reason ??
        "Could not obtain a complete Altana session grant fee quote on Celo Mainnet.",
    };
  }

  if (!accountLine.feeToken || !isAddress(accountLine.feeToken)) {
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: "Session grant quote did not specify a valid fee token address.",
    };
  }

  const grantFeeToken = getAddress(accountLine.feeToken);
  const grantTokenMeta = getHardFeeCap(grantFeeToken);
  if (!grantTokenMeta) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Session grant fee token must be native CELO or official Celo Mainnet USD₮.",
    };
  }

  if (accountLine.fee > grantTokenMeta.grantHardCapAtomic) {
    return {
      ok: false,
      code: "FEE_LIMIT_EXCEEDED",
      error: `Quoted session grant relay fee (${formatMaxFeeCeilingDisplay(accountLine.fee, grantTokenMeta.decimals)} ${grantTokenMeta.symbol}) exceeds TapYeti's strict maximum grant fee cap (${formatMaxFeeCeilingDisplay(grantTokenMeta.grantHardCapAtomic, grantTokenMeta.decimals)} ${grantTokenMeta.symbol}).`,
    };
  }

  return {
    ok: true,
    grantFeeAtomic: accountLine.fee,
    grantFeeToken,
    grantFeeTokenSymbol: grantTokenMeta.symbol,
    grantFeeDisplay: formatMaxFeeCeilingDisplay(
      accountLine.fee,
      grantTokenMeta.decimals
    ),
    requiresFirstActionRegistration,
    ...(registrationValueAtomic > BigInt(0)
      ? { registrationValueAtomic, registrationValueDisplay }
      : {}),
    ...(nativeCeloRequiredForGrantAtomic !== undefined
      ? { nativeCeloRequiredForGrantAtomic }
      : {}),
    ...(nativeCeloBalanceAtomic !== undefined
      ? { nativeCeloBalanceAtomic }
      : {}),
    insufficientNativeCeloForSetup: false,
    grantBalancesSufficient: true,
  };
}

/**
 * Fetches live, non-mutating fee quotes BEFORE customer authorization (nothing is
 * signed; no passkey prompt):
 * 1. Inspects Celo Mainnet KeyStore to detect first-action root registration &
 *    native CELO balance requirements BEFORE prompting the customer.
 * 2. Calls `client.quoteGrantSession` (when supported) to enforce balance
 *    sufficiency (`INSUFFICIENT_FUNDS` / `INSUFFICIENT_NATIVE_CELO` short-circuit)
 *    and explicit grant-fee ceiling (`ALTANA_MAX_GRANT_*_FEE_LIMIT`).
 * 3. Calls `client.quoteExecute` to obtain a bounded execution fee estimate without
 *    double-counting first-action registration value (and ALWAYS re-quotes against
 *    the actual granted session before `execute`).
 */
export async function quoteTapYetiSessionFees(params: {
  readonly client: Pick<AltanaClientLike, "quoteExecute" | "quoteGrantSession">;
  readonly wallet: Wallet;
  readonly signer: Signer;
  readonly invoice: PublicPaymentRequest;
  readonly preferredFeeToken?: Address;
  readonly nativeBalanceAtomic?: bigint;
  readonly publicClient?: PublicClient;
  readonly readKeyStoreState?: (walletAddress: Address) => Promise<{
    readonly activeKeyIds: readonly Hex[];
    readonly registrationFeeWei: bigint;
    readonly nativeBalanceAtomic: bigint;
  }>;
  readonly nowMs?: number;
}): Promise<ValidationOutcome<ValidatedRelayFeeQuote>> {
  const nowMs = params.nowMs ?? Date.now();

  if (!isValidPublicInvoiceId(params.invoice.public_id)) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: "Payment request identifier is invalid.",
    };
  }

  if (params.invoice.chain_id !== CELO_MAINNET_CHAIN_ID) {
    return {
      ok: false,
      code: "WRONG_CHAIN",
      error: "Fee quotes are restricted to Celo Mainnet (Chain ID 42220).",
    };
  }

  const builtPayload = buildCheckoutPaymentPayload(params.invoice);
  if (!builtPayload.ok) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: builtPayload.error,
    };
  }

  const payload = builtPayload.payload;
  if (!isAssetSupportedForAltanaSession(payload.assetSymbol)) {
    return {
      ok: false,
      code: "ASSET_NOT_SUPPORTED",
      error:
        "Altana Passkey Session currently supports Celo Mainnet USD₮ invoices only. Please use Browser Wallet to pay native CELO invoices.",
    };
  }

  const requestedFeeToken = params.preferredFeeToken ?? NATIVE_TOKEN;

  const requestedTokenMeta = getHardFeeCap(requestedFeeToken);
  if (!requestedTokenMeta) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Relay fee token must be native CELO or official Celo Mainnet USD₮.",
    };
  }

  if (payload.assetSymbol === "CELO" && requestedFeeToken !== NATIVE_TOKEN) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Native CELO checkout sessions must pay relay fees in native CELO.",
    };
  }

  // Step 1: Detect first-action KeyStore registration & native CELO shortfall BEFORE quoting/authorizing
  let regInfo: FirstActionRegistrationInfo | null = null;
  if (params.readKeyStoreState || params.publicClient || typeof fetch === "function") {
    try {
      regInfo = await inspectCeloFirstActionRegistration({
        walletAddress: params.wallet.address,
        nativeBalanceAtomic: params.nativeBalanceAtomic,
        publicClient: params.publicClient,
        readKeyStoreState: params.readKeyStoreState,
      });
    } catch {
      // If KeyStore pre-read fails transiently, quoteGrantSession below still enforces balance & fee checks
      regInfo = null;
    }
  }

  if (regInfo?.insufficientNativeCeloForRegistration) {
    const haveDisp =
      regInfo.nativeBalanceAtomic !== undefined
        ? formatMaxFeeCeilingDisplay(regInfo.nativeBalanceAtomic, 18)
        : "0";
    return {
      ok: false,
      code: "INSUFFICIENT_NATIVE_CELO",
      error: `First-time Altana wallet setup on Celo Mainnet requires at least ${regInfo.registrationValueDisplay} CELO for KeyStore root registration (10% margin refunded on-chain; wallet holds ${haveDisp} CELO). Fund native CELO before authorizing a session.`,
    };
  }

  // On a brand-new wallet paying a native CELO invoice, verify total CELO covers registration + payment!
  if (
    regInfo?.requiresFirstActionRegistration &&
    payload.assetSymbol === "CELO" &&
    regInfo.nativeBalanceAtomic !== undefined
  ) {
    const minNativeNeeded = regInfo.registrationValueAtomic + payload.amountAtomic;
    if (regInfo.nativeBalanceAtomic < minNativeNeeded) {
      return {
        ok: false,
        code: "INSUFFICIENT_NATIVE_CELO",
        error: `First-time Altana wallet setup (${regInfo.registrationValueDisplay} CELO) plus this ${payload.amountDisplay} CELO payment requires at least ${formatMaxFeeCeilingDisplay(minNativeNeeded, 18)} CELO (plus relay fees). Wallet holds ${formatMaxFeeCeilingDisplay(regInfo.nativeBalanceAtomic, 18)} CELO.`,
      };
    }
  }

  // Step 2: Quote grantSession cost & balance sufficiency via SDK `quoteGrantSession` when available
  let grantSummary:
    | Exclude<ReturnType<typeof summarizeGrantSessionQuote>, { ok: false }>
    | null = null;

  if (typeof params.client.quoteGrantSession === "function") {
    const nowSec = Math.floor(nowMs / 1000);
    const utcCapSec = computeUtcSpendPeriodBoundaryCapSec(nowSec);
    const invoiceExpiresAtMs = Date.parse(params.invoice.expires_at);
    const invoiceExpiresAtSec = Number.isFinite(invoiceExpiresAtMs)
      ? Math.floor(invoiceExpiresAtMs / 1000)
      : utcCapSec;
    const previewExpiry = Math.min(
      nowSec + ALTANA_SESSION_DEFAULT_TTL_SEC,
      invoiceExpiresAtSec,
      utcCapSec
    );
    const previewFeeQuote = validateRelayFeeQuote({
      quote: {
        fee: BigInt(1),
        feeToken: requestedFeeToken,
      },
      assetSymbol: payload.assetSymbol,
      expectedFeeToken: requestedFeeToken,
      quotedAtMs: nowMs,
      nowMs,
    });
    const previewPermissions = buildBoundedCheckoutSessionPermissions({
      assetSymbol: payload.assetSymbol,
      recipientAddress: payload.recipient,
      amountAtomic: payload.amountAtomic,
      feeQuote: previewFeeQuote.ok
        ? previewFeeQuote.value
        : {
            feeToken: requestedFeeToken,
            feeTokenSymbol: requestedTokenMeta.symbol,
            feeTokenDecimals: requestedTokenMeta.decimals,
            quotedFeeAtomic: BigInt(1),
            maxFeeAllowanceAtomic: requestedTokenMeta.hardCapAtomic,
            maxFeeAllowanceDisplay: formatMaxFeeCeilingDisplay(
              requestedTokenMeta.hardCapAtomic,
              requestedTokenMeta.decimals
            ),
            hardCapAtomic: requestedTokenMeta.hardCapAtomic,
            quotedAtMs: nowMs,
            separateFeeToken:
              payload.assetSymbol === "USDT" &&
              requestedFeeToken === NATIVE_TOKEN,
            requiresFirstActionRegistration: false,
            insufficientNativeCeloForSetup: false,
            grantBalancesSufficient: true,
            preGrantEstimate: true,
          },
    });

    try {
      const grantQuote = await params.client.quoteGrantSession({
        wallet: params.wallet,
        signer: params.signer,
        chainId: CELO_MAINNET_CHAIN_ID,
        permissions: previewPermissions,
        expiry: previewExpiry,
        sessionSigner: createPrivateKeySigner(),
        register: false,
        feeToken: requestedFeeToken,
      });

      const summarized = summarizeGrantSessionQuote(grantQuote, regInfo);
      if (!summarized.ok) {
        // Short-circuit immediately (e.g. INSUFFICIENT_FUNDS, INSUFFICIENT_NATIVE_CELO,
        // FEE_LIMIT_EXCEEDED) so Step 3 `quoteExecute` NEVER overwrites this diagnosis!
        return summarized;
      }
      grantSummary = summarized;
    } catch (err) {
      return {
        ok: false,
        code: "FEE_QUOTE_INVALID",
        error: formatAltanaUiError(err),
      };
    }
  }

  // Step 3: Quote execution call.
  // Note: On a brand-new unregistered Celo wallet, admin `quoteExecute` prepends
  // `initialRegisterKey` in simulation; `rawQuote.fee` is gas fee only (does NOT
  // include `registrationValueAtomic`), and `executeTapYetiSessionPayment` ALWAYS
  // re-quotes against the actual granted session key before submission.
  const call: Call =
    payload.kind === "erc20"
      ? {
          to: payload.tokenAddress,
          value: BigInt(0),
          data: encodeFunctionData({
            abi: ERC20_PAYMENT_ABI,
            functionName: "transfer",
            args: [payload.recipient, payload.amountAtomic],
          }),
        }
      : {
          to: payload.recipient,
          value: payload.amountAtomic,
        };

  const requiresFirstActionRegistration = Boolean(
    grantSummary?.requiresFirstActionRegistration ??
      regInfo?.requiresFirstActionRegistration
  );

  try {
    const rawQuote = await params.client.quoteExecute({
      wallet: params.wallet,
      signer: params.signer,
      chainId: CELO_MAINNET_CHAIN_ID,
      calls: [call],
      feeToken: requestedFeeToken,
    });

    // Guard against double-counting first-action registration overhead:
    // `rawQuote.fee` is strictly the execution relay gas quote; `registrationValueAtomic`
    // is disclosed once under first-time KeyStore setup and NEVER added into execution fee cap.
    return validateRelayFeeQuote({
      quote: rawQuote,
      assetSymbol: payload.assetSymbol,
      expectedFeeToken: requestedFeeToken,
      quotedAtMs: nowMs,
      nowMs,
      grantFeeAtomic: grantSummary?.grantFeeAtomic,
      grantFeeToken: grantSummary?.grantFeeToken,
      grantFeeTokenSymbol: grantSummary?.grantFeeTokenSymbol,
      grantFeeDisplay: grantSummary?.grantFeeDisplay,
      requiresFirstActionRegistration,
      registrationValueAtomic:
        grantSummary?.registrationValueAtomic ??
        (regInfo?.requiresFirstActionRegistration
          ? regInfo.registrationValueAtomic
          : undefined),
      registrationValueDisplay:
        grantSummary?.registrationValueDisplay ??
        (regInfo?.requiresFirstActionRegistration
          ? regInfo.registrationValueDisplay
          : undefined),
      nativeCeloRequiredForGrantAtomic:
        grantSummary?.nativeCeloRequiredForGrantAtomic,
      nativeCeloBalanceAtomic:
        grantSummary?.nativeCeloBalanceAtomic ?? regInfo?.nativeBalanceAtomic,
      insufficientNativeCeloForSetup: false,
      grantBalancesSufficient: true,
      preGrantEstimate: true,
    });
  } catch (err) {
    const msg = formatAltanaUiError(err);
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: requiresFirstActionRegistration
        ? `Could not simulate pre-grant execution fee on this brand-new Celo wallet (${msg}). Ensure the wallet holds enough native CELO for first-time KeyStore setup plus the payment amount and relay fees.`
        : msg,
    };
  }
}

/**
 * Builds least-privilege Altana session permissions incorporating bounded relay
 * fee headroom:
 * - USD₮ + separate native CELO fee token: USD₮ cap stays strictly `=== amountAtomic`,
 *   while a separate native CELO cap `=== maxFeeAllowanceAtomic <= 0.05 CELO` pays
 *   relay gas (cannot be transferred out because `calls` only permits non-payable `USD₮.transfer`).
 * - USD₮ + USD₮ fee token (zero-CELO wallet) OR native CELO + CELO fee token:
 *   single spend cap `=== amountAtomic + maxFeeAllowanceAtomic` (actual payment call
 *   still transfers strictly `amountAtomic`, and live session `quoteExecute` enforces
 *   `liveFee <= maxFeeAllowanceAtomic` before submission).
 */
export function buildBoundedCheckoutSessionPermissions(params: {
  readonly assetSymbol: AssetSymbol;
  readonly recipientAddress: Address;
  readonly amountAtomic: bigint;
  readonly feeQuote: ValidatedRelayFeeQuote;
}): SessionPermissions {
  const recipient = getAddress(params.recipientAddress);

  if (params.assetSymbol === "USDT") {
    const spend: {
      readonly token?: Address;
      readonly limit: bigint;
      readonly period: typeof ALTANA_SESSION_SPEND_PERIOD;
    }[] = params.feeQuote.separateFeeToken
      ? [
          {
            token: CELO_MAINNET_USDT_ADDRESS,
            limit: params.amountAtomic,
            period: ALTANA_SESSION_SPEND_PERIOD,
          },
          {
            token: NATIVE_TOKEN,
            limit: params.feeQuote.maxFeeAllowanceAtomic,
            period: ALTANA_SESSION_SPEND_PERIOD,
          },
        ]
      : [
          {
            token: CELO_MAINNET_USDT_ADDRESS,
            limit: params.amountAtomic + params.feeQuote.maxFeeAllowanceAtomic,
            period: ALTANA_SESSION_SPEND_PERIOD,
          },
        ];

    return {
      calls: [
        {
          to: CELO_MAINNET_USDT_ADDRESS,
          signature: "transfer(address,uint256)",
        },
      ],
      spend,
    };
  }

  return {
    calls: [{ to: recipient }],
    spend: [
      {
        token: NATIVE_TOKEN,
        limit: params.amountAtomic + params.feeQuote.maxFeeAllowanceAtomic,
        period: ALTANA_SESSION_SPEND_PERIOD,
      },
    ],
  };
}

/**
 * Strictly audits an Altana `SessionPermissions` object against a single TapYeti
 * invoice boundary and bounded relay fee allowance. Fails closed on wildcard calls,
 * extra calls, `approve`/allowance selectors, missing spend caps, wrong tokens,
 * wrong period, or any spend limit exceeding `amountAtomic` (+ bounded fee cap).
 */
export function validateTapYetiSessionPermissions(
  permissions: SessionPermissions | null | undefined,
  expected: {
    readonly assetSymbol: AssetSymbol;
    readonly recipientAddress: Address;
    readonly amountAtomic: bigint;
    readonly feeToken?: Address;
    readonly maxFeeAllowanceAtomic?: bigint;
  }
): ValidationOutcome<true> {
  if (!permissions || typeof permissions !== "object") {
    return {
      ok: false,
      code: "UNRESTRICTED_SESSION",
      error: "Session permissions are missing.",
    };
  }

  if (!Array.isArray(permissions.calls) || permissions.calls.length === 0) {
    return {
      ok: false,
      code: "UNRESTRICTED_SESSION",
      error: "Unrestricted sessions without explicit call targets are forbidden.",
    };
  }

  if (permissions.calls.length !== 1) {
    return {
      ok: false,
      code: "PERMISSION_MISMATCH",
      error: "Checkout sessions may authorize exactly one call target.",
    };
  }

  const [callRule] = permissions.calls;
  const callTo = "to" in callRule && callRule.to ? callRule.to : null;
  const callSignature =
    "signature" in callRule && typeof callRule.signature === "string"
      ? callRule.signature
      : undefined;

  if (!callTo || !isAddress(callTo) || callTo.toLowerCase() === ZERO_ADDRESS) {
    return {
      ok: false,
      code: "UNRESTRICTED_SESSION",
      error: "Session call permission must specify a valid non-zero target.",
    };
  }

  if (
    callSignature &&
    /approve|allowance|setApprovalForAll/i.test(callSignature)
  ) {
    return {
      ok: false,
      code: "PERMISSION_MISMATCH",
      error:
        "Token approval or allowance permissions are forbidden for checkout sessions.",
    };
  }

  if (expected.assetSymbol === "USDT") {
    if (getAddress(callTo) !== CELO_MAINNET_USDT_ADDRESS) {
      return {
        ok: false,
        code: "TOKEN_MISMATCH",
        error: "Session call target does not match official Celo Mainnet USD₮.",
      };
    }

    if (callSignature !== "transfer(address,uint256)") {
      return {
        ok: false,
        code: "PERMISSION_MISMATCH",
        error:
          "USD₮ session permission must be strictly locked to transfer(address,uint256).",
      };
    }
  } else {
    if (getAddress(callTo) !== getAddress(expected.recipientAddress)) {
      return {
        ok: false,
        code: "RECIPIENT_MISMATCH",
        error:
          "Native CELO session target does not match the verified merchant wallet.",
      };
    }

    if (callSignature !== undefined) {
      return {
        ok: false,
        code: "PERMISSION_MISMATCH",
        error:
          "Native CELO session call permission must not grant contract method selectors.",
      };
    }
  }

  if (!Array.isArray(permissions.spend) || permissions.spend.length === 0) {
    return {
      ok: false,
      code: "UNRESTRICTED_SESSION",
      error: "Unrestricted sessions without an explicit spend cap are forbidden.",
    };
  }

  const paymentToken =
    expected.assetSymbol === "USDT" ? CELO_MAINNET_USDT_ADDRESS : NATIVE_TOKEN;
  const feeToken = expected.feeToken
    ? getAddress(expected.feeToken)
    : paymentToken;
  const maxFeeAllowance = expected.maxFeeAllowanceAtomic ?? BigInt(0);
  const feeCapMeta = getHardFeeCap(feeToken);

  if (!feeCapMeta) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Unsupported fee token in session permission validation.",
    };
  }

  if (maxFeeAllowance < BigInt(0) || maxFeeAllowance > feeCapMeta.hardCapAtomic) {
    return {
      ok: false,
      code: "FEE_LIMIT_EXCEEDED",
      error: "Session relay fee allowance exceeds the hard safety ceiling.",
    };
  }

  const separateFeeMode =
    expected.assetSymbol === "USDT" &&
    feeToken === NATIVE_TOKEN &&
    maxFeeAllowance > BigInt(0);

  const expectedSpendCount = separateFeeMode ? 2 : 1;
  if (permissions.spend.length !== expectedSpendCount) {
    return {
      ok: false,
      code: "PERMISSION_MISMATCH",
      error: `Checkout session spend permissions must contain exactly ${expectedSpendCount} bounded cap(s).`,
    };
  }

  for (const cap of permissions.spend) {
    if (cap.period !== ALTANA_SESSION_SPEND_PERIOD) {
      return {
        ok: false,
        code: "PERMISSION_MISMATCH",
        error: `Session spend period must be "${ALTANA_SESSION_SPEND_PERIOD}".`,
      };
    }
    if (cap.token !== undefined && !isAddress(cap.token)) {
      return {
        ok: false,
        code: "TOKEN_MISMATCH",
        error: "Session spend cap specifies an invalid token address.",
      };
    }
    if (typeof cap.limit !== "bigint" || cap.limit <= BigInt(0)) {
      return {
        ok: false,
        code: "AMOUNT_MISMATCH",
        error: "Session spend limit must be a positive integer amount.",
      };
    }
  }

  const paymentCap = permissions.spend.find(
    (s) => normalizeTokenAddress(s.token) === paymentToken
  );
  if (!paymentCap) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Session spend cap is missing the invoice payment asset.",
    };
  }

  if (separateFeeMode) {
    // Payment cap MUST remain strictly equal to exact invoice amountAtomic
    if (paymentCap.limit > expected.amountAtomic) {
      return {
        ok: false,
        code: "AMOUNT_EXCEEDED",
        error: "USD₮ spend limit exceeds the exact invoice payment amount.",
      };
    }
    if (paymentCap.limit < expected.amountAtomic) {
      return {
        ok: false,
        code: "AMOUNT_MISMATCH",
        error: "USD₮ spend limit is smaller than the required invoice amount.",
      };
    }

    const nativeFeeCap = permissions.spend.find(
      (s) => normalizeTokenAddress(s.token) === NATIVE_TOKEN
    );
    if (!nativeFeeCap) {
      return {
        ok: false,
        code: "TOKEN_MISMATCH",
        error: "Separate native CELO relay fee cap is missing.",
      };
    }
    if (
      nativeFeeCap.limit > maxFeeAllowance ||
      nativeFeeCap.limit > ALTANA_MAX_CELO_FEE_LIMIT
    ) {
      return {
        ok: false,
        code: "FEE_LIMIT_EXCEEDED",
        error: "Native CELO relay fee cap exceeds the authorized maximum fee allowance.",
      };
    }
  } else {
    const maxAllowedTotal = expected.amountAtomic + maxFeeAllowance;
    if (paymentCap.limit > maxAllowedTotal) {
      return {
        ok: false,
        code: "AMOUNT_EXCEEDED",
        error:
          "Session spend limit exceeds the invoice amount plus bounded relay fee allowance.",
      };
    }
    if (paymentCap.limit < expected.amountAtomic) {
      return {
        ok: false,
        code: "AMOUNT_MISMATCH",
        error: "Session spend limit is smaller than the required invoice amount.",
      };
    }
    if (maxFeeAllowance > BigInt(0) && paymentCap.limit < maxAllowedTotal) {
      return {
        ok: false,
        code: "FEE_QUOTE_INVALID",
        error: "Session spend cap does not cover the quoted relay fee headroom.",
      };
    }
  }

  return { ok: true, value: true };
}

/**
 * Computes the actual on-chain relay fee allowance implied by a granted session's
 * permissions for its selected `feeToken`:
 * - Separate native CELO fee token on USD₮: the native CELO spend cap itself.
 * - Single-token session (CELO+CELO or USD₮+USD₮): `spendCap.limit - amountAtomic`
 *   (the exact remaining headroom after reserving `amountAtomic` for the merchant),
 *   strictly bounded by `sessionRecord.maxFeeAllowanceAtomic` and the hard ceiling.
 */
export function getEffectiveSessionFeeAllowance(
  record: Pick<
    TapYetiPaymentSession,
    | "session"
    | "assetSymbol"
    | "amountAtomic"
    | "feeToken"
    | "maxFeeAllowanceAtomic"
  >
): bigint {
  const feeToken = getAddress(record.feeToken);
  const feeMeta = getHardFeeCap(feeToken);
  if (!feeMeta) {
    return BigInt(0);
  }

  const spendCaps = record.session.permissions?.spend ?? [];
  const feeCap = spendCaps.find(
    (s) => normalizeTokenAddress(s.token) === feeToken
  );
  if (!feeCap || typeof feeCap.limit !== "bigint" || feeCap.limit <= BigInt(0)) {
    return BigInt(0);
  }

  const paymentToken =
    record.assetSymbol === "USDT" ? CELO_MAINNET_USDT_ADDRESS : NATIVE_TOKEN;

  let onchainHeadroom: bigint;
  if (feeToken !== paymentToken) {
    onchainHeadroom = feeCap.limit;
  } else {
    onchainHeadroom =
      feeCap.limit > record.amountAtomic
        ? feeCap.limit - record.amountAtomic
        : BigInt(0);
  }

  const boundedByRecord =
    onchainHeadroom < record.maxFeeAllowanceAtomic
      ? onchainHeadroom
      : record.maxFeeAllowanceAtomic;

  return boundedByRecord < feeMeta.hardCapAtomic
    ? boundedByRecord
    : feeMeta.hardCapAtomic;
}

/**
 * Checks whether any unresolved pending or ambiguous execution metadata exists
 * for this invoice (preventing duplicate session grants & double-payments across
 * page refreshes and same-origin browser tabs).
 */
export function findUnresolvedPendingInvoiceSessions(
  storage: StorageLike | null | undefined,
  walletAddress: Address,
  invoicePublicId: string
): StoredTapYetiSessionMetadata[] {
  if (!storage || !isAddress(walletAddress) || !isValidPublicInvoiceId(invoicePublicId)) {
    return [];
  }
  return loadSecretFreeSessionMetadata(storage, walletAddress).filter(
    (item) =>
      item.invoicePublicId === invoicePublicId &&
      (item.executionState === "pending_confirmation" ||
        item.executionState === "ambiguous" ||
        Boolean(item.pendingCallsId))
  );
}

/**
 * Checks across ALL stored wallets in same-origin storage whether an unresolved
 * pending or ambiguous Altana execution exists for this invoice (enables cross-tab
 * and Browser Wallet duplicate-payment protection even before passkey reconnect).
 */
export function findAnyUnresolvedPendingInvoiceSessions(
  storage: StorageLike | null | undefined,
  invoicePublicId: string
): StoredTapYetiSessionMetadata[] {
  if (!storage || !isValidPublicInvoiceId(invoicePublicId)) {
    return [];
  }
  const res = readAllValidatedStoredSessions(storage);
  if (!res.ok) {
    return [];
  }
  return res.records.filter(
    (item) =>
      item.invoicePublicId === invoicePublicId &&
      (item.executionState === "pending_confirmation" ||
        item.executionState === "ambiguous" ||
        Boolean(item.pendingCallsId))
  );
}

/**
 * Prepares a strictly least-privilege, short-lived, invoice-scoped Altana session
 * grant on Celo Mainnet (Chain ID 42220):
 * - Blocks new grants if an unresolved pending/ambiguous execution already exists
 *   for this invoice (via storage OR module-level pending-invoice lock).
 * - Requires a valid, fresh, bounded relay fee quote AND sufficient native CELO /
 *   grant funds.
 * - Clamps expiry to the earlier of:
 *   1. Invoice remaining validity,
 *   2. 5 minutes maximum from grant,
 *   3. 1 second before the current UTC daily spend-period boundary (`23:59:59 UTC`).
 * - Does not sign or submit anything.
 */
export function prepareTapYetiSessionGrant(params: {
  readonly invoice: PublicPaymentRequest;
  readonly feeQuote: ValidatedRelayFeeQuote | null | undefined;
  readonly requestedDurationSec?: number;
  readonly walletAddress?: Address;
  readonly blockingPendingSessions?: readonly StoredTapYetiSessionMetadata[];
  readonly blockingBrowserWalletPayments?: readonly StoredBrowserWalletPendingPayment[];
  readonly nowMs?: number;
}): ValidationOutcome<PreparedTapYetiSessionGrant> {
  const { invoice } = params;
  const nowMs = params.nowMs ?? Date.now();

  if (!isValidPublicInvoiceId(invoice.public_id)) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: "Payment request identifier is invalid.",
    };
  }

  if (invoice.chain_id !== CELO_MAINNET_CHAIN_ID) {
    return {
      ok: false,
      code: "WRONG_CHAIN",
      error:
        "TapYeti sessions are restricted strictly to Celo Mainnet (Chain ID 42220).",
    };
  }

  if (
    (params.blockingPendingSessions &&
      params.blockingPendingSessions.length > 0) ||
    (params.blockingBrowserWalletPayments &&
      params.blockingBrowserWalletPayments.length > 0) ||
    hasModulePendingInvoiceLock(invoice.public_id)
  ) {
    return {
      ok: false,
      code: "PENDING_EXECUTION_EXISTS",
      error:
        "A previous payment submission for this invoice is still pending or unresolved. Reconcile its confirmation status before authorizing a new session.",
    };
  }

  if (!isAssetSupportedForAltanaSession(invoice.asset_symbol)) {
    return {
      ok: false,
      code: "ASSET_NOT_SUPPORTED",
      error:
        "Altana Passkey Session currently supports Celo Mainnet USD₮ invoices only. Please switch to Browser Wallet to pay this native CELO invoice.",
    };
  }

  const effectiveInvoiceStatus = getEffectivePaymentStatus(
    invoice.status,
    invoice.expires_at,
    nowMs
  );
  if (effectiveInvoiceStatus !== "pending") {
    return {
      ok: false,
      code: "INVOICE_NOT_PAYABLE",
      error:
        "Cannot authorize a session for a paid, cancelled, or expired payment request.",
    };
  }

  const builtPayload = buildCheckoutPaymentPayload(invoice);
  if (!builtPayload.ok) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: builtPayload.error,
    };
  }

  const payload = builtPayload.payload;

  // Re-validate fee quote freshness, token, setup sufficiency, and hard cap at grant-prep time
  if (!params.feeQuote) {
    return {
      ok: false,
      code: "FEE_QUOTE_REQUIRED",
      error:
        "Fetch and review the Celo relay fee quote before authorizing a session.",
    };
  }

  if (params.feeQuote.insufficientNativeCeloForSetup) {
    return {
      ok: false,
      code: "INSUFFICIENT_NATIVE_CELO",
      error:
        params.feeQuote.grantInsufficientReason ??
        `Insufficient native CELO for first-time KeyStore registration (${params.feeQuote.registrationValueDisplay ?? "required"} CELO). Fund CELO before authorizing.`,
    };
  }

  if (!params.feeQuote.grantBalancesSufficient) {
    return {
      ok: false,
      code: "INSUFFICIENT_FUNDS",
      error:
        params.feeQuote.grantInsufficientReason ??
        "Wallet balance is insufficient to pay the session grant cost on Celo Mainnet.",
    };
  }

  const feeRevalidation = validateRelayFeeQuote({
    quote: {
      fee: params.feeQuote.quotedFeeAtomic,
      feeToken: params.feeQuote.feeToken,
    },
    assetSymbol: payload.assetSymbol,
    expectedFeeToken: params.feeQuote.feeToken,
    quotedAtMs: params.feeQuote.quotedAtMs,
    nowMs,
    grantFeeAtomic: params.feeQuote.grantFeeAtomic,
    grantFeeToken: params.feeQuote.grantFeeToken,
    grantFeeTokenSymbol: params.feeQuote.grantFeeTokenSymbol,
    grantFeeDisplay: params.feeQuote.grantFeeDisplay,
    requiresFirstActionRegistration:
      params.feeQuote.requiresFirstActionRegistration,
    registrationValueAtomic: params.feeQuote.registrationValueAtomic,
    registrationValueDisplay: params.feeQuote.registrationValueDisplay,
    nativeCeloRequiredForGrantAtomic:
      params.feeQuote.nativeCeloRequiredForGrantAtomic,
    nativeCeloBalanceAtomic: params.feeQuote.nativeCeloBalanceAtomic,
    insufficientNativeCeloForSetup:
      params.feeQuote.insufficientNativeCeloForSetup,
    grantBalancesSufficient: params.feeQuote.grantBalancesSufficient,
    grantInsufficientReason: params.feeQuote.grantInsufficientReason,
    preGrantEstimate: params.feeQuote.preGrantEstimate,
  });
  if (!feeRevalidation.ok) {
    return feeRevalidation;
  }

  const validatedFeeQuote = feeRevalidation.value;

  const invoiceExpiresAtMs = Date.parse(invoice.expires_at);
  if (!Number.isFinite(invoiceExpiresAtMs)) {
    return {
      ok: false,
      code: "INVALID_EXPIRY",
      error: "Invoice expiry timestamp is invalid.",
    };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const invoiceExpiresAtSec = Math.floor(invoiceExpiresAtMs / 1000);
  const remainingInvoiceSec = invoiceExpiresAtSec - nowSec;

  if (remainingInvoiceSec < MIN_REMAINING_WINDOW_SEC) {
    return {
      ok: false,
      code: "INVOICE_NOT_PAYABLE",
      error:
        "This payment request is expiring too soon to authorize a new session.",
    };
  }

  const requested = params.requestedDurationSec ?? ALTANA_SESSION_DEFAULT_TTL_SEC;
  if (
    typeof requested !== "number" ||
    !Number.isFinite(requested) ||
    !Number.isInteger(requested) ||
    requested <= 0
  ) {
    return {
      ok: false,
      code: "INVALID_EXPIRY",
      error: "Session duration must be a positive whole number of seconds.",
    };
  }

  // Enforce 5-minute hard maximum session lifetime AND UTC spend-period boundary cap
  const clampedRequested = Math.min(
    Math.max(requested, ALTANA_SESSION_MIN_TTL_SEC),
    ALTANA_SESSION_MAX_TTL_SEC
  );
  const utcPeriodBoundaryCapSec = computeUtcSpendPeriodBoundaryCapSec(
    nowSec,
    ALTANA_SESSION_SPEND_PERIOD
  );
  const expiry = Math.min(
    nowSec + clampedRequested,
    invoiceExpiresAtSec,
    utcPeriodBoundaryCapSec
  );
  const effectiveDurationSec = expiry - nowSec;

  if (effectiveDurationSec < MIN_REMAINING_WINDOW_SEC) {
    return {
      ok: false,
      code: "INVALID_EXPIRY",
      error:
        "Too close to the UTC daily spend-limit reset (or invoice expiry) to safely authorize a session. Retry shortly.",
    };
  }

  const permissions = buildBoundedCheckoutSessionPermissions({
    assetSymbol: payload.assetSymbol,
    recipientAddress: payload.recipient,
    amountAtomic: payload.amountAtomic,
    feeQuote: validatedFeeQuote,
  });

  const audit = validateTapYetiSessionPermissions(permissions, {
    assetSymbol: payload.assetSymbol,
    recipientAddress: payload.recipient,
    amountAtomic: payload.amountAtomic,
    feeToken: validatedFeeQuote.feeToken,
    maxFeeAllowanceAtomic: validatedFeeQuote.maxFeeAllowanceAtomic,
  });
  if (!audit.ok) {
    return audit;
  }

  return {
    ok: true,
    value: {
      chainId: CELO_MAINNET_CHAIN_ID,
      invoicePublicId: invoice.public_id,
      merchantName: invoice.merchant_name,
      recipientAddress: payload.recipient,
      assetSymbol: payload.assetSymbol,
      tokenAddress: payload.tokenAddress,
      amountAtomic: payload.amountAtomic,
      amountDisplay: payload.amountDisplay,
      feeQuote: validatedFeeQuote,
      permissions,
      expiry,
      durationSec: effectiveDurationSec,
      utcPeriodBoundaryCapSec,
    },
  };
}

/**
 * Returns the live effective status of a TapYeti Altana payment session, taking
 * wall-clock expiry, pending/ambiguous confirmation, on-chain revert, revocation,
 * and single-use execution into account.
 */
export function getEffectiveTapYetiSessionStatus(
  record: TapYetiPaymentSession,
  nowMs = Date.now()
): TapYetiSessionStatus {
  if (record.status === "ambiguous") {
    return "ambiguous";
  }
  if (record.status === "pending_confirmation") {
    return "pending_confirmation";
  }
  if (record.status === "reverted") {
    return "reverted";
  }
  if (record.status === "executed") {
    return "executed";
  }
  if (record.status === "revoked") {
    return "revoked";
  }
  if (record.status === "executing") {
    return "executing";
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (
    record.expiresAtSec <= 0 ||
    record.session.expiry <= 0 ||
    nowSec >= record.expiresAtSec ||
    nowSec >= record.session.expiry
  ) {
    return "expired";
  }

  return "active";
}

/**
 * Grants a customer-authorized, invoice-scoped, time-bounded Altana session on
 * Celo Mainnet (Chain ID 42220) using an ephemeral in-memory session signer:
 * - Blocks duplicate grants if any unresolved pending/ambiguous execution exists
 *   in shared storage OR module-level pending-invoice locks.
 * - Verifies live backend invoice status (`GET /api/payments/[publicId]/status`)
 *   before granting when `verifyBackendBeforeGrant` is enabled (always enabled
 *   in browser checkout or whenever `checkBackendInvoiceStatus` is supplied).
 * - Intentionally omits no-op `feeSpendLimit` because `plan.permissions.spend`
 *   explicitly defines the exact on-chain payment and relay fee spend caps.
 */
export async function grantTapYetiPaymentSession(params: {
  readonly client: Pick<AltanaClientLike, "grantSession">;
  readonly wallet: Wallet;
  readonly signer: Signer;
  readonly invoice: PublicPaymentRequest;
  readonly feeQuote: ValidatedRelayFeeQuote | null | undefined;
  readonly requestedDurationSec?: number;
  readonly register?: boolean;
  readonly sessionSigner?: Signer;
  readonly storage?: StorageLike | null;
  readonly verifyBackendBeforeGrant?: boolean;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly fetchImpl?: typeof fetch;
  readonly onStatus?: (
    status: GrantSessionStatus,
    detail?: SessionStatusDetail
  ) => void;
  readonly nowMs?: number;
}): Promise<ValidationOutcome<TapYetiPaymentSession>> {
  const nowMs = params.nowMs ?? Date.now();

  if (
    !params.wallet?.address ||
    !isAddress(params.wallet.address) ||
    params.wallet.address.toLowerCase() === ZERO_ADDRESS
  ) {
    return {
      ok: false,
      code: "SESSION_INVALID",
      error: "A valid non-zero Altana smart wallet address is required.",
    };
  }

  // Fail closed if persisted payment/session storage is inaccessible (`null`),
  // corrupt/unreadable, or if unresolved Altana storage capacity is already full.
  if (params.storage === null && !hasModulePendingInvoiceLock(params.invoice.public_id)) {
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      error:
        "Browser localStorage is unavailable to verify persisted payment state. Enable site storage before authorizing a new session.",
    };
  }
  if (params.storage) {
    const integrity = checkPaymentStorageIntegrity(params.storage);
    if (!integrity.ok) {
      return {
        ok: false,
        code: "STORAGE_UNAVAILABLE",
        error: `${integrity.error} Reconcile or inspect browser storage before authorizing a new session.`,
      };
    }
    const existingUnresolvedAltana = integrity.altanaSessions.filter(
      isUnresolvedStoredEntry
    );
    if (existingUnresolvedAltana.length >= MAX_STORED_SESSION_ENTRIES) {
      return {
        ok: false,
        code: "STORAGE_UNAVAILABLE",
        error:
          "Pending session storage capacity is full. Reconcile existing unresolved payments before authorizing a new session.",
      };
    }
  }

  // Check across ALL stored wallets & payment methods (Altana + Browser Wallet) for this invoice
  const blockingPendingSessions = findAnyUnresolvedPendingInvoiceSessions(
    params.storage,
    params.invoice.public_id
  );
  const blockingBrowserWalletPayments = findAnyUnresolvedBrowserWalletPayments(
    params.storage,
    params.invoice.public_id
  );

  const prepared = prepareTapYetiSessionGrant({
    invoice: params.invoice,
    feeQuote: params.feeQuote,
    requestedDurationSec: params.requestedDurationSec,
    walletAddress: params.wallet.address,
    blockingPendingSessions,
    blockingBrowserWalletPayments,
    nowMs,
  });

  if (!prepared.ok) {
    return prepared;
  }

  // Verify backend invoice status before granting a new session (blocks granting
  // on an invoice that already settled in another tab/device!)
  const shouldCheckBackend =
    params.verifyBackendBeforeGrant === true ||
    Boolean(params.checkBackendInvoiceStatus) ||
    (params.verifyBackendBeforeGrant !== false && typeof window !== "undefined");

  if (shouldCheckBackend) {
    const backendCheck = params.checkBackendInvoiceStatus
      ? await params.checkBackendInvoiceStatus(params.invoice.public_id)
      : await fetchBackendInvoiceStatus({
          invoicePublicId: params.invoice.public_id,
          fetchImpl: params.fetchImpl,
        });

    if (!backendCheck.ok) {
      return {
        ok: false,
        code: "INVOICE_NOT_PAYABLE",
        error: `Could not confirm invoice is still unpaid before authorizing a session (${backendCheck.error}).`,
      };
    }

    const liveStatus = getEffectivePaymentStatus(
      backendCheck.invoice.status,
      backendCheck.invoice.expires_at,
      nowMs
    );
    if (liveStatus !== "pending" || backendCheck.invoice.tx_hash) {
      return {
        ok: false,
        code: "INVOICE_NOT_PAYABLE",
        error:
          backendCheck.invoice.status === "paid"
            ? "This invoice has already been paid and settled. Refresh to view the receipt."
            : `This payment request is no longer open (${liveStatus}).`,
      };
    }
  }

  const plan = prepared.value;
  // Ephemeral session key lives strictly in JS memory (never persisted to storage)
  const sessionSigner = params.sessionSigner ?? createPrivateKeySigner();

  try {
    const result = await params.client.grantSession({
      wallet: params.wallet,
      signer: params.signer,
      chainId: CELO_MAINNET_CHAIN_ID,
      permissions: plan.permissions,
      expiry: plan.expiry,
      sessionSigner,
      register: params.register ?? false,
      agentIdentity: false,
      feeToken: plan.feeQuote.feeToken,
      ...(params.onStatus ? { onStatus: params.onStatus } : {}),
    });

    if (result.status !== "granted") {
      const failedLeg = result.legs.find((leg) => leg.status === "FAILED");
      return {
        ok: false,
        code: "GRANT_FAILED",
        error:
          failedLeg?.reason ??
          "Session authorization did not confirm on Celo Mainnet.",
      };
    }

    const postGrantAudit = validateTapYetiSessionPermissions(
      result.permissions,
      {
        assetSymbol: plan.assetSymbol,
        recipientAddress: plan.recipientAddress,
        amountAtomic: plan.amountAtomic,
        feeToken: plan.feeQuote.feeToken,
        maxFeeAllowanceAtomic: plan.feeQuote.maxFeeAllowanceAtomic,
      }
    );
    if (!postGrantAudit.ok) {
      return postGrantAudit;
    }

    const nowSec = Math.floor(nowMs / 1000);
    if (
      result.expiry <= nowSec ||
      result.expiry > plan.expiry ||
      result.expiry > plan.utcPeriodBoundaryCapSec
    ) {
      return {
        ok: false,
        code: "INVALID_EXPIRY",
        error:
          "Granted session expiry fell outside the authorized checkout or UTC period window.",
      };
    }

    const walletAddress = getAddress(result.walletAddress);
    if (walletAddress !== getAddress(params.wallet.address)) {
      return {
        ok: false,
        code: "SESSION_INVALID",
        error:
          "Granted session wallet address does not match the connected wallet.",
      };
    }

    const session: Session = {
      walletAddress,
      signer: result.signer,
      publicKey: result.publicKey,
      permissions: result.permissions,
      expiry: result.expiry,
    };

    const paymentSession: TapYetiPaymentSession = {
      session,
      walletAddress,
      keyHash: result.keyHash ?? keyHashForSessionOrKey(session),
      keyId: result.keyId ?? keyIdForSessionOrKey(session),
      chainId: CELO_MAINNET_CHAIN_ID,
      invoicePublicId: plan.invoicePublicId,
      merchantName: plan.merchantName,
      recipientAddress: plan.recipientAddress,
      assetSymbol: plan.assetSymbol,
      tokenAddress: plan.tokenAddress,
      amountAtomic: plan.amountAtomic,
      amountDisplay: plan.amountDisplay,
      feeToken: plan.feeQuote.feeToken,
      feeTokenSymbol: plan.feeQuote.feeTokenSymbol,
      feeTokenDecimals: plan.feeQuote.feeTokenDecimals,
      maxFeeAllowanceAtomic: plan.feeQuote.maxFeeAllowanceAtomic,
      maxFeeAllowanceDisplay: plan.feeQuote.maxFeeAllowanceDisplay,
      separateFeeToken: plan.feeQuote.separateFeeToken,
      grantedAtSec: nowSec,
      expiresAtSec: result.expiry,
      grantTxHash: result.transactionHash,
      status: "active",
    };

    if (params.storage) {
      saveSecretFreeSessionMetadata(params.storage, paymentSession, nowMs);
    }

    return { ok: true, value: paymentSession };
  } catch (err) {
    return {
      ok: false,
      code: "GRANT_FAILED",
      error: formatAltanaUiError(err),
    };
  }
}

export type ValidatedSessionExecution = {
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly call: Call;
  readonly feeToken: Address;
  readonly amountAtomic: bigint;
  readonly recipient: Address;
  readonly assetSymbol: AssetSymbol;
  readonly tokenAddress: Address | null;
};

/**
 * Fail-closed pre-execution authorization check and single-call builder.
 * Enforces every TapYeti security invariant BEFORE any `client.execute` call:
 * - Active, non-revoked, non-executed, non-pending, non-ambiguous, non-reverted, unexpired session
 * - Module-level in-flight / consumed / ambiguous / reverted guard check by `keyHash`
 * - Celo Mainnet (42220) only & expiry inside UTC spend-period boundary
 * - Exact invoice publicId, verified merchant recipient, asset/token, and atomic amount
 * - Strict least-privilege `SessionPermissions` audit (including fee cap bounds)
 */
export function validateAndBuildSessionPaymentExecution(params: {
  readonly sessionRecord: TapYetiPaymentSession | null | undefined;
  readonly invoice: PublicPaymentRequest;
  readonly chainId?: number;
  readonly requestedAmountAtomic?: bigint;
  readonly nowMs?: number;
}): ValidationOutcome<ValidatedSessionExecution> {
  const { sessionRecord, invoice } = params;
  const nowMs = params.nowMs ?? Date.now();

  if (!sessionRecord || !sessionRecord.session) {
    return {
      ok: false,
      code: "SESSION_MISSING",
      error:
        "No authorized wallet session exists. Grant a scoped session first.",
    };
  }

  if (
    !isAddress(sessionRecord.walletAddress) ||
    !isAddress(sessionRecord.session.walletAddress) ||
    getAddress(sessionRecord.walletAddress) !==
      getAddress(sessionRecord.session.walletAddress) ||
    !sessionRecord.session.signer ||
    !sessionRecord.session.publicKey ||
    !isHex(sessionRecord.keyHash)
  ) {
    return {
      ok: false,
      code: "SESSION_INVALID",
      error: "Wallet session metadata or signer handle is invalid.",
    };
  }

  const targetChainId = params.chainId ?? sessionRecord.chainId;
  if (
    targetChainId !== CELO_MAINNET_CHAIN_ID ||
    sessionRecord.chainId !== CELO_MAINNET_CHAIN_ID ||
    invoice.chain_id !== CELO_MAINNET_CHAIN_ID
  ) {
    return {
      ok: false,
      code: "WRONG_CHAIN",
      error:
        "Session execution is restricted strictly to Celo Mainnet (Chain ID 42220).",
    };
  }

  if (sessionRecord.status === "revoked" || sessionRecord.keyRevoked) {
    return {
      ok: false,
      code: "SESSION_REVOKED",
      error:
        "This wallet session has been revoked and can no longer execute payments.",
    };
  }

  const guardState = getSessionExecutionGuardState(sessionRecord.keyHash);
  if (
    sessionRecord.status === "executed" ||
    sessionRecord.executedTxHash ||
    guardState === "executed"
  ) {
    return {
      ok: false,
      code: "SESSION_ALREADY_USED",
      error: "This single-use payment session has already been executed.",
    };
  }

  if (
    sessionRecord.status === "reverted" ||
    sessionRecord.revertedTxHash ||
    guardState === "reverted"
  ) {
    return {
      ok: false,
      code: "SESSION_REVERTED",
      error:
        "The transaction for this session reverted on Celo Mainnet. Revoke this session and authorize a fresh session if needed.",
    };
  }

  if (sessionRecord.status === "ambiguous" || guardState === "ambiguous") {
    return {
      ok: false,
      code: "SESSION_AMBIGUOUS",
      error:
        "The prior payment submission for this session has an unconfirmed or ambiguous relay outcome. Reconcile status on-chain instead of retrying.",
    };
  }

  if (
    sessionRecord.status === "pending_confirmation" ||
    sessionRecord.pendingCallsId ||
    guardState === "pending_confirmation"
  ) {
    return {
      ok: false,
      code: "SESSION_PENDING_CONFIRMATION",
      error:
        "A payment for this session is already submitted and pending confirmation. Check confirmation status instead of retrying.",
    };
  }

  if (sessionRecord.status === "executing" || guardState === "in_flight") {
    return {
      ok: false,
      code: "SESSION_IN_FLIGHT",
      error: "Payment execution is already in progress for this session.",
    };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (
    sessionRecord.expiresAtSec <= 0 ||
    sessionRecord.session.expiry <= 0 ||
    nowSec >= sessionRecord.expiresAtSec ||
    nowSec >= sessionRecord.session.expiry
  ) {
    return {
      ok: false,
      code: "SESSION_EXPIRED",
      error:
        "This wallet session has expired. Authorize a fresh scoped session to pay.",
    };
  }

  // Reject any tampered session whose expiry crosses its grant-day UTC spend boundary
  const grantedPeriodCap = computeUtcSpendPeriodBoundaryCapSec(
    sessionRecord.grantedAtSec,
    ALTANA_SESSION_SPEND_PERIOD
  );
  if (
    sessionRecord.expiresAtSec > grantedPeriodCap ||
    sessionRecord.session.expiry > grantedPeriodCap ||
    sessionRecord.expiresAtSec - sessionRecord.grantedAtSec >
      ALTANA_SESSION_MAX_TTL_SEC
  ) {
    return {
      ok: false,
      code: "INVALID_EXPIRY",
      error:
        "Session expiry exceeds the 5-minute ceiling or crosses a UTC spend-period boundary.",
    };
  }

  if (
    getEffectivePaymentStatus(invoice.status, invoice.expires_at, nowMs) !==
    "pending"
  ) {
    return {
      ok: false,
      code: "INVOICE_NOT_PAYABLE",
      error: "This payment request is no longer open for payment.",
    };
  }

  if (
    !isValidPublicInvoiceId(invoice.public_id) ||
    sessionRecord.invoicePublicId !== invoice.public_id
  ) {
    return {
      ok: false,
      code: "INVOICE_MISMATCH",
      error:
        "Session is bound to a different payment request and cannot be reused here.",
    };
  }

  const builtPayload = buildCheckoutPaymentPayload(invoice);
  if (!builtPayload.ok) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: builtPayload.error,
    };
  }

  const payload = builtPayload.payload;

  if (
    !isAssetSupportedForAltanaSession(payload.assetSymbol) ||
    !isAssetSupportedForAltanaSession(sessionRecord.assetSymbol)
  ) {
    return {
      ok: false,
      code: "ASSET_NOT_SUPPORTED",
      error:
        "Altana Passkey Session execution is restricted to Celo Mainnet USD₮ invoices. Use Browser Wallet for native CELO invoices.",
    };
  }

  if (
    getAddress(sessionRecord.recipientAddress) !== getAddress(payload.recipient)
  ) {
    return {
      ok: false,
      code: "RECIPIENT_MISMATCH",
      error:
        "Session recipient does not match the verified merchant wallet address.",
    };
  }

  if (
    sessionRecord.assetSymbol !== payload.assetSymbol ||
    (sessionRecord.tokenAddress?.toLowerCase() ?? null) !==
      (payload.tokenAddress?.toLowerCase() ?? null)
  ) {
    return {
      ok: false,
      code: "TOKEN_MISMATCH",
      error: "Session payment token does not match the invoice asset.",
    };
  }

  const executionAmount = params.requestedAmountAtomic ?? payload.amountAtomic;
  if (executionAmount <= BigInt(0)) {
    return {
      ok: false,
      code: "AMOUNT_MISMATCH",
      error: "Payment execution amount must be greater than zero.",
    };
  }

  if (executionAmount > sessionRecord.amountAtomic) {
    return {
      ok: false,
      code: "AMOUNT_EXCEEDED",
      error:
        "Requested payment amount exceeds the authorized session payment amount.",
    };
  }

  if (executionAmount !== payload.amountAtomic) {
    return {
      ok: false,
      code: "AMOUNT_MISMATCH",
      error:
        "Requested payment amount does not match the exact invoice total.",
    };
  }

  const permissionAudit = validateTapYetiSessionPermissions(
    sessionRecord.session.permissions,
    {
      assetSymbol: payload.assetSymbol,
      recipientAddress: payload.recipient,
      amountAtomic: payload.amountAtomic,
      feeToken: sessionRecord.feeToken,
      maxFeeAllowanceAtomic: sessionRecord.maxFeeAllowanceAtomic,
    }
  );
  if (!permissionAudit.ok) {
    return permissionAudit;
  }

  // Payment call ALWAYS sends strictly `payload.amountAtomic` — never inflated with relay fees
  const call: Call =
    payload.kind === "erc20"
      ? {
          to: payload.tokenAddress,
          value: BigInt(0),
          data: encodeFunctionData({
            abi: ERC20_PAYMENT_ABI,
            functionName: "transfer",
            args: [payload.recipient, payload.amountAtomic],
          }),
        }
      : {
          to: payload.recipient,
          value: payload.amountAtomic,
        };

  return {
    ok: true,
    value: {
      chainId: CELO_MAINNET_CHAIN_ID,
      call,
      feeToken: sessionRecord.feeToken,
      amountAtomic: payload.amountAtomic,
      recipient: payload.recipient,
      assetSymbol: payload.assetSymbol,
      tokenAddress: payload.tokenAddress,
    },
  };
}

export type SessionExecutionOutcome =
  | {
      readonly ok: true;
      readonly outcome: "confirmed";
      readonly txHash: Hex;
      readonly executeResult: ExecuteResult;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly ok: true;
      readonly outcome: "pending_confirmation";
      readonly callsId: Hex;
      readonly executeResult: ExecuteResult;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly ok: true;
      readonly outcome: "needs_backend_verification";
      readonly txHash: Hex;
      readonly statusCode?: number;
      readonly callsId?: Hex;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly ok: true;
      readonly outcome: "reverted";
      readonly txHash: Hex;
      readonly statusCode?: number;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly ok: true;
      readonly outcome: "ambiguous";
      readonly callsId?: Hex;
      readonly txHash?: Hex;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly ok: false;
      readonly code: TapYetiAuthorizationErrorCode;
      readonly error: string;
    };

/**
 * Executes a single payment call through the Altana SDK using an explicitly
 * authorized, verified session with:
 * 1. Mandatory live `client.quoteExecute({ session, ... })` verification against
 *    the session's actual on-chain fee allowance BEFORE submitting anything.
 * 2. Pre-submission persistence of an `ambiguous` in-flight marker (and module
 *    pending-invoice lock) IMMEDIATELY BEFORE `client.execute(...)` — failing
 *    closed if storage throws so browser crash/refresh mid-request never loses
 *    tracking of an in-flight bundle.
 * 3. Early `callsId` capture (`noWait: true`, verified in `@altananetwork/sdk@1.2.0`
 *    `execute.js:110-121`) replacing the in-flight marker with `pending_confirmation` + `callsId`.
 * 4. Fail-safe replay locking: NEVER releases `sessionExecutionGuards` or
 *    `pendingInvoiceLocks` when `client.execute` returns `FAILED` or throws.
 */
export async function executeTapYetiSessionPayment(params: {
  readonly client: Pick<AltanaClientLike, "execute" | "quoteExecute">;
  readonly sessionRecord: TapYetiPaymentSession | null | undefined;
  readonly invoice: PublicPaymentRequest;
  readonly chainId?: number;
  readonly requestedAmountAtomic?: bigint;
  readonly storage?: StorageLike | null;
  /** Optional Web Locks manager override (defaults to `navigator.locks` in browsers). */
  readonly webLocks?: WebLockManagerLike | null;
  /** When true, require storage persistence to succeed before submitting (default true when `storage` is provided). */
  readonly requireStoragePersistence?: boolean;
  /** When true, verify backend `/api/payments/[publicId]/status` is still pending before submitting. */
  readonly verifyBackendBeforeExecute?: boolean;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}): Promise<SessionExecutionOutcome> {
  const nowMs = params.nowMs ?? Date.now();
  const validated = validateAndBuildSessionPaymentExecution({
    sessionRecord: params.sessionRecord,
    invoice: params.invoice,
    chainId: params.chainId,
    requestedAmountAtomic: params.requestedAmountAtomic,
    nowMs,
  });

  if (!validated.ok) {
    return validated;
  }

  const record = params.sessionRecord!;
  const guardKey = record.keyHash.toLowerCase();

  // Fail closed immediately if another session key ALREADY holds an unresolved lock for this invoice
  if (hasModulePendingInvoiceLock(record.invoicePublicId, record.keyHash)) {
    return {
      ok: false,
      code: "PENDING_EXECUTION_EXISTS",
      error:
        "Another payment submission for this invoice is already in progress or unresolved. Reconcile its status before attempting another payment.",
    };
  }

  sessionExecutionGuards.set(guardKey, "in_flight");

  // Step 1: Mandatory live pre-execution quote using the ACTUAL granted session!
  // Nothing is signed or submitted during `quoteExecute`, so rejecting here is
  // guaranteed pre-submission and safe to release `in_flight`.
  const effectiveFeeAllowance = getEffectiveSessionFeeAllowance(record);
  const feeMeta = getHardFeeCap(validated.value.feeToken);
  if (!feeMeta || effectiveFeeAllowance <= BigInt(0)) {
    sessionExecutionGuards.delete(guardKey);
    return {
      ok: false,
      code: "FEE_LIMIT_EXCEEDED",
      error: "Session has no valid on-chain relay fee allowance.",
    };
  }

  try {
    const liveQuote = await params.client.quoteExecute({
      session: record.session,
      chainId: CELO_MAINNET_CHAIN_ID,
      calls: [validated.value.call],
      feeToken: validated.value.feeToken,
    });

    if (
      !liveQuote ||
      typeof liveQuote.fee !== "bigint" ||
      liveQuote.fee <= BigInt(0) ||
      !liveQuote.feeToken ||
      !isAddress(liveQuote.feeToken)
    ) {
      sessionExecutionGuards.delete(guardKey);
      return {
        ok: false,
        code: "FEE_QUOTE_INVALID",
        error:
          "Relay returned an invalid pre-execution fee quote for this session. No payment was submitted.",
      };
    }

    if (getAddress(liveQuote.feeToken) !== getAddress(validated.value.feeToken)) {
      sessionExecutionGuards.delete(guardKey);
      return {
        ok: false,
        code: "TOKEN_MISMATCH",
        error:
          "Pre-execution relay quote fee token did not match the authorized session fee token. No payment was submitted.",
      };
    }

    if (
      liveQuote.fee > effectiveFeeAllowance ||
      liveQuote.fee > feeMeta.hardCapAtomic
    ) {
      sessionExecutionGuards.delete(guardKey);
      return {
        ok: false,
        code: "FEE_LIMIT_EXCEEDED",
        error: `Live Celo relay fee (${formatMaxFeeCeilingDisplay(liveQuote.fee, feeMeta.decimals)} ${feeMeta.symbol}) exceeds your authorized session fee cap (${formatMaxFeeCeilingDisplay(effectiveFeeAllowance, feeMeta.decimals)} ${feeMeta.symbol}). No payment was submitted.`,
      };
    }
  } catch (err) {
    sessionExecutionGuards.delete(guardKey);
    return {
      ok: false,
      code: "FEE_QUOTE_INVALID",
      error: `Could not verify live session relay fee before submission: ${formatAltanaUiError(err)}`,
    };
  }

  // Step 2: Require exclusive same-browser cross-tab invoice lock (Web Locks API +
  // working same-origin localStorage — fail closed if either is unavailable), check
  // ALL unresolved Altana & Browser Wallet records across wallets/tabs (excluding only
  // this exact session key), optionally verify live backend invoice status, persist
  // pre-submit `ambiguous` marker, and submit with `noWait: true`.
  const resolvedStorage: StorageLike | null =
    params.storage !== undefined
      ? params.storage
      : getSafeSharedSessionStorage();

  let lockResult:
    | { readonly acquired: true; readonly value: SessionExecutionOutcome }
    | { readonly acquired: false; readonly reason: "busy" | "unavailable" };

  try {
    lockResult = await withCrossTabInvoiceLock<SessionExecutionOutcome>({
      invoicePublicId: record.invoicePublicId,
      storage: resolvedStorage,
      webLocks: params.webLocks,
      run: async () => {
        if (!resolvedStorage) {
          sessionExecutionGuards.delete(guardKey);
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error:
              "Browser localStorage and Web Locks are required to persist the pre-submission safety marker. Enable site storage and use a supported browser before paying.",
          };
        }

        // Fail closed if persisted Altana or Browser Wallet storage is corrupt/unreadable!
        const integrity = checkPaymentStorageIntegrity(resolvedStorage);
        if (!integrity.ok) {
          sessionExecutionGuards.delete(guardKey);
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error: `${integrity.error} No payment was submitted.`,
          };
        }

        // Re-check ALL unresolved metadata (Altana + Browser Wallet) for this invoice across all wallets/tabs
        const otherUnresolvedAltana = integrity.altanaSessions.filter(
          (item) =>
            item.invoicePublicId === record.invoicePublicId &&
            isUnresolvedStoredEntry(item) &&
            item.keyHash.toLowerCase() !== guardKey
        );
        const unresolvedBrowserWallet = integrity.browserWalletPayments.filter(
          (item) => item.invoicePublicId === record.invoicePublicId
        );

        if (
          otherUnresolvedAltana.length > 0 ||
          unresolvedBrowserWallet.length > 0 ||
          hasModulePendingInvoiceLock(record.invoicePublicId, record.keyHash)
        ) {
          sessionExecutionGuards.delete(guardKey);
          return {
            ok: false,
            code: "PENDING_EXECUTION_EXISTS",
            error:
              "Another payment submission for this invoice is already pending or unresolved in this browser. Reconcile its status before attempting another payment.",
          };
        }

        // Verify backend invoice is still unpaid right before executing when enabled
        const shouldCheckBackend =
          params.verifyBackendBeforeExecute === true ||
          Boolean(params.checkBackendInvoiceStatus) ||
          (params.verifyBackendBeforeExecute !== false &&
            typeof window !== "undefined");

        if (shouldCheckBackend) {
          const backendCheck = params.checkBackendInvoiceStatus
            ? await params.checkBackendInvoiceStatus(record.invoicePublicId)
            : await fetchBackendInvoiceStatus({
                invoicePublicId: record.invoicePublicId,
                fetchImpl: params.fetchImpl,
              });

          if (!backendCheck.ok) {
            sessionExecutionGuards.delete(guardKey);
            return {
              ok: false,
              code: "INVOICE_NOT_PAYABLE",
              error: `Could not verify invoice is still unpaid before executing payment (${backendCheck.error}). No payment was submitted.`,
            };
          }

          const liveStatus = getEffectivePaymentStatus(
            backendCheck.invoice.status,
            backendCheck.invoice.expires_at,
            nowMs
          );
          if (liveStatus !== "pending" || backendCheck.invoice.tx_hash) {
            sessionExecutionGuards.delete(guardKey);
            return {
              ok: false,
              code: "INVOICE_NOT_PAYABLE",
              error:
                backendCheck.invoice.status === "paid"
                  ? "This invoice has already been paid and settled. No duplicate payment was submitted."
                  : `This payment request is no longer open (${liveStatus}). No payment was submitted.`,
            };
          }
        }

        // Persist pre-submission `ambiguous` in-flight marker + global invoice lock
        // BEFORE calling `client.execute(...)`!
        const preSubmitAmbiguousSession: TapYetiPaymentSession = {
          ...record,
          status: "ambiguous",
        };
        if (!resolvedStorage) {
          sessionExecutionGuards.delete(guardKey);
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error:
              "Browser localStorage and Web Locks are required to persist the pre-submission safety marker. Enable site storage and use a supported browser before paying.",
          };
        }
        const persisted = saveSecretFreeSessionMetadata(
          resolvedStorage,
          preSubmitAmbiguousSession,
          nowMs
        );
        if (!persisted.persisted) {
          sessionExecutionGuards.delete(guardKey);
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error:
              persisted.reason === "capacity_exceeded"
                ? "Pending payment storage capacity is full. Reconcile existing unresolved payments before submitting a new payment."
                : persisted.reason === "corrupt_storage"
                  ? "Persisted payment storage is corrupted and cannot be trusted. No payment was submitted."
                  : "Browser storage could not save the pre-submission safety marker. Enable site storage before paying so in-flight payments cannot be lost on refresh.",
          };
        }

        addModulePendingInvoiceLock(
          record.walletAddress,
          record.invoicePublicId,
          record.keyHash
        );

        // Step 3: Submit execution with `noWait: true` so `callsId` is returned & persisted
        // immediately after `wallet_sendPreparedCalls` succeeds. From this point onward,
        // NEVER release the replay guard or pending-invoice lock on `FAILED` or thrown errors!
        try {
          const executeResult = await params.client.execute({
            session: record.session,
            chainId: CELO_MAINNET_CHAIN_ID,
            calls: [validated.value.call],
            feeToken: validated.value.feeToken,
            noWait: true,
          });

          const txHash = normalizeTxHash(executeResult.transactionHash);
          const validCallsId =
            executeResult.callsId && isHex(executeResult.callsId)
              ? executeResult.callsId
              : undefined;

          if (executeResult.status === "FAILED") {
            sessionExecutionGuards.set(guardKey, "ambiguous");
            const updatedSession: TapYetiPaymentSession = {
              ...record,
              status: "ambiguous",
              ...(validCallsId ? { pendingCallsId: validCallsId } : {}),
              ...(txHash ? { revertedTxHash: txHash } : {}),
            };
            saveSecretFreeSessionMetadata(resolvedStorage, updatedSession, nowMs);

            if (
              txHash &&
              (executeResult.statusCode === 500 ||
                executeResult.statusCode === 600)
            ) {
              return {
                ok: true,
                outcome: "needs_backend_verification",
                txHash,
                statusCode: executeResult.statusCode,
                ...(validCallsId ? { callsId: validCallsId } : {}),
                error:
                  "Relay reported an on-chain failure status with a Celo transaction hash. Verifying the transaction receipt on Celo Mainnet backend to determine whether merchant settlement occurred...",
                updatedSession,
              };
            }

            return {
              ok: true,
              outcome: "ambiguous",
              ...(validCallsId ? { callsId: validCallsId } : {}),
              ...(txHash ? { txHash } : {}),
              error:
                "The relay reported an ambiguous or incomplete execution outcome. Retry is locked because the transaction may still have settled — check confirmation status or verify on Celo Mainnet.",
              updatedSession,
            };
          }

          if (executeResult.status === "CONFIRMED" && txHash) {
            sessionExecutionGuards.set(guardKey, "executed");
            const updatedSession: TapYetiPaymentSession = {
              ...record,
              status: "executed",
              pendingCallsId: undefined,
              executedAtSec: Math.floor(nowMs / 1000),
              executedTxHash: txHash,
            };
            return {
              ok: true,
              outcome: "confirmed",
              txHash,
              executeResult,
              updatedSession,
            };
          }

          if (validCallsId) {
            sessionExecutionGuards.set(guardKey, "pending_confirmation");
            const updatedSession: TapYetiPaymentSession = {
              ...record,
              status: "pending_confirmation",
              pendingCallsId: validCallsId,
            };
            saveSecretFreeSessionMetadata(resolvedStorage, updatedSession, nowMs);
            return {
              ok: true,
              outcome: "pending_confirmation",
              callsId: validCallsId,
              executeResult,
              updatedSession,
            };
          }

          sessionExecutionGuards.set(guardKey, "ambiguous");
          const updatedSession: TapYetiPaymentSession = {
            ...record,
            status: "ambiguous",
          };
          saveSecretFreeSessionMetadata(resolvedStorage, updatedSession, nowMs);
          return {
            ok: true,
            outcome: "ambiguous",
            error:
              "Relay returned neither a Celo transaction hash nor a valid bundle ID. Retry is locked — check invoice status on Celo Mainnet before attempting another payment.",
            updatedSession,
          };
        } catch (err) {
          // CRITICAL: NEVER delete the replay guard or pending-invoice lock when `client.execute` throws!
          sessionExecutionGuards.set(guardKey, "ambiguous");
          const updatedSession: TapYetiPaymentSession = {
            ...record,
            status: "ambiguous",
          };
          saveSecretFreeSessionMetadata(resolvedStorage, updatedSession, nowMs);
          return {
            ok: true,
            outcome: "ambiguous",
            error: `Payment submission outcome is uncertain (${formatAltanaUiError(err)}). Retry is locked because the transaction may have reached the Celo relay — check on-chain and invoice status before retrying.`,
            updatedSession,
          };
        }
      },
    });
  } catch {
    sessionExecutionGuards.delete(guardKey);
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      error:
        "Could not acquire browser cross-tab execution lock for this invoice. No payment was submitted.",
    };
  }

  if (!lockResult.acquired) {
    sessionExecutionGuards.delete(guardKey);
    if (lockResult.reason === "busy") {
      return {
        ok: false,
        code: "PENDING_EXECUTION_EXISTS",
        error:
          "Another tab is currently executing a payment for this invoice. Reconcile its status before attempting another payment.",
      };
    }
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      error:
        "Browser Web Locks API and same-origin localStorage are required for coordinated payment execution. Enable site storage and use a supported browser before paying.",
    };
  }

  return lockResult.value;
}

export type BackendVerifyClassification =
  | "pending"
  | "settled"
  | "reverted_no_transfer"
  | "ambiguous";

/**
 * Classifies actual HTTP responses from TapYeti's `POST /api/payments/verify`
 * endpoint (`src/app/api/payments/verify/route.ts` + `verifyOnchainPaymentEvidence`):
 * - `202` + `{ pending: true }` -> `"pending"` (tx not mined yet).
 * - `200` + `{ verified: true }` -> `"settled"` (authoritative on-chain settlement).
 * - `400` + `{ code: "TX_REVERTED" }` -> `"reverted_no_transfer"` (outer receipt `0x0`).
 * - `400` + `{ code: "RECIPIENT_MISMATCH" }` on `"USDT"` ONLY when
 *   `verifiedAltanaBundleTx === true` (tied to the exact verified Altana/Porto
 *   Orchestrator bundle where outer receipt `0x1` had zero merchant USD₮ `Transfer`
 *   logs). Defaults to `"ambiguous"` for Browser Wallet, manual verification, and
 *   unlinked/lost-response hashes.
 * - `400` + `{ code: "AMOUNT_MISMATCH" }` on `"USDT"` -> `"ambiguous"`! (A verified
 *   USD₮ transfer to the merchant ALREADY occurred for a different amount, so invoice
 *   locks MUST be preserved to prevent duplicate payment.)
 * - NEVER classifies `"CELO"` `RECIPIENT_MISMATCH`/`AMOUNT_MISMATCH`, generic `400`
 *   without `code`, `409`, `429`, `5xx`, or malformed bodies as `reverted_no_transfer`!
 */
export function classifyBackendVerifyResponse(params: {
  readonly httpStatus: number;
  readonly body:
    | {
        readonly verified?: unknown;
        readonly pending?: unknown;
        readonly code?: unknown;
        readonly error?: unknown;
      }
    | null
    | undefined;
  readonly assetSymbol: AssetSymbol;
  readonly verifiedAltanaBundleTx?: boolean;
}): BackendVerifyClassification {
  const { httpStatus, body, assetSymbol, verifiedAltanaBundleTx } = params;

  if (!body || typeof body !== "object") {
    return "ambiguous";
  }

  if (httpStatus === 202 && body.pending === true) {
    return "pending";
  }

  if (httpStatus >= 200 && httpStatus < 300 && body.verified === true) {
    return "settled";
  }

  if (httpStatus === 400 && typeof body.code === "string") {
    if (body.code === "TX_REVERTED") {
      return "reverted_no_transfer";
    }
    if (
      assetSymbol === "USDT" &&
      body.code === "RECIPIENT_MISMATCH" &&
      verifiedAltanaBundleTx === true
    ) {
      return "reverted_no_transfer";
    }
  }

  return "ambiguous";
}

/**
 * Finalizes session state and clears pending storage/locks ONLY AFTER TapYeti's
 * backend `/api/payments/verify` endpoint has authoritatively settled the invoice
 * (`outcome: "settled"`) or rejected a Celo transaction as having no merchant
 * transfer / reverted inner call (`outcome: "reverted_no_transfer"`).
 */
export function finalizeSessionAfterBackendVerification(params: {
  readonly walletAddress: Address;
  readonly invoicePublicId: string;
  readonly keyHash: Hex;
  readonly txHash: Hex;
  readonly outcome: "settled" | "reverted_no_transfer";
  readonly sessionRecord?: TapYetiPaymentSession | null;
  readonly storage?: StorageLike | null;
  readonly nowMs?: number;
}): TapYetiPaymentSession | null {
  const nowMs = params.nowMs ?? Date.now();
  const guardKey = params.keyHash.toLowerCase();

  if (params.outcome === "settled") {
    sessionExecutionGuards.set(guardKey, "executed");
    clearModulePendingInvoiceLock(
      params.walletAddress,
      params.invoicePublicId,
      params.keyHash
    );
    if (params.storage) {
      removeSecretFreeSessionMetadata(
        params.storage,
        params.walletAddress,
        params.keyHash
      );
    }
    if (!params.sessionRecord) return null;
    return {
      ...params.sessionRecord,
      status: "executed",
      pendingCallsId: undefined,
      executedAtSec: Math.floor(nowMs / 1000),
      executedTxHash: params.txHash,
    };
  }

  // Backend confirmed the on-chain tx did NOT transfer payment to merchant (e.g.,
  // Porto Orchestrator outer tx 0x1 with reverted inner call): lock this session key
  // permanently as `reverted`, clear invoice pending lock so a fresh session is allowed.
  sessionExecutionGuards.set(guardKey, "reverted");
  clearModulePendingInvoiceLock(
    params.walletAddress,
    params.invoicePublicId,
    params.keyHash
  );
  if (params.storage) {
    updateStoredSessionExecutionState(
      params.storage,
      params.walletAddress,
      params.keyHash,
      {
        executionState: "reverted",
        pendingCallsId: undefined,
        revertedTxHash: params.txHash,
      }
    );
  }
  if (!params.sessionRecord) return null;
  return {
    ...params.sessionRecord,
    status: "reverted",
    pendingCallsId: undefined,
    revertedTxHash: params.txHash,
  };
}

export type PendingReconciliationOutcome =
  | {
      readonly status: "confirmed";
      readonly txHash: Hex;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "needs_backend_verification";
      readonly statusCode?: number;
      readonly txHash: Hex;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "already_settled";
      readonly invoice: PublicPaymentRequest;
      readonly txHash?: Hex;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "pending";
      readonly statusCode?: number;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "failed_reverted";
      readonly statusCode?: number;
      readonly txHash?: Hex;
      readonly canAuthorizeFreshSession: boolean;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "failed_dropped";
      readonly statusCode?: number;
      readonly canRetry: boolean;
      readonly canAuthorizeFreshSession: boolean;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "ambiguous";
      readonly statusCode?: number;
      readonly txHash?: Hex;
      readonly error: string;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly status: "error";
      readonly error: string;
    };

type RawRelayReceipt = {
  readonly chainId?: number | string;
  readonly transactionHash?: string;
  readonly status?: number | string;
};

function parseReceiptChainId(raw: number | string | undefined): number | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? raw.startsWith("0x") || raw.startsWith("0X")
          ? Number.parseInt(raw, 16)
          : Number(raw)
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : -1;
}

function parseReceiptSuccessState(
  raw: number | string | undefined
): "success" | "reverted" | "malformed" {
  if (raw === 1 || raw === "1" || raw === "0x1" || raw === "0x01" || raw === "success") {
    return "success";
  }
  if (raw === 0 || raw === "0" || raw === "0x0" || raw === "0x00" || raw === "reverted") {
    return "reverted";
  }
  return "malformed";
}

function selectCeloReceipt(receipts: readonly RawRelayReceipt[]): {
  readonly kind: "matched" | "chain_id_absent" | "wrong_chain_only" | "none";
  readonly receipt?: RawRelayReceipt;
} {
  if (receipts.length === 0) {
    return { kind: "none" };
  }

  for (const r of receipts) {
    if (parseReceiptChainId(r.chainId) === CELO_MAINNET_CHAIN_ID) {
      return { kind: "matched", receipt: r };
    }
  }

  // Only allow fallback when chainId is genuinely absent (NOT tagged with a different chain)
  const untagged = receipts.find((r) => parseReceiptChainId(r.chainId) === null);
  if (untagged) {
    return { kind: "chain_id_absent", receipt: untagged };
  }

  return { kind: "wrong_chain_only" };
}

/**
 * Reads authoritative Celo Mainnet on-chain execution evidence for a session key:
 * - `accountHasKey`: whether the session key is still authorized on the account.
 * - `getNonce(laneForKeyHash(keyHash))`: 2D lane counter (`0n` means zero intents
 *   signed by this session key have executed on Celo Mainnet).
 * - `spendInfos(keyHash)`: cumulative spend recorded on-chain for this key (`0n`
 *   means zero value/fees have been debited under this session key).
 */
export async function readOnchainSessionExecutionEvidence(params: {
  readonly walletAddress: Address;
  readonly keyHash: Hex;
  readonly publicClient?: PublicClient;
}): Promise<SessionOnchainExecutionEvidence> {
  const publicClient = params.publicClient ?? createCeloReadPublicClient();
  const walletAddress = getAddress(params.walletAddress);
  const lane = computeAltanaAppNonceLane(params.keyHash);

  const [keyStillAuthorized, rawNonce, rawSpendInfos] = await Promise.all([
    accountHasKey(publicClient, walletAddress, params.keyHash),
    publicClient.readContract({
      address: walletAddress,
      abi: ITHACA_ACCOUNT_AUDIT_ABI,
      functionName: "getNonce",
      args: [lane],
    }),
    publicClient.readContract({
      address: walletAddress,
      abi: ITHACA_ACCOUNT_AUDIT_ABI,
      functionName: "spendInfos",
      args: [params.keyHash],
    }),
  ]);

  const laneNonceCounter = rawNonce & NONCE_COUNTER_MASK_64;
  let totalOnchainSpent = BigInt(0);
  for (const info of rawSpendInfos) {
    totalOnchainSpent += info.spent + info.currentSpent;
  }

  return {
    keyStillAuthorized,
    laneNonceCounter,
    totalOnchainSpent,
  };
}

/**
 * Queries TapYeti's backend `/api/payments/[publicId]/status` endpoint to check
 * whether the invoice is still `pending` (not settled via another path).
 */
export async function fetchBackendInvoiceStatus(params: {
  readonly invoicePublicId: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<BackendInvoiceStatusCheck> {
  if (!isValidPublicInvoiceId(params.invoicePublicId)) {
    return { ok: false, error: "Invalid payment request identifier." };
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `/api/payments/${encodeURIComponent(params.invoicePublicId)}/status`,
      { method: "GET", cache: "no-store" }
    );
    if (!res.ok) {
      return {
        ok: false,
        error: `Backend payment status check failed (HTTP ${res.status}).`,
      };
    }
    const body = (await res.json()) as {
      invoice?: PublicPaymentRequest;
      error?: string;
    };
    if (!body.invoice || body.invoice.public_id !== params.invoicePublicId) {
      return {
        ok: false,
        error: body.error ?? "Backend returned an invalid payment status payload.",
      };
    }
    return { ok: true, invoice: body.invoice };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "Could not reach backend payment status endpoint.",
    };
  }
}

async function verifyDroppedOrAmbiguousSafety(params: {
  readonly walletAddress: Address;
  readonly keyHash: Hex;
  readonly invoicePublicId: string;
  readonly publicClient?: PublicClient;
  readonly readExecutionEvidence?: (args: {
    readonly walletAddress: Address;
    readonly keyHash: Hex;
  }) => Promise<SessionOnchainExecutionEvidence>;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly fetchImpl?: typeof fetch;
}): Promise<
  | { readonly safeNotExecuted: true; readonly keyStillAuthorized: boolean }
  | { readonly alreadySettled: true; readonly invoice: PublicPaymentRequest }
  | { readonly safeNotExecuted: false; readonly reason: string }
> {
  // 1. Check backend invoice state first (fast & catches external settlement)
  const backendCheck = params.checkBackendInvoiceStatus
    ? await params.checkBackendInvoiceStatus(params.invoicePublicId)
    : await fetchBackendInvoiceStatus({
        invoicePublicId: params.invoicePublicId,
        fetchImpl: params.fetchImpl,
      });

  if (!backendCheck.ok) {
    return {
      safeNotExecuted: false,
      reason: `Could not verify backend invoice status (${backendCheck.error}). Keeping retry locked.`,
    };
  }

  if (backendCheck.invoice.status === "paid") {
    return { alreadySettled: true, invoice: backendCheck.invoice };
  }

  if (backendCheck.invoice.status !== "pending" || backendCheck.invoice.tx_hash) {
    return {
      safeNotExecuted: false,
      reason: `Invoice is no longer open (${backendCheck.invoice.status}).`,
    };
  }

  // 2. Check authoritative on-chain session evidence on Celo Mainnet RPC
  let evidence: SessionOnchainExecutionEvidence;
  try {
    evidence = params.readExecutionEvidence
      ? await params.readExecutionEvidence({
          walletAddress: params.walletAddress,
          keyHash: params.keyHash,
        })
      : await readOnchainSessionExecutionEvidence({
          walletAddress: params.walletAddress,
          keyHash: params.keyHash,
          publicClient: params.publicClient ?? createCeloReadPublicClient(),
        });
  } catch (err) {
    return {
      safeNotExecuted: false,
      reason: `Could not verify on-chain session nonce/spend on Celo Mainnet (${formatAltanaUiError(err)}). Keeping retry locked.`,
    };
  }

  if (evidence.laneNonceCounter > BigInt(0) || evidence.totalOnchainSpent > BigInt(0)) {
    return {
      safeNotExecuted: false,
      reason:
        "On-chain Celo account state shows this session key already executed or spent funds. Retry remains permanently locked — verify transaction status on Celoscan or submit the transaction hash below.",
    };
  }

  return {
    safeNotExecuted: true,
    keyStillAuthorized: evidence.keyStillAuthorized,
  };
}

/**
 * Safely reconciles a `pending_confirmation` or `ambiguous` Altana relay bundle
 * via standard EIP-5792 `wallet_getCallsStatus` on `CELO.relayUrl` combined with
 * Celo Mainnet RPC (`publicClient`) and backend invoice-status verification:
 * - Never marks an invoice paid directly (always delegates to `/api/payments/verify`).
 * - Handles Porto/Orchestrator EIP-5792 `500`/`600` bundles where the outer EVM
 *   receipt has `status: "0x1"` via `needs_backend_verification` (never falsely
 *   marking `executed` or clearing storage before backend verification!).
 * - Accepts Celo receipts ONLY when `chainId === 42220`, or when `chainId` is absent
 *   AND verified on Celo Mainnet via `publicClient.getTransactionReceipt`.
 * - Allows a *fresh* session key after a dropped/ambiguous submission ONLY when the
 *   old session key is revoked or expired on-chain AND `laneNonceCounter === 0`,
 *   `totalOnchainSpent === 0`, and backend invoice is `pending` with no `tx_hash`.
 */
export async function reconcilePendingSessionExecution(params: {
  readonly sessionRecord: TapYetiPaymentSession;
  readonly publicClient?: PublicClient;
  readonly relayUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly readExecutionEvidence?: (args: {
    readonly walletAddress: Address;
    readonly keyHash: Hex;
  }) => Promise<SessionOnchainExecutionEvidence>;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly readCeloTxReceipt?: (txHash: Hex) => Promise<{
    readonly status: "success" | "reverted";
  } | null>;
  readonly storage?: StorageLike | null;
  readonly nowMs?: number;
}): Promise<PendingReconciliationOutcome> {
  const { sessionRecord } = params;
  const nowMs = params.nowMs ?? Date.now();
  const guardKey = sessionRecord.keyHash.toLowerCase();
  const callsId = sessionRecord.pendingCallsId;

  // Ambiguous execution without a `callsId` (e.g., thrown error or crash mid-submission,
  // or post-revocation reconciliation when no callsId was returned):
  if (!callsId || !isHex(callsId)) {
    const safety = await verifyDroppedOrAmbiguousSafety({
      walletAddress: sessionRecord.walletAddress,
      keyHash: sessionRecord.keyHash,
      invoicePublicId: sessionRecord.invoicePublicId,
      publicClient: params.publicClient,
      readExecutionEvidence: params.readExecutionEvidence,
      checkBackendInvoiceStatus: params.checkBackendInvoiceStatus,
      fetchImpl: params.fetchImpl,
    });

    if ("alreadySettled" in safety) {
      sessionExecutionGuards.set(guardKey, "executed");
      clearModulePendingInvoiceLock(
        sessionRecord.walletAddress,
        sessionRecord.invoicePublicId,
        sessionRecord.keyHash
      );
      const settledHash = normalizeTxHash(safety.invoice.tx_hash) ?? undefined;
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: "executed",
        pendingCallsId: undefined,
        ...(settledHash ? { executedTxHash: settledHash } : {}),
      };
      if (params.storage) {
        removeSecretFreeSessionMetadata(
          params.storage,
          sessionRecord.walletAddress,
          sessionRecord.keyHash
        );
      }
      return {
        status: "already_settled",
        invoice: safety.invoice,
        ...(settledHash ? { txHash: settledHash } : {}),
        updatedSession,
      };
    }

    if (!safety.safeNotExecuted) {
      sessionExecutionGuards.set(guardKey, "ambiguous");
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: "ambiguous",
      };
      if (params.storage) {
        saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
      }
      return {
        status: "ambiguous",
        error: safety.reason,
        updatedSession,
      };
    }

    // Without a callsId, a signed intent could STILL be sitting in relay mempool
    // until this session key is proven revoked on-chain (`accountHasKey === false`)
    // OR genuinely expired (with valid positive expiry timestamps)!
    const nowSec = Math.floor(nowMs / 1000);
    const hasValidExpiry =
      Number.isInteger(sessionRecord.expiresAtSec) &&
      sessionRecord.expiresAtSec > 0 &&
      Number.isInteger(sessionRecord.session.expiry) &&
      sessionRecord.session.expiry > 0;
    const isGenuinelyExpired =
      hasValidExpiry &&
      (nowSec >= sessionRecord.expiresAtSec ||
        nowSec >= sessionRecord.session.expiry);
    const keyInactiveOnchain = !safety.keyStillAuthorized || isGenuinelyExpired;

    if (keyInactiveOnchain) {
      sessionExecutionGuards.delete(guardKey);
      clearModulePendingInvoiceLock(
        sessionRecord.walletAddress,
        sessionRecord.invoicePublicId,
        sessionRecord.keyHash
      );
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: !safety.keyStillAuthorized ? "revoked" : "expired",
        pendingCallsId: undefined,
      };
      if (params.storage) {
        removeSecretFreeSessionMetadata(
          params.storage,
          sessionRecord.walletAddress,
          sessionRecord.keyHash
        );
      }
      return {
        status: "failed_dropped",
        canRetry: false,
        canAuthorizeFreshSession: true,
        error:
          "Verified on-chain (old key inactive, nonce 0, spent 0) and on TapYeti backend (pending) that no execution occurred. You may safely authorize a fresh scoped session.",
        updatedSession,
      };
    }

    sessionExecutionGuards.set(guardKey, "ambiguous");
    const updatedSession: TapYetiPaymentSession = {
      ...sessionRecord,
      status: "ambiguous",
    };
    if (params.storage) {
      saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
    }
    return {
      status: "ambiguous",
      error: sessionRecord.keyRevoked
        ? "Local metadata marks this key revoked, but Celo Mainnet RPC still reports the session key as authorized on-chain. Keeping invoice locked until on-chain revocation confirms or the session expires."
        : "No bundle ID was returned by the relay. On-chain checks show no execution yet, but the key is still active — revoke this session first to guarantee the prior intent cannot settle, then reconcile again.",
      updatedSession,
    };
  }

  const relayUrl = params.relayUrl ?? CELO.relayUrl;
  if (!relayUrl) {
    return {
      status: "error",
      error: "Altana relay URL is not configured for Celo Mainnet.",
    };
  }

  const fetchImpl = params.fetchImpl ?? fetch;

  try {
    const response = await fetchImpl(relayUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "wallet_getCallsStatus",
        params: [callsId],
      }),
      cache: "no-store",
    });

    if (!response.ok) {
      return {
        status: "error",
        error: `Relay status check failed (HTTP ${response.status}). Retry shortly.`,
      };
    }

    const rpc = (await response.json()) as {
      result?: {
        status?: number | string;
        receipts?: RawRelayReceipt[];
      };
      error?: { message?: string };
    };

    if (rpc.error || !rpc.result) {
      return {
        status: "error",
        error:
          rpc.error?.message ??
          "Relay returned an unexpected bundle status payload.",
      };
    }

    const rawStatus = rpc.result.status;
    const statusCode =
      typeof rawStatus === "number" ? rawStatus : undefined;
    const receipts = Array.isArray(rpc.result.receipts)
      ? rpc.result.receipts
      : [];

    const selected = selectCeloReceipt(receipts);

    // Reject cross-chain-only receipts immediately (never accept non-42220 receipts!)
    if (selected.kind === "wrong_chain_only") {
      sessionExecutionGuards.set(guardKey, "ambiguous");
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: "ambiguous",
      };
      if (params.storage) {
        saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
      }
      return {
        status: "ambiguous",
        statusCode,
        error:
          "Relay returned receipts only for a non-Celo chain (expected Celo Mainnet 42220). Retry remains locked — verify status on Celo Mainnet.",
        updatedSession,
      };
    }

    const celoReceipt = selected.receipt;
    const txHash = normalizeTxHash(celoReceipt?.transactionHash);
    let receiptState = celoReceipt
      ? parseReceiptSuccessState(celoReceipt.status)
      : null;

    // If receipt had no `chainId`, verify on Celo Mainnet RPC (`42220`) that this txHash
    // actually exists on Celo and inspect its authoritative on-chain status!
    if (selected.kind === "chain_id_absent" && txHash) {
      try {
        const celoOnchainReceipt = params.readCeloTxReceipt
          ? await params.readCeloTxReceipt(txHash)
          : await (params.publicClient ?? createCeloReadPublicClient())
              .getTransactionReceipt({ hash: txHash })
              .then((r) => ({ status: r.status }))
              .catch(() => null);

        if (!celoOnchainReceipt) {
          sessionExecutionGuards.set(guardKey, "ambiguous");
          const updatedSession: TapYetiPaymentSession = {
            ...sessionRecord,
            status: "ambiguous",
          };
          if (params.storage) {
            saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
          }
          return {
            status: "ambiguous",
            statusCode,
            txHash,
            error:
              "Relay receipt omitted chainId and could not be verified on Celo Mainnet RPC (42220). Retry remains locked.",
            updatedSession,
          };
        }
        receiptState = celoOnchainReceipt.status;
      } catch {
        sessionExecutionGuards.set(guardKey, "ambiguous");
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "ambiguous",
        };
        if (params.storage) {
          saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
        }
        return {
          status: "ambiguous",
          statusCode,
          txHash,
          error:
            "Could not confirm untagged relay receipt on Celo Mainnet RPC. Retry remains locked.",
          updatedSession,
        };
      }
    }

    // Band 1: EIP-5792 200–299 (or "CONFIRMED")
    if (
      (statusCode !== undefined && statusCode >= 200 && statusCode < 300) ||
      rawStatus === "CONFIRMED"
    ) {
      if (!celoReceipt || !txHash || receiptState === "malformed") {
        sessionExecutionGuards.set(guardKey, "ambiguous");
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "ambiguous",
        };
        if (params.storage) {
          saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
        }
        return {
          status: "ambiguous",
          statusCode,
          ...(txHash ? { txHash } : {}),
          error:
            "Relay reported confirmation without a valid Celo Mainnet receipt status. Retry remains locked — check Celoscan or verify manually.",
          updatedSession,
        };
      }

      if (receiptState === "reverted") {
        sessionExecutionGuards.set(guardKey, "reverted");
        clearModulePendingInvoiceLock(
          sessionRecord.walletAddress,
          sessionRecord.invoicePublicId,
          sessionRecord.keyHash
        );
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "reverted",
          pendingCallsId: undefined,
          revertedTxHash: txHash,
        };
        if (params.storage) {
          saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
        }
        const backendCheck = params.checkBackendInvoiceStatus
          ? await params.checkBackendInvoiceStatus(sessionRecord.invoicePublicId)
          : await fetchBackendInvoiceStatus({
              invoicePublicId: sessionRecord.invoicePublicId,
              fetchImpl: params.fetchImpl,
            });
        return {
          status: "failed_reverted",
          statusCode,
          txHash,
          canAuthorizeFreshSession:
            backendCheck.ok && backendCheck.invoice.status === "pending",
          error:
            "The Celo Mainnet transaction receipt shows a revert (status 0x0). Revoke this session and authorize a fresh session if you still want to pay.",
          updatedSession,
        };
      }

      // Outer receipt succeeded under EIP-5792 200–299: hand `txHash` to backend
      // `/api/payments/verify` for authoritative merchant settlement verification.
      // Do NOT clear pending storage until backend verification settles!
      sessionExecutionGuards.set(guardKey, "executed");
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: "executed",
        pendingCallsId: undefined,
        executedAtSec: Math.floor(nowMs / 1000),
        executedTxHash: txHash,
      };
      return {
        status: "confirmed",
        txHash,
        updatedSession,
      };
    }

    // Band 2: EIP-5792 300–699 (or "FAILED")
    if (
      (statusCode !== undefined && statusCode >= 300 && statusCode < 700) ||
      rawStatus === "FAILED"
    ) {
      if (receipts.length > 0) {
        // CRITICAL (Porto Orchestrator / AA semantics): Under EIP-5792 500 or 600,
        // the outer Orchestrator EVM receipt commonly has `status === "0x1"` EVEN WHEN
        // the inner merchant transfer reverted! NEVER mark `"executed"` or clear storage
        // on outer receipt success alone — route through backend `/api/payments/verify`!
        if (receiptState === "success" && txHash) {
          sessionExecutionGuards.set(guardKey, "ambiguous");
          const updatedSession: TapYetiPaymentSession = {
            ...sessionRecord,
            status: "ambiguous",
            revertedTxHash: txHash,
          };
          if (params.storage) {
            saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
          }
          return {
            status: "needs_backend_verification",
            statusCode,
            txHash,
            error:
              "Relay reported a failed/partial bundle (500/600) whose outer Celo transaction succeeded (0x1). Independently verifying merchant transfer logs on Celo Mainnet backend...",
            updatedSession,
          };
        }

        // Complete outer EVM revert (receipt status 0x0 with valid txHash and not partial 6xx)
        if (
          receiptState === "reverted" &&
          txHash &&
          (statusCode === undefined || statusCode < 600)
        ) {
          sessionExecutionGuards.set(guardKey, "reverted");
          clearModulePendingInvoiceLock(
            sessionRecord.walletAddress,
            sessionRecord.invoicePublicId,
            sessionRecord.keyHash
          );
          const updatedSession: TapYetiPaymentSession = {
            ...sessionRecord,
            status: "reverted",
            pendingCallsId: undefined,
            revertedTxHash: txHash,
          };
          if (params.storage) {
            saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
          }
          const backendCheck = params.checkBackendInvoiceStatus
            ? await params.checkBackendInvoiceStatus(sessionRecord.invoicePublicId)
            : await fetchBackendInvoiceStatus({
                invoicePublicId: sessionRecord.invoicePublicId,
                fetchImpl: params.fetchImpl,
              });
          return {
            status: "failed_reverted",
            statusCode,
            txHash,
            canAuthorizeFreshSession:
              backendCheck.ok && backendCheck.invoice.status === "pending",
            error:
              "The submitted Celo transaction reverted on-chain (status 0x0). Retry on this key is locked — inspect on Celoscan, revoke this session, or authorize a fresh session.",
            updatedSession,
          };
        }

        // Partial failure (6xx) or malformed receipt -> stay ambiguous!
        sessionExecutionGuards.set(guardKey, "ambiguous");
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "ambiguous",
          ...(txHash ? { revertedTxHash: txHash } : {}),
        };
        if (params.storage) {
          saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
        }
        return {
          status: "ambiguous",
          statusCode,
          ...(txHash ? { txHash } : {}),
          error:
            "Relay reported a partial or malformed on-chain failure. Retry remains locked — inspect the transaction on Celoscan before taking further action.",
          updatedSession,
        };
      }

      // Zero receipts on 300–699: NEVER trust relay failure alone!
      // Require BOTH on-chain Celo nonce/spend verification AND backend invoice check.
      const safety = await verifyDroppedOrAmbiguousSafety({
        walletAddress: sessionRecord.walletAddress,
        keyHash: sessionRecord.keyHash,
        invoicePublicId: sessionRecord.invoicePublicId,
        publicClient: params.publicClient,
        readExecutionEvidence: params.readExecutionEvidence,
        checkBackendInvoiceStatus: params.checkBackendInvoiceStatus,
        fetchImpl: params.fetchImpl,
      });

      if ("alreadySettled" in safety) {
        sessionExecutionGuards.set(guardKey, "executed");
        clearModulePendingInvoiceLock(
          sessionRecord.walletAddress,
          sessionRecord.invoicePublicId,
          sessionRecord.keyHash
        );
        const settledHash = normalizeTxHash(safety.invoice.tx_hash) ?? undefined;
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "executed",
          pendingCallsId: undefined,
          ...(settledHash ? { executedTxHash: settledHash } : {}),
        };
        if (params.storage) {
          removeSecretFreeSessionMetadata(
            params.storage,
            sessionRecord.walletAddress,
            sessionRecord.keyHash
          );
        }
        return {
          status: "already_settled",
          invoice: safety.invoice,
          ...(settledHash ? { txHash: settledHash } : {}),
          updatedSession,
        };
      }

      if (!safety.safeNotExecuted) {
        sessionExecutionGuards.set(guardKey, "ambiguous");
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "ambiguous",
        };
        if (params.storage) {
          saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
        }
        return {
          status: "ambiguous",
          statusCode,
          error: safety.reason,
          updatedSession,
        };
      }

      // CRITICAL (Batch 4H / C1+M2): Local `keyRevoked: true` NEVER proves the key is
      // revoked on-chain. Unlock a fresh session ONLY when on-chain `accountHasKey`
      // returns `false` OR valid positive expiry timestamps have genuinely elapsed!
      const nowSec = Math.floor(nowMs / 1000);
      const hasValidExpiry =
        Number.isInteger(sessionRecord.expiresAtSec) &&
        sessionRecord.expiresAtSec > 0 &&
        Number.isInteger(sessionRecord.session.expiry) &&
        sessionRecord.session.expiry > 0;
      const isGenuinelyExpired =
        hasValidExpiry &&
        (nowSec >= sessionRecord.expiresAtSec ||
          nowSec >= sessionRecord.session.expiry);
      const keyInactiveOnchain = !safety.keyStillAuthorized || isGenuinelyExpired;

      if (keyInactiveOnchain) {
        // Old key is authoritatively revoked (`accountHasKey === false`) or genuinely
        // expired on-chain AND nonce=0, spent=0, backend=pending -> safe to unlock!
        sessionExecutionGuards.delete(guardKey);
        clearModulePendingInvoiceLock(
          sessionRecord.walletAddress,
          sessionRecord.invoicePublicId,
          sessionRecord.keyHash
        );
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: !safety.keyStillAuthorized ? "revoked" : "expired",
          pendingCallsId: undefined,
        };
        if (params.storage) {
          removeSecretFreeSessionMetadata(
            params.storage,
            sessionRecord.walletAddress,
            sessionRecord.keyHash
          );
        }

        return {
          status: "failed_dropped",
          statusCode,
          canRetry: false,
          canAuthorizeFreshSession: true,
          error:
            "Verified on-chain (old key inactive, nonce 0, spent 0) and on TapYeti backend that the dropped bundle never executed. You may safely authorize a fresh session.",
          updatedSession,
        };
      }

      // On-chain `accountHasKey` STILL returns `true` and expiry has NOT genuinely elapsed:
      // If local metadata claims `keyRevoked: true` (e.g. lagging RPC, reorged revoke, or
      // tampered storage), NEVER unlock fresh session OR retry — stay strictly `ambiguous`!
      if (sessionRecord.keyRevoked || !hasValidExpiry) {
        sessionExecutionGuards.set(guardKey, "ambiguous");
        const updatedSession: TapYetiPaymentSession = {
          ...sessionRecord,
          status: "ambiguous",
        };
        if (params.storage) {
          saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
        }
        return {
          status: "ambiguous",
          statusCode,
          error: sessionRecord.keyRevoked
            ? "Local metadata marks this session key revoked, but Celo Mainnet RPC still reports the key as authorized on-chain. Keeping the invoice locked until on-chain revocation confirms or the session expires."
            : "Session expiry metadata is uncertain while Celo Mainnet RPC still reports the key as authorized on-chain. Keeping the invoice locked.",
          updatedSession,
        };
      }

      // Key is genuinely active on-chain, unexpired, never revoked, nonce=0, spent=0:
      // same-key retry is replay-safe on its 2D nonce lane, while fresh-key grants stay locked!
      sessionExecutionGuards.delete(guardKey);
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: "active",
        pendingCallsId: undefined,
      };
      if (params.storage) {
        saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
      }
      return {
        status: "failed_dropped",
        statusCode,
        canRetry: true,
        canAuthorizeFreshSession: false,
        error:
          "Verified on-chain (nonce 0, spent 0) and on TapYeti backend that the dropped bundle never executed. You may safely retry with this same session key or revoke it first.",
        updatedSession,
      };
    }

    // 1xx or unknown code: keep polling, stay pending
    // Even if `keyRevoked` is true, wait for relay finality OR check on-chain once finalized
    return {
      status: "pending",
      statusCode,
      updatedSession: sessionRecord,
    };
  } catch (err) {
    return {
      status: "error",
      error: formatAltanaUiError(err),
    };
  }
}

/**
 * Reconciles a persisted secret-free pending/ambiguous session record restored
 * after a page refresh or opened in another tab (where the ephemeral private key
 * no longer exists in memory).
 *
 * Unlocks new session grants for the invoice ONLY once the original execution is
 * proven settled, reverted, or unable to settle (old key revoked/expired on-chain
 * AND zero lane nonce AND zero spend AND backend invoice still pending).
 */
export async function reconcileRecoveredPendingMetadata(params: {
  readonly metadata: StoredTapYetiSessionMetadata;
  readonly publicClient?: PublicClient;
  readonly relayUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly readExecutionEvidence?: (args: {
    readonly walletAddress: Address;
    readonly keyHash: Hex;
  }) => Promise<SessionOnchainExecutionEvidence>;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly readCeloTxReceipt?: (txHash: Hex) => Promise<{
    readonly status: "success" | "reverted";
  } | null>;
  readonly storage?: StorageLike | null;
  readonly nowMs?: number;
}): Promise<
  | { readonly status: "confirmed"; readonly txHash: Hex }
  | { readonly status: "needs_backend_verification"; readonly txHash: Hex; readonly statusCode?: number; readonly error: string }
  | { readonly status: "already_settled"; readonly invoice: PublicPaymentRequest; readonly txHash?: Hex }
  | { readonly status: "pending"; readonly statusCode?: number }
  | { readonly status: "failed_reverted"; readonly txHash?: Hex; readonly canAuthorizeFreshSession: boolean; readonly error: string }
  | { readonly status: "cleared_not_executed"; readonly canAuthorizeFreshSession: true; readonly message: string }
  | { readonly status: "ambiguous"; readonly txHash?: Hex; readonly error: string }
  | { readonly status: "error"; readonly error: string }
> {
  const { metadata } = params;
  const feeMeta = getHardFeeCap(metadata.feeToken);
  const maxFeeAtomic = BigInt(metadata.maxFeeAllowanceAtomic);

  // Build a non-executable synthetic session record purely for reconciliation (never executed)
  const syntheticSession: TapYetiPaymentSession = {
    session: {
      walletAddress: metadata.walletAddress,
      signer: undefined as unknown as Signer,
      publicKey: metadata.publicKey,
      permissions: {},
      expiry: metadata.expiresAtSec,
    },
    walletAddress: metadata.walletAddress,
    keyHash: metadata.keyHash,
    keyId: metadata.keyId,
    chainId: CELO_MAINNET_CHAIN_ID,
    invoicePublicId: metadata.invoicePublicId,
    merchantName: metadata.merchantName,
    recipientAddress: metadata.recipientAddress,
    assetSymbol: metadata.assetSymbol,
    tokenAddress: metadata.tokenAddress,
    amountAtomic: BigInt(metadata.amountAtomic),
    amountDisplay: metadata.amountDisplay,
    feeToken: metadata.feeToken,
    feeTokenSymbol: feeMeta?.symbol ?? "CELO",
    feeTokenDecimals: feeMeta?.decimals ?? 18,
    maxFeeAllowanceAtomic: maxFeeAtomic,
    maxFeeAllowanceDisplay: formatMaxFeeCeilingDisplay(
      maxFeeAtomic,
      feeMeta?.decimals ?? 18
    ),
    separateFeeToken:
      metadata.assetSymbol === "USDT" &&
      getAddress(metadata.feeToken) === NATIVE_TOKEN,
    grantedAtSec: metadata.grantedAtSec,
    expiresAtSec: metadata.expiresAtSec,
    grantTxHash: metadata.grantTxHash,
    status: metadata.executionState ?? "pending_confirmation",
    keyRevoked: metadata.keyRevoked,
    pendingCallsId: metadata.pendingCallsId,
    revertedTxHash: metadata.revertedTxHash,
  };

  const res = await reconcilePendingSessionExecution({
    sessionRecord: syntheticSession,
    publicClient: params.publicClient,
    relayUrl: params.relayUrl,
    fetchImpl: params.fetchImpl,
    readExecutionEvidence: params.readExecutionEvidence,
    checkBackendInvoiceStatus: params.checkBackendInvoiceStatus,
    readCeloTxReceipt: params.readCeloTxReceipt,
    storage: null, // Handle storage updates explicitly below since synthetic session lacks live signer
    nowMs: params.nowMs,
  });

  if (res.status === "confirmed") {
    // Keep storage entry until backend `/api/payments/verify` confirms settlement
    // via `finalizeSessionAfterBackendVerification`!
    return { status: "confirmed", txHash: res.txHash };
  }

  if (res.status === "needs_backend_verification") {
    if (params.storage) {
      updateStoredSessionExecutionState(
        params.storage,
        metadata.walletAddress,
        metadata.keyHash,
        {
          executionState: "ambiguous",
          keyRevoked: metadata.keyRevoked,
          pendingCallsId: metadata.pendingCallsId,
          revertedTxHash: res.txHash,
        }
      );
    }
    return {
      status: "needs_backend_verification",
      txHash: res.txHash,
      statusCode: res.statusCode,
      error: res.error,
    };
  }

  if (res.status === "already_settled") {
    clearModulePendingInvoiceLock(
      metadata.walletAddress,
      metadata.invoicePublicId,
      metadata.keyHash
    );
    if (params.storage) {
      removeSecretFreeSessionMetadata(
        params.storage,
        metadata.walletAddress,
        metadata.keyHash
      );
    }
    return {
      status: "already_settled",
      invoice: res.invoice,
      ...(res.txHash ? { txHash: res.txHash } : {}),
    };
  }

  if (res.status === "failed_reverted") {
    clearModulePendingInvoiceLock(
      metadata.walletAddress,
      metadata.invoicePublicId,
      metadata.keyHash
    );
    if (params.storage) {
      updateStoredSessionExecutionState(
        params.storage,
        metadata.walletAddress,
        metadata.keyHash,
        {
          executionState: "reverted",
          keyRevoked: metadata.keyRevoked,
          pendingCallsId: undefined,
          revertedTxHash: res.txHash,
        }
      );
    }
    return {
      status: "failed_reverted",
      ...(res.txHash ? { txHash: res.txHash } : {}),
      canAuthorizeFreshSession: res.canAuthorizeFreshSession,
      error: res.error,
    };
  }

  if (res.status === "failed_dropped") {
    // CRITICAL (M2): Because the ephemeral key is lost after refresh, the customer
    // would have to grant a NEW session key on a DIFFERENT 2D nonce lane.
    // ONLY unlock fresh session authorization if `canAuthorizeFreshSession === true`
    // (old key is already revoked or expired on-chain AND nonce=0, spent=0, backend=pending)!
    if (!res.canAuthorizeFreshSession) {
      if (params.storage) {
        updateStoredSessionExecutionState(
          params.storage,
          metadata.walletAddress,
          metadata.keyHash,
          {
            executionState: "ambiguous",
            keyRevoked: metadata.keyRevoked,
            pendingCallsId: metadata.pendingCallsId,
          }
        );
      }
      return {
        status: "ambiguous",
        error:
          "Relay dropped the bundle and on-chain nonce/spend are 0, but the previous session key is still active on-chain. Revoke the previous key first to guarantee its signed intent cannot settle before authorizing a fresh session.",
      };
    }

    clearModulePendingInvoiceLock(
      metadata.walletAddress,
      metadata.invoicePublicId,
      metadata.keyHash
    );
    if (params.storage) {
      removeSecretFreeSessionMetadata(
        params.storage,
        metadata.walletAddress,
        metadata.keyHash
      );
    }
    return {
      status: "cleared_not_executed",
      canAuthorizeFreshSession: true,
      message:
        "Verified on-chain (old key inactive, nonce 0, spent 0) and on TapYeti backend (pending) that the previous bundle never executed. You may safely authorize a fresh session.",
    };
  }

  if (res.status === "ambiguous") {
    if (params.storage) {
      updateStoredSessionExecutionState(
        params.storage,
        metadata.walletAddress,
        metadata.keyHash,
        {
          executionState: "ambiguous",
          keyRevoked: metadata.keyRevoked,
          pendingCallsId: metadata.pendingCallsId,
          ...(res.txHash ? { revertedTxHash: res.txHash } : {}),
        }
      );
    }
    return {
      status: "ambiguous",
      ...(res.txHash ? { txHash: res.txHash } : {}),
      error: res.error,
    };
  }

  if (res.status === "pending") {
    return { status: "pending", statusCode: res.statusCode };
  }

  return { status: "error", error: res.error };
}

export type SessionRevocationOutcome =
  | {
      readonly ok: true;
      readonly alreadyRevoked: boolean;
      readonly pendingReconciliationRequired: boolean;
      readonly revokeTxHash?: Hex;
      readonly updatedSession: TapYetiPaymentSession;
    }
  | {
      readonly ok: false;
      readonly code: TapYetiAuthorizationErrorCode;
      readonly error: string;
    };

/**
 * Revokes an Altana session key on-chain on Celo Mainnet via `client.revokeSession`,
 * requiring the customer's admin signer (passkey).
 *
 * CRITICAL (C1): If this session had an unresolved `pending_confirmation` or
 * `ambiguous` submission (or `pendingCallsId`), revocation prevents *future* use
 * but does NOT prove an already-submitted bundle failed to mine before revocation!
 * Therefore, revocation PRESERVES `pendingCallsId`, storage metadata, and the
 * pending-invoice lock, marks `keyRevoked: true`, and keeps the session in
 * `"ambiguous"` until post-revocation reconciliation proves `nonce === 0`,
 * `spent === 0`, and backend invoice `pending`.
 */
export async function revokeTapYetiPaymentSession(params: {
  readonly client: Pick<AltanaClientLike, "revokeSession">;
  readonly wallet: Wallet;
  readonly signer: Signer;
  readonly sessionRecord: TapYetiPaymentSession | null | undefined;
  readonly feeToken?: Address | readonly Address[];
  readonly storage?: StorageLike | null;
  readonly onStatus?: (
    status: RevokeSessionStatus,
    detail?: SessionStatusDetail
  ) => void;
  readonly nowMs?: number;
}): Promise<SessionRevocationOutcome> {
  const { sessionRecord } = params;
  const nowMs = params.nowMs ?? Date.now();

  if (!sessionRecord || !sessionRecord.session) {
    return {
      ok: false,
      code: "SESSION_MISSING",
      error: "No session is active to revoke.",
    };
  }

  const guardKey = sessionRecord.keyHash.toLowerCase();
  const guardState = getSessionExecutionGuardState(sessionRecord.keyHash);
  const hadUnresolvedSubmission =
    sessionRecord.status === "pending_confirmation" ||
    sessionRecord.status === "ambiguous" ||
    Boolean(sessionRecord.pendingCallsId) ||
    guardState === "pending_confirmation" ||
    guardState === "ambiguous";

  if (sessionRecord.status === "revoked" || sessionRecord.keyRevoked) {
    return {
      ok: true,
      alreadyRevoked: true,
      pendingReconciliationRequired: hadUnresolvedSubmission,
      revokeTxHash: sessionRecord.revokeTxHash,
      updatedSession: sessionRecord,
    };
  }

  try {
    const result = await params.client.revokeSession({
      wallet: params.wallet,
      signer: params.signer,
      session: sessionRecord.session,
      chainId: CELO_MAINNET_CHAIN_ID,
      ...(params.feeToken ? { feeToken: params.feeToken } : {}),
      ...(params.onStatus ? { onStatus: params.onStatus } : {}),
    });

    if (result.status !== "revoked") {
      const failedLeg = result.legs.find((leg) => leg.status === "FAILED");
      return {
        ok: false,
        code: "REVOKE_FAILED",
        error:
          failedLeg?.reason ??
          "Could not confirm session revocation on Celo Mainnet.",
      };
    }

    if (hadUnresolvedSubmission) {
      // NEVER delete pendingCallsId, storage metadata, or pending-invoice lock!
      sessionExecutionGuards.set(guardKey, "ambiguous");
      addModulePendingInvoiceLock(
        sessionRecord.walletAddress,
        sessionRecord.invoicePublicId,
        sessionRecord.keyHash
      );
      const updatedSession: TapYetiPaymentSession = {
        ...sessionRecord,
        status: "ambiguous",
        keyRevoked: true,
        revokedAtSec: Math.floor(nowMs / 1000),
        revokeTxHash: result.transactionHash,
      };
      if (params.storage) {
        saveSecretFreeSessionMetadata(params.storage, updatedSession, nowMs);
      }
      return {
        ok: true,
        alreadyRevoked: false,
        pendingReconciliationRequired: true,
        revokeTxHash: result.transactionHash,
        updatedSession,
      };
    }

    sessionExecutionGuards.delete(guardKey);
    clearModulePendingInvoiceLock(
      sessionRecord.walletAddress,
      sessionRecord.invoicePublicId,
      sessionRecord.keyHash
    );
    if (params.storage) {
      removeSecretFreeSessionMetadata(
        params.storage,
        sessionRecord.walletAddress,
        sessionRecord.keyHash
      );
    }

    const updatedSession: TapYetiPaymentSession = {
      ...sessionRecord,
      status: "revoked",
      keyRevoked: true,
      pendingCallsId: undefined,
      revokedAtSec: Math.floor(nowMs / 1000),
      revokeTxHash: result.transactionHash,
    };

    return {
      ok: true,
      alreadyRevoked: false,
      pendingReconciliationRequired: false,
      revokeTxHash: result.transactionHash,
      updatedSession,
    };
  } catch (err) {
    return {
      ok: false,
      code: "REVOKE_FAILED",
      error: formatAltanaUiError(err),
    };
  }
}

/**
 * Revokes an on-chain session key discovered after page refresh/reconnect using
 * only its bare secp256k1 `publicKey` (no ephemeral private key required!).
 *
 * CRITICAL (C1): If stored metadata indicates an unresolved `pending_confirmation`
 * or `ambiguous` submission for this key, NEVER erase `pendingCallsId` or the
 * pending-invoice lock — mark `keyRevoked: true` and require post-revocation
 * reconciliation before allowing a fresh session!
 */
const UNCOMPRESSED_SECP256K1_PUBKEY_PATTERN = /^0x04[0-9a-fA-F]{128}$/;

export async function revokeRecoveredOnchainSession(params: {
  readonly client: Pick<AltanaClientLike, "revokeSession">;
  readonly wallet: Wallet;
  readonly signer: Signer;
  readonly publicKey: Hex;
  readonly keyHash: Hex;
  readonly feeToken?: Address | readonly Address[];
  readonly storage?: StorageLike | null;
  readonly onStatus?: (
    status: RevokeSessionStatus,
    detail?: SessionStatusDetail
  ) => void;
}): Promise<
  | {
      readonly ok: true;
      readonly pendingReconciliationRequired: boolean;
      readonly revokeTxHash?: Hex;
    }
  | {
      readonly ok: false;
      readonly code: TapYetiAuthorizationErrorCode;
      readonly error: string;
    }
> {
  if (
    !UNCOMPRESSED_SECP256K1_PUBKEY_PATTERN.test(params.publicKey) ||
    !isHex(params.keyHash)
  ) {
    return {
      ok: false,
      code: "SESSION_INVALID",
      error:
        "Full uncompressed secp256k1 session public key metadata is required to revoke this key via SDK.",
    };
  }

  const guardKey = params.keyHash.toLowerCase();
  const existingStored = params.storage
    ? loadSecretFreeSessionMetadata(params.storage, params.wallet.address).find(
        (item) => item.keyHash.toLowerCase() === guardKey
      )
    : undefined;
  const guardState = getSessionExecutionGuardState(params.keyHash);
  const hadUnresolvedSubmission = Boolean(
    existingStored &&
      (existingStored.executionState === "pending_confirmation" ||
        existingStored.executionState === "ambiguous" ||
        Boolean(existingStored.pendingCallsId))
  ) || guardState === "pending_confirmation" || guardState === "ambiguous";

  try {
    const result = await params.client.revokeSession({
      wallet: params.wallet,
      signer: params.signer,
      session: params.publicKey,
      chainId: CELO_MAINNET_CHAIN_ID,
      ...(params.feeToken ? { feeToken: params.feeToken } : {}),
      ...(params.onStatus ? { onStatus: params.onStatus } : {}),
    });

    if (result.status !== "revoked") {
      const failedLeg = result.legs.find((leg) => leg.status === "FAILED");
      return {
        ok: false,
        code: "REVOKE_FAILED",
        error:
          failedLeg?.reason ??
          "Could not confirm session revocation on Celo Mainnet.",
      };
    }

    if (hadUnresolvedSubmission) {
      sessionExecutionGuards.set(guardKey, "ambiguous");
      if (existingStored) {
        addModulePendingInvoiceLock(
          params.wallet.address,
          existingStored.invoicePublicId,
          params.keyHash
        );
      }
      if (params.storage) {
        updateStoredSessionExecutionState(
          params.storage,
          params.wallet.address,
          params.keyHash,
          {
            executionState: "ambiguous",
            keyRevoked: true,
            pendingCallsId: existingStored?.pendingCallsId,
            revertedTxHash: existingStored?.revertedTxHash,
          }
        );
      }
      return {
        ok: true,
        pendingReconciliationRequired: true,
        revokeTxHash: result.transactionHash,
      };
    }

    sessionExecutionGuards.delete(guardKey);
    if (existingStored) {
      clearModulePendingInvoiceLock(
        params.wallet.address,
        existingStored.invoicePublicId,
        params.keyHash
      );
    }
    if (params.storage) {
      removeSecretFreeSessionMetadata(
        params.storage,
        params.wallet.address,
        params.keyHash
      );
    }

    return {
      ok: true,
      pendingReconciliationRequired: false,
      revokeTxHash: result.transactionHash,
    };
  } catch (err) {
    return {
      ok: false,
      code: "REVOKE_FAILED",
      error: formatAltanaUiError(err),
    };
  }
}

function isStoredMetadataRecord(
  value: unknown
): value is StoredTapYetiSessionMetadata {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;

  // Strictly forbid any private key or signer material in persisted storage
  if (
    "signer" in obj ||
    "privateKey" in obj ||
    "_privateKey" in obj ||
    "credential" in obj
  ) {
    return false;
  }

  if (
    obj.executionState !== undefined &&
    obj.executionState !== "active" &&
    obj.executionState !== "pending_confirmation" &&
    obj.executionState !== "ambiguous" &&
    obj.executionState !== "reverted"
  ) {
    return false;
  }

  if (obj.keyRevoked !== undefined && typeof obj.keyRevoked !== "boolean") {
    return false;
  }

  if (
    obj.pendingCallsId !== undefined &&
    (typeof obj.pendingCallsId !== "string" || !isHex(obj.pendingCallsId))
  ) {
    return false;
  }

  if (
    obj.revertedTxHash !== undefined &&
    (typeof obj.revertedTxHash !== "string" || !normalizeTxHash(obj.revertedTxHash))
  ) {
    return false;
  }

  return (
    obj.version === 1 &&
    typeof obj.walletAddress === "string" &&
    isAddress(obj.walletAddress) &&
    typeof obj.publicKey === "string" &&
    isHex(obj.publicKey) &&
    typeof obj.keyHash === "string" &&
    isHex(obj.keyHash) &&
    typeof obj.keyId === "string" &&
    isHex(obj.keyId) &&
    obj.chainId === CELO_MAINNET_CHAIN_ID &&
    typeof obj.invoicePublicId === "string" &&
    isValidPublicInvoiceId(obj.invoicePublicId) &&
    typeof obj.merchantName === "string" &&
    obj.merchantName.length > 0 &&
    typeof obj.recipientAddress === "string" &&
    isAddress(obj.recipientAddress) &&
    (obj.assetSymbol === "USDT" || obj.assetSymbol === "CELO") &&
    (obj.tokenAddress === null ||
      (typeof obj.tokenAddress === "string" && isAddress(obj.tokenAddress))) &&
    typeof obj.amountAtomic === "string" &&
    /^[1-9]\d*$/.test(obj.amountAtomic) &&
    typeof obj.amountDisplay === "string" &&
    typeof obj.feeToken === "string" &&
    isAddress(obj.feeToken) &&
    typeof obj.maxFeeAllowanceAtomic === "string" &&
    /^\d+$/.test(obj.maxFeeAllowanceAtomic) &&
    typeof obj.grantedAtSec === "number" &&
    Number.isInteger(obj.grantedAtSec) &&
    typeof obj.expiresAtSec === "number" &&
    Number.isInteger(obj.expiresAtSec) &&
    obj.expiresAtSec > 0 &&
    typeof obj.serializedSession === "object" &&
    obj.serializedSession !== null &&
    !("signer" in (obj.serializedSession as Record<string, unknown>))
  );
}

function isUnresolvedStoredEntry(item: StoredTapYetiSessionMetadata): boolean {
  return (
    item.executionState === "pending_confirmation" ||
    item.executionState === "ambiguous" ||
    Boolean(item.pendingCallsId)
  );
}

/**
 * Persists strictly secret-free session metadata (built via SDK `serializeSession`)
 * for cross-tab/post-refresh revocation and reconciliation. Never stores signer
 * or key secrets. Applies short-TTL pruning for old non-pending entries and caps
 * storage at 10 entries (prioritizing unresolved pending/ambiguous records).
 */
export function saveSecretFreeSessionMetadata(
  storage: StorageLike,
  record: TapYetiPaymentSession,
  nowMs = Date.now()
): {
  readonly entry: StoredTapYetiSessionMetadata;
  readonly persisted: boolean;
  readonly reason?: "corrupt_storage" | "capacity_exceeded" | "write_error";
} {
  const executionState: StoredTapYetiSessionMetadata["executionState"] =
    record.status === "pending_confirmation" ||
    record.status === "ambiguous" ||
    record.status === "reverted"
      ? record.status
      : "active";

  const entry: StoredTapYetiSessionMetadata = {
    version: 1,
    walletAddress: getAddress(record.walletAddress),
    publicKey: record.session.publicKey,
    keyHash: record.keyHash,
    keyId: record.keyId,
    chainId: CELO_MAINNET_CHAIN_ID,
    invoicePublicId: record.invoicePublicId,
    merchantName: record.merchantName,
    recipientAddress: getAddress(record.recipientAddress),
    assetSymbol: record.assetSymbol,
    tokenAddress: record.tokenAddress ? getAddress(record.tokenAddress) : null,
    amountAtomic: record.amountAtomic.toString(),
    amountDisplay: record.amountDisplay,
    feeToken: getAddress(record.feeToken),
    maxFeeAllowanceAtomic: record.maxFeeAllowanceAtomic.toString(),
    grantedAtSec: record.grantedAtSec,
    expiresAtSec: record.expiresAtSec,
    executionState,
    ...(record.keyRevoked ? { keyRevoked: true } : {}),
    ...(record.grantTxHash ? { grantTxHash: record.grantTxHash } : {}),
    ...(record.pendingCallsId ? { pendingCallsId: record.pendingCallsId } : {}),
    ...(record.revertedTxHash ? { revertedTxHash: record.revertedTxHash } : {}),
    serializedSession: serializeSession(record.session),
  };

  try {
    const nowSec = Math.floor(nowMs / 1000);
    const readRes = readAllValidatedStoredSessions(storage);
    if (!readRes.ok) {
      // NEVER overwrite corrupt storage automatically; preserve recoverability!
      return { entry, persisted: false, reason: "corrupt_storage" };
    }
    const existing = readRes.records;
    const filtered = existing.filter((item) => {
      const same =
        item.walletAddress.toLowerCase() ===
          entry.walletAddress.toLowerCase() &&
        item.keyHash.toLowerCase() === entry.keyHash.toLowerCase();
      if (same) return false;
      // Short-TTL prune stale non-pending entries (>1h past expiry), NEVER prune unresolved pending!
      if (
        !isUnresolvedStoredEntry(item) &&
        nowSec - item.expiresAtSec > MAX_STORED_NON_PENDING_TTL_SEC
      ) {
        return false;
      }
      return true;
    });

    const combined = [entry, ...filtered];
    // NEVER evict unresolved pending/ambiguous records! Refuse new writes if > MAX_STORED_SESSION_ENTRIES
    // or if all MAX_STORED_SESSION_ENTRIES slots are already occupied by unresolved records.
    const unresolved = combined.filter(isUnresolvedStoredEntry);
    if (unresolved.length > MAX_STORED_SESSION_ENTRIES) {
      return { entry, persisted: false, reason: "capacity_exceeded" };
    }
    const others = combined.filter((item) => !isUnresolvedStoredEntry(item));
    const remainingSlots = MAX_STORED_SESSION_ENTRIES - unresolved.length;
    if (!isUnresolvedStoredEntry(entry) && remainingSlots <= 0) {
      return { entry, persisted: false, reason: "capacity_exceeded" };
    }
    const next = [...unresolved, ...others.slice(0, remainingSlots)];
    storage.setItem(TAPYETI_ALTANA_SESSION_STORAGE_KEY, JSON.stringify(next));
    return { entry, persisted: true };
  } catch {
    return { entry, persisted: false, reason: "write_error" };
  }
}

function updateStoredSessionExecutionState(
  storage: StorageLike,
  walletAddress: Address,
  keyHash: Hex,
  patch: {
    readonly executionState: StoredTapYetiSessionMetadata["executionState"];
    readonly keyRevoked?: boolean | undefined;
    readonly pendingCallsId?: Hex | undefined;
    readonly revertedTxHash?: Hex | undefined;
  }
): boolean {
  try {
    const normalizedWallet = getAddress(walletAddress).toLowerCase();
    const normalizedKeyHash = keyHash.toLowerCase();
    const readRes = readAllValidatedStoredSessions(storage);
    if (!readRes.ok) {
      return false;
    }
    const next = readRes.records.map((entry) => {
      if (
        entry.walletAddress.toLowerCase() !== normalizedWallet ||
        entry.keyHash.toLowerCase() !== normalizedKeyHash
      ) {
        return entry;
      }
      const updated: StoredTapYetiSessionMetadata = {
        ...entry,
        executionState: patch.executionState,
        ...(patch.keyRevoked !== undefined
          ? { keyRevoked: patch.keyRevoked }
          : {}),
        ...(patch.pendingCallsId
          ? { pendingCallsId: patch.pendingCallsId }
          : { pendingCallsId: undefined }),
        ...(patch.revertedTxHash
          ? { revertedTxHash: patch.revertedTxHash }
          : {}),
      };
      return updated;
    });
    storage.setItem(TAPYETI_ALTANA_SESSION_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly reads and validates persisted Altana session metadata from `localStorage`.
 * Fails closed (`{ ok: false }`) if storage read throws, JSON is corrupt, payload
 * is not an array, or ANY entry fails schema validation.
 */
export function readAllValidatedStoredSessions(
  storage: StorageLike | null | undefined
): StoredRecordsReadResult<StoredTapYetiSessionMetadata> {
  if (!storage) {
    return {
      ok: false,
      error: "Browser localStorage is unavailable to read persisted Altana session state.",
    };
  }
  try {
    const raw = storage.getItem(TAPYETI_ALTANA_SESSION_STORAGE_KEY);
    if (raw === null || raw === "") {
      return { ok: true, records: [] };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        error: "Persisted Altana session storage is corrupted (expected an array).",
      };
    }
    const validated: StoredTapYetiSessionMetadata[] = [];
    for (const item of parsed) {
      if (!isStoredMetadataRecord(item)) {
        return {
          ok: false,
          error:
            "Persisted Altana session storage contains an invalid or corrupted record.",
        };
      }
      validated.push(item);
    }
    return { ok: true, records: validated };
  } catch {
    return {
      ok: false,
      error:
        "Persisted Altana session storage could not be read or contains corrupt JSON.",
    };
  }
}

export function loadSecretFreeSessionMetadata(
  storage: StorageLike,
  walletAddress: Address
): StoredTapYetiSessionMetadata[] {
  const res = readAllValidatedStoredSessions(storage);
  if (!res.ok) {
    return [];
  }
  const normalized = getAddress(walletAddress).toLowerCase();
  return res.records.filter(
    (entry) => entry.walletAddress.toLowerCase() === normalized
  );
}

export function removeSecretFreeSessionMetadata(
  storage: StorageLike,
  walletAddress: Address,
  keyHash: Hex
): void {
  try {
    const readRes = readAllValidatedStoredSessions(storage);
    if (!readRes.ok) {
      // NEVER overwrite or delete corrupt storage automatically
      return;
    }
    const normalizedWallet = getAddress(walletAddress).toLowerCase();
    const normalizedKeyHash = keyHash.toLowerCase();
    const next = readRes.records.filter(
      (entry) =>
        !(
          entry.walletAddress.toLowerCase() === normalizedWallet &&
          entry.keyHash.toLowerCase() === normalizedKeyHash
        )
    );
    if (next.length === 0) {
      storage.removeItem(TAPYETI_ALTANA_SESSION_STORAGE_KEY);
    } else {
      storage.setItem(TAPYETI_ALTANA_SESSION_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage cleanup errors
  }
}

/**
 * Authoritatively discovers active non-admin session keys on-chain via SDK `getKeys`
 * and enriches them with any validated secret-free stored TapYeti metadata.
 * Storage is NEVER treated as proof of authorization — only keys present and
 * unexpired on-chain are returned.
 *
 * Preserves any unresolved `pending_confirmation` / `ambiguous` storage records
 * even if the key itself expired or was revoked on-chain, so post-refresh/cross-tab
 * pending reconciliation can never be silently dropped.
 */
export async function reconcileActiveOnchainSessions(params: {
  readonly walletAddress: Address;
  readonly storage?: StorageLike | null;
  readonly readAccountKeys?: (
    walletAddress: Address
  ) => Promise<{
    readonly keys: readonly AccountKey[];
    readonly keyHashes: readonly Hex[];
  }>;
  readonly publicClient?: PublicClient;
  readonly nowMs?: number;
}): Promise<RecoveredOnchainSession[]> {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const walletAddress = getAddress(params.walletAddress);
  const stored = params.storage
    ? loadSecretFreeSessionMetadata(params.storage, walletAddress)
    : [];
  const storedByHash = new Map(
    stored.map((item) => [item.keyHash.toLowerCase(), item])
  );

  let onchain: {
    readonly keys: readonly AccountKey[];
    readonly keyHashes: readonly Hex[];
  };

  try {
    if (params.readAccountKeys) {
      onchain = await params.readAccountKeys(walletAddress);
    } else {
      const publicClient = params.publicClient ?? createCeloReadPublicClient();
      onchain = await getKeys(publicClient, walletAddress);
    }
  } catch {
    // Undelegated counterfactual wallet (no account code yet) or transient RPC read error:
    // never trust storage alone as proof of an active on-chain session.
    return [];
  }

  const active: RecoveredOnchainSession[] = [];
  const liveHashes = new Set<string>();

  for (let i = 0; i < onchain.keys.length; i++) {
    const key = onchain.keys[i];
    const keyHash = onchain.keyHashes[i];
    if (!key || !keyHash || key.isSuperAdmin) {
      continue;
    }
    if (key.expiry > 0 && nowSec >= key.expiry) {
      continue;
    }

    const lowerHash = keyHash.toLowerCase();
    liveHashes.add(lowerHash);
    const metadata = storedByHash.get(lowerHash) ?? null;

    const resolvedPublicKey = metadata?.publicKey ?? key.publicKey;
    active.push({
      walletAddress,
      keyHash,
      // Prefer stored full uncompressed secp256k1 publicKey when matched, falling back to on-chain key bytes
      publicKey: resolvedPublicKey,
      expiry: key.expiry,
      keyType: key.keyType,
      canExecute: false,
      canRevokeWithSdk: UNCOMPRESSED_SECP256K1_PUBKEY_PATTERN.test(
        resolvedPublicKey
      ),
      metadata,
    });
  }

  // Prune stale stored entries that no longer exist on-chain — EXCEPT unresolved
  // pending/ambiguous submissions which must stay available for post-refresh reconciliation!
  if (params.storage) {
    for (const item of stored) {
      if (!liveHashes.has(item.keyHash.toLowerCase()) && !isUnresolvedStoredEntry(item)) {
        removeSecretFreeSessionMetadata(
          params.storage,
          walletAddress,
          item.keyHash
        );
      }
    }
  }

  return active;
}

/**
 * Produces a strictly secret-free, JSON-safe export of a TapYeti Altana session
 * using the SDK's `serializeSession` helper (never includes private keys or signers).
 */
export function buildSafeSessionExport(
  record: TapYetiPaymentSession,
  nowMs = Date.now()
): TapYetiSafeSessionExport {
  return {
    serializedSession: serializeSession(record.session),
    keyHash: record.keyHash,
    keyId: record.keyId,
    chainId: record.chainId,
    invoicePublicId: record.invoicePublicId,
    merchantName: record.merchantName,
    recipientAddress: record.recipientAddress,
    assetSymbol: record.assetSymbol,
    tokenAddress: record.tokenAddress,
    amountAtomic: record.amountAtomic.toString(),
    amountDisplay: record.amountDisplay,
    feeToken: record.feeToken,
    maxFeeAllowanceAtomic: record.maxFeeAllowanceAtomic.toString(),
    status: getEffectiveTapYetiSessionStatus(record, nowMs),
    ...(record.keyRevoked ? { keyRevoked: true } : {}),
    grantedAtSec: record.grantedAtSec,
    expiresAtSec: record.expiresAtSec,
    ...(record.grantTxHash ? { grantTxHash: record.grantTxHash } : {}),
    ...(record.pendingCallsId ? { pendingCallsId: record.pendingCallsId } : {}),
    ...(record.revertedTxHash ? { revertedTxHash: record.revertedTxHash } : {}),
    ...(record.executedTxHash ? { executedTxHash: record.executedTxHash } : {}),
    ...(record.revokeTxHash ? { revokeTxHash: record.revokeTxHash } : {}),
  };
}

/**
 * Converts Altana SDK / WebAuthn / relay exceptions into concise user-facing guidance
 * without exposing raw internal debug dumps.
 */
export function formatAltanaUiError(err: unknown): string {
  const altanaErr = isAltanaError(err) ? err : altanaErrorOf(err);
  if (altanaErr) {
    return altanaErr.message;
  }

  if (err instanceof Error) {
    const lower = err.message.toLowerCase();
    if (
      lower.includes("notallowederror") ||
      lower.includes("aborted") ||
      lower.includes("cancelled") ||
      lower.includes("canceled") ||
      lower.includes("user rejected") ||
      lower.includes("user denied")
    ) {
      return "Passkey authorization was cancelled. No session was granted and no funds moved.";
    }
    return err.message;
  }

  return "Altana wallet operation could not be completed. Please try again.";
}

// ============================================================================
// Browser Wallet Pending-Payment Protection (Shared Invoice Execution Guard)
// ============================================================================

function isStoredBrowserWalletRecord(
  value: unknown
): value is StoredBrowserWalletPendingPayment {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;

  // Strictly forbid any private key, signer, mnemonic, or credential material
  if (
    "signer" in obj ||
    "privateKey" in obj ||
    "_privateKey" in obj ||
    "credential" in obj ||
    "mnemonic" in obj ||
    "seed" in obj
  ) {
    return false;
  }

  if (
    obj.state !== "pending_submission" &&
    obj.state !== "submitted" &&
    obj.state !== "ambiguous"
  ) {
    return false;
  }

  if (
    obj.txHash !== undefined &&
    (typeof obj.txHash !== "string" || !normalizeTxHash(obj.txHash))
  ) {
    return false;
  }

  return (
    obj.version === 1 &&
    typeof obj.attemptId === "string" &&
    obj.attemptId.length > 0 &&
    obj.attemptId.length <= 128 &&
    typeof obj.walletAddress === "string" &&
    isAddress(obj.walletAddress) &&
    obj.walletAddress.toLowerCase() !== ZERO_ADDRESS &&
    obj.chainId === CELO_MAINNET_CHAIN_ID &&
    typeof obj.invoicePublicId === "string" &&
    isValidPublicInvoiceId(obj.invoicePublicId) &&
    typeof obj.merchantName === "string" &&
    obj.merchantName.length > 0 &&
    typeof obj.recipientAddress === "string" &&
    isAddress(obj.recipientAddress) &&
    (obj.assetSymbol === "USDT" ||
      obj.assetSymbol === "CELO" ||
      obj.assetSymbol === "CNGN") &&
    (obj.tokenAddress === null ||
      (typeof obj.tokenAddress === "string" && isAddress(obj.tokenAddress))) &&
    typeof obj.amountAtomic === "string" &&
    /^[1-9]\d*$/.test(obj.amountAtomic) &&
    typeof obj.amountDisplay === "string" &&
    typeof obj.startedAtSec === "number" &&
    Number.isInteger(obj.startedAtSec) &&
    obj.startedAtSec > 0 &&
    typeof obj.updatedAtSec === "number" &&
    Number.isInteger(obj.updatedAtSec) &&
    obj.updatedAtSec > 0
  );
}

/**
 * Strictly reads and validates persisted Browser Wallet pending payment records.
 * Fails closed (`{ ok: false }`) if storage read throws, JSON is corrupt, payload
 * is not an array, or ANY record fails schema validation.
 */
export function readAllValidatedBrowserWalletPending(
  storage: StorageLike | null | undefined
): StoredRecordsReadResult<StoredBrowserWalletPendingPayment> {
  if (!storage) {
    return {
      ok: false,
      error:
        "Browser localStorage is unavailable to read persisted Browser Wallet payment state.",
    };
  }
  try {
    const raw = storage.getItem(TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY);
    if (raw === null || raw === "") {
      return { ok: true, records: [] };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        error:
          "Persisted Browser Wallet payment storage is corrupted (expected an array).",
      };
    }
    const validated: StoredBrowserWalletPendingPayment[] = [];
    for (const item of parsed) {
      if (!isStoredBrowserWalletRecord(item)) {
        return {
          ok: false,
          error:
            "Persisted Browser Wallet payment storage contains an invalid or corrupted record.",
        };
      }
      validated.push(item);
    }
    return { ok: true, records: validated };
  } catch {
    return {
      ok: false,
      error:
        "Persisted Browser Wallet payment storage could not be read or contains corrupt JSON.",
    };
  }
}

/**
 * Validates integrity of BOTH persisted payment/session storage keys before
 * allowing any new payment grant or submission. Fails closed on any read error,
 * corrupt JSON, non-array payload, or schema-invalid entry.
 */
export function checkPaymentStorageIntegrity(
  storage: StorageLike | null | undefined
): PaymentStorageIntegrityCheck {
  const altanaRes = readAllValidatedStoredSessions(storage);
  if (!altanaRes.ok) {
    return altanaRes;
  }
  const bwRes = readAllValidatedBrowserWalletPending(storage);
  if (!bwRes.ok) {
    return bwRes;
  }
  return {
    ok: true,
    altanaSessions: altanaRes.records,
    browserWalletPayments: bwRes.records,
  };
}

/**
 * Checks across ALL stored wallets in same-origin `localStorage` whether an
 * unresolved Browser Wallet payment submission exists for `invoicePublicId`.
 * Same-browser profile only (not cross-device).
 */
export function findAnyUnresolvedBrowserWalletPayments(
  storage: StorageLike | null | undefined,
  invoicePublicId: string
): StoredBrowserWalletPendingPayment[] {
  if (!storage || !isValidPublicInvoiceId(invoicePublicId)) {
    return [];
  }
  const res = readAllValidatedBrowserWalletPending(storage);
  if (!res.ok) {
    return [];
  }
  return res.records.filter(
    (item) => item.invoicePublicId === invoicePublicId
  );
}

/**
 * Unified invoice-level guard query across BOTH Altana Passkey Sessions and
 * Browser Wallet pending submissions (storage + in-memory module locks).
 *
 * FAIL-CLOSED: If `storage` is provided and either persisted payment store is
 * corrupt, unreadable, non-array, or contains an invalid record, returns `true`
 * so callers refuse new payments rather than failing open.
 */
export function hasAnyUnresolvedInvoiceExecution(
  storage: StorageLike | null | undefined,
  invoicePublicId: string,
  excludeLockId?: string
): boolean {
  if (!isValidPublicInvoiceId(invoicePublicId)) {
    return false;
  }
  if (hasModulePendingInvoiceLock(invoicePublicId, excludeLockId)) {
    return true;
  }
  const integrity = checkPaymentStorageIntegrity(storage);
  if (!integrity.ok) {
    return true;
  }
  const excluded = excludeLockId?.toLowerCase();
  const unresolvedAltana = integrity.altanaSessions.filter(
    (item) =>
      item.invoicePublicId === invoicePublicId &&
      isUnresolvedStoredEntry(item) &&
      (!excluded || item.keyHash.toLowerCase() !== excluded)
  );
  if (unresolvedAltana.length > 0) {
    return true;
  }
  const unresolvedBw = integrity.browserWalletPayments.filter(
    (item) =>
      item.invoicePublicId === invoicePublicId &&
      (!excluded || item.attemptId.toLowerCase() !== excluded)
  );
  return unresolvedBw.length > 0;
}

/**
 * Persists a secret-free Browser Wallet pending payment marker in same-origin
 * `localStorage` (up to `MAX_STORED_SESSION_ENTRIES` unresolved entries).
 * NEVER overwrites corrupt storage and NEVER evicts an existing unresolved marker:
 * refuses new writes (`reason: "capacity_exceeded"`) when capacity is full.
 */
export function saveBrowserWalletPendingPayment(
  storage: StorageLike,
  record: StoredBrowserWalletPendingPayment
): {
  readonly record: StoredBrowserWalletPendingPayment;
  readonly persisted: boolean;
  readonly reason?: "corrupt_storage" | "capacity_exceeded" | "write_error";
} {
  const normalizedTx = record.txHash ? normalizeTxHash(record.txHash) : null;
  const sanitized: StoredBrowserWalletPendingPayment = {
    version: 1,
    attemptId: record.attemptId,
    walletAddress: getAddress(record.walletAddress),
    chainId: CELO_MAINNET_CHAIN_ID,
    invoicePublicId: record.invoicePublicId,
    merchantName: record.merchantName,
    recipientAddress: getAddress(record.recipientAddress),
    assetSymbol: record.assetSymbol,
    tokenAddress: record.tokenAddress ? getAddress(record.tokenAddress) : null,
    amountAtomic: record.amountAtomic,
    amountDisplay: record.amountDisplay,
    state: record.state,
    startedAtSec: record.startedAtSec,
    updatedAtSec: record.updatedAtSec,
    ...(normalizedTx ? { txHash: normalizedTx } : {}),
  };

  try {
    const readRes = readAllValidatedBrowserWalletPending(storage);
    if (!readRes.ok) {
      // NEVER overwrite corrupt storage automatically; preserve recoverability!
      return { record: sanitized, persisted: false, reason: "corrupt_storage" };
    }
    const existing = readRes.records.filter(
      (item) =>
        !(
          item.invoicePublicId === sanitized.invoicePublicId &&
          item.attemptId.toLowerCase() === sanitized.attemptId.toLowerCase()
        )
    );
    // NEVER evict existing unresolved Browser Wallet markers when capacity is full!
    if (existing.length >= MAX_STORED_SESSION_ENTRIES) {
      return { record: sanitized, persisted: false, reason: "capacity_exceeded" };
    }
    const next = [sanitized, ...existing];
    storage.setItem(
      TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
      JSON.stringify(next)
    );
    return { record: sanitized, persisted: true };
  } catch {
    return { record: sanitized, persisted: false, reason: "write_error" };
  }
}

export function removeBrowserWalletPendingPayment(
  storage: StorageLike | null | undefined,
  invoicePublicId: string,
  attemptId: string
): void {
  if (!storage) return;
  try {
    const readRes = readAllValidatedBrowserWalletPending(storage);
    if (!readRes.ok) {
      // NEVER overwrite or delete corrupt storage automatically
      return;
    }
    const targetId = attemptId.toLowerCase();
    const next = readRes.records.filter(
      (item) =>
        !(
          item.invoicePublicId === invoicePublicId &&
          item.attemptId.toLowerCase() === targetId
        )
    );
    if (next.length === 0) {
      storage.removeItem(TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY);
    } else {
      storage.setItem(
        TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
        JSON.stringify(next)
      );
    }
  } catch {
    // Ignore storage cleanup errors
  }
}

function isExplicitWalletUserRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as {
    readonly code?: unknown;
    readonly name?: unknown;
    readonly cause?: { readonly code?: unknown; readonly name?: unknown };
  };
  return (
    obj.code === 4001 ||
    obj.name === "UserRejectedRequestError" ||
    obj.cause?.code === 4001 ||
    obj.cause?.name === "UserRejectedRequestError"
  );
}

/**
 * Executes a direct Browser Wallet payment under the EXACT SAME invoice-level
 * coordination guard used by Altana Passkey Sessions:
 * 1. Requires BOTH Web Locks API (`navigator.locks`) AND working same-origin
 *    `localStorage` — fails closed before wallet submission if either is unavailable.
 * 2. Blocks submission if ANY unresolved Altana OR Browser Wallet payment exists
 *    for this invoice across any tab or wallet in this browser profile.
 * 3. Verifies live backend invoice status (`GET /api/payments/[publicId]/status`)
 *    before initiating the wallet transaction when enabled.
 * 4. Persists a secret-free `pending_submission` marker AND acquires the shared
 *    in-memory invoice lock BEFORE calling `submitTransaction`.
 * 5. Immediately persists `txHash` (`state: "submitted"`) as soon as the wallet
 *    returns it.
 * 6. Retains the marker (`state: "ambiguous"`) and invoice lock if the wallet
 *    response is lost, times out, disconnects, or returns a malformed hash. Only
 *    explicit EIP-1193 user rejection (`code === 4001` / `UserRejectedRequestError`)
 *    before broadcast clears the pre-submission marker.
 *
 * Scope: same-origin tabs/windows in the same browser profile (not cross-device).
 */
export async function executeBrowserWalletPayment(params: {
  readonly invoice: PublicPaymentRequest;
  readonly walletAddress: Address;
  readonly submitTransaction: (
    payload: CheckoutTransactionPayload
  ) => Promise<Hex>;
  readonly storage?: StorageLike | null;
  readonly webLocks?: WebLockManagerLike | null;
  readonly verifyBackendBeforeExecute?: boolean;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}): Promise<BrowserWalletExecutionOutcome> {
  const { invoice } = params;
  const nowMs = params.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (!isValidPublicInvoiceId(invoice.public_id)) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: "Payment request identifier is invalid.",
    };
  }

  if (invoice.chain_id !== CELO_MAINNET_CHAIN_ID) {
    return {
      ok: false,
      code: "WRONG_CHAIN",
      error: "Browser Wallet checkout is restricted to Celo Mainnet (Chain ID 42220).",
    };
  }

  if (
    !params.walletAddress ||
    !isAddress(params.walletAddress) ||
    params.walletAddress.toLowerCase() === ZERO_ADDRESS
  ) {
    return {
      ok: false,
      code: "SESSION_INVALID",
      error: "A valid connected browser wallet address is required.",
    };
  }

  const walletAddress = getAddress(params.walletAddress);

  const effectiveStatus = getEffectivePaymentStatus(
    invoice.status,
    invoice.expires_at,
    nowMs
  );
  if (effectiveStatus !== "pending") {
    return {
      ok: false,
      code: "INVOICE_NOT_PAYABLE",
      error: "This payment request is no longer open for new payments.",
    };
  }

  const builtPayload = buildCheckoutPaymentPayload(invoice);
  if (!builtPayload.ok) {
    return {
      ok: false,
      code: "INVALID_INVOICE",
      error: builtPayload.error,
    };
  }

  const payload = builtPayload.payload;
  const resolvedStorage: StorageLike | null =
    params.storage !== undefined
      ? params.storage
      : getSafeSharedSessionStorage();

  const lockResult = await withCrossTabInvoiceLock<BrowserWalletExecutionOutcome>(
    {
      invoicePublicId: invoice.public_id,
      storage: resolvedStorage,
      webLocks: params.webLocks,
      run: async () => {
        if (!resolvedStorage) {
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error:
              "Browser Web Locks API and same-origin localStorage are required for coordinated payment execution.",
          };
        }

        // Fail closed if persisted Altana or Browser Wallet storage is corrupt/unreadable!
        const integrity = checkPaymentStorageIntegrity(resolvedStorage);
        if (!integrity.ok) {
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error: `${integrity.error} No transaction was initiated.`,
          };
        }

        // Re-check ALL unresolved Altana + Browser Wallet executions across all wallets/tabs
        if (
          hasAnyUnresolvedInvoiceExecution(resolvedStorage, invoice.public_id)
        ) {
          return {
            ok: false,
            code: "PENDING_EXECUTION_EXISTS",
            error:
              "An unresolved payment submission already exists for this invoice in this browser. Reconcile its status before attempting another payment.",
          };
        }

        // Verify backend invoice is still unpaid right before initiating wallet tx
        const shouldCheckBackend =
          params.verifyBackendBeforeExecute === true ||
          Boolean(params.checkBackendInvoiceStatus) ||
          (params.verifyBackendBeforeExecute !== false &&
            typeof window !== "undefined");

        if (shouldCheckBackend) {
          const backendCheck = params.checkBackendInvoiceStatus
            ? await params.checkBackendInvoiceStatus(invoice.public_id)
            : await fetchBackendInvoiceStatus({
                invoicePublicId: invoice.public_id,
                fetchImpl: params.fetchImpl,
              });

          if (!backendCheck.ok) {
            return {
              ok: false,
              code: "INVOICE_NOT_PAYABLE",
              error: `Could not verify invoice is still unpaid before submitting payment (${backendCheck.error}). No transaction was initiated.`,
            };
          }

          const liveStatus = getEffectivePaymentStatus(
            backendCheck.invoice.status,
            backendCheck.invoice.expires_at,
            nowMs
          );
          if (liveStatus !== "pending" || backendCheck.invoice.tx_hash) {
            return {
              ok: false,
              code: "INVOICE_NOT_PAYABLE",
              error:
                backendCheck.invoice.status === "paid"
                  ? "This invoice has already been paid and settled. No duplicate payment was submitted."
                  : `This payment request is no longer open (${liveStatus}). No transaction was initiated.`,
            };
          }
        }

        const attemptId = `bw_${nowMs}_${Math.random().toString(36).slice(2, 10)}`;
        const preSubmitRecord: StoredBrowserWalletPendingPayment = {
          version: 1,
          attemptId,
          walletAddress,
          chainId: CELO_MAINNET_CHAIN_ID,
          invoicePublicId: invoice.public_id,
          merchantName: invoice.merchant_name,
          recipientAddress: payload.recipient,
          assetSymbol: payload.assetSymbol,
          tokenAddress: payload.tokenAddress,
          amountAtomic: payload.amountAtomic.toString(),
          amountDisplay: payload.amountDisplay,
          state: "pending_submission",
          startedAtSec: nowSec,
          updatedAtSec: nowSec,
        };

        // Persist secret-free pending marker BEFORE initiating wallet transaction!
        const persisted = saveBrowserWalletPendingPayment(
          resolvedStorage,
          preSubmitRecord
        );
        if (!persisted.persisted) {
          return {
            ok: false,
            code: "STORAGE_UNAVAILABLE",
            error:
              persisted.reason === "capacity_exceeded"
                ? "Pending payment storage capacity is full. Reconcile existing unresolved payments before submitting a new payment."
                : persisted.reason === "corrupt_storage"
                  ? "Persisted payment storage is corrupted and cannot be trusted. No transaction was initiated."
                  : "Browser localStorage could not save the pre-submission safety marker. Enable site storage before paying so in-flight payments cannot be lost.",
          };
        }

        addModulePendingInvoiceLock(walletAddress, invoice.public_id, attemptId);

        try {
          const rawTxHash = await params.submitTransaction(payload);
          const normalized = normalizeTxHash(rawTxHash);
          if (!normalized) {
            const ambiguousRecord: StoredBrowserWalletPendingPayment = {
              ...persisted.record,
              state: "ambiguous",
              updatedAtSec: Math.floor(Date.now() / 1000),
            };
            saveBrowserWalletPendingPayment(resolvedStorage, ambiguousRecord);
            return {
              ok: true,
              outcome: "ambiguous",
              record: ambiguousRecord,
              error:
                "Wallet returned an unexpected transaction hash. Retry is locked — check your wallet activity on Celoscan and reconcile before paying again.",
            };
          }

          const submittedRecord: StoredBrowserWalletPendingPayment = {
            ...persisted.record,
            state: "submitted",
            txHash: normalized,
            updatedAtSec: Math.floor(Date.now() / 1000),
          };
          saveBrowserWalletPendingPayment(resolvedStorage, submittedRecord);

          return {
            ok: true,
            outcome: "submitted",
            txHash: normalized,
            record: submittedRecord,
          };
        } catch (err) {
          // Only clear on explicit EIP-1193 user rejection before broadcast.
          // Timeouts, network errors, lost responses, and generic RPC errors MUST
          // retain the pending marker and invoice lock!
          if (isExplicitWalletUserRejection(err)) {
            clearModulePendingInvoiceLock(
              walletAddress,
              invoice.public_id,
              attemptId
            );
            removeBrowserWalletPendingPayment(
              resolvedStorage,
              invoice.public_id,
              attemptId
            );
            return {
              ok: false,
              code: "USER_REJECTED",
              error: "Payment cancelled in your wallet. No funds were sent.",
            };
          }

          const ambiguousRecord: StoredBrowserWalletPendingPayment = {
            ...persisted.record,
            state: "ambiguous",
            updatedAtSec: Math.floor(Date.now() / 1000),
          };
          saveBrowserWalletPendingPayment(resolvedStorage, ambiguousRecord);

          const detail =
            err instanceof Error
              ? err.message
              : "Wallet response was lost or timed out.";
          return {
            ok: true,
            outcome: "ambiguous",
            record: ambiguousRecord,
            error: `Wallet submission outcome is uncertain (${detail}). Retry is locked because the transaction may have been broadcast — reconcile invoice status or verify your transaction hash on Celo Mainnet before retrying.`,
          };
        }
      },
    }
  );

  if (!lockResult.acquired) {
    if (lockResult.reason === "busy") {
      return {
        ok: false,
        code: "PENDING_EXECUTION_EXISTS",
        error:
          "Another tab in this browser is currently submitting a payment for this invoice. Reconcile its status before retrying.",
      };
    }
    return {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      error:
        "Browser Web Locks API and same-origin localStorage are required for coordinated payment execution. Enable site storage and use a supported browser before paying.",
    };
  }

  return lockResult.value;
}

/**
 * Finalizes a pending Browser Wallet payment marker and releases the shared
 * invoice lock ONLY after TapYeti's backend `/api/payments/verify` authoritatively
 * confirms settlement (`"settled"`) or reliable non-settlement (`"reverted_no_transfer"`).
 */
export function finalizeBrowserWalletAfterBackendVerification(params: {
  readonly walletAddress: Address;
  readonly invoicePublicId: string;
  readonly attemptId: string;
  readonly outcome: "settled" | "reverted_no_transfer";
  readonly storage?: StorageLike | null;
}): void {
  clearModulePendingInvoiceLock(
    params.walletAddress,
    params.invoicePublicId,
    params.attemptId
  );
  removeBrowserWalletPendingPayment(
    params.storage,
    params.invoicePublicId,
    params.attemptId
  );
}

/**
 * Reconciles a persisted Browser Wallet pending/submitted/ambiguous payment
 * marker against backend invoice status AND (when a transaction hash is known)
 * backend `/api/payments/verify`.
 *
 * Security invariants:
 * - Unlocks ONLY after verified settlement (`settled` / `already_settled`) or
 *   reliable backend evidence of non-settlement (`reverted_no_transfer`).
 * - NEVER classifies a timeout, network error, generic HTTP 400/409/429/5xx,
 *   USD₮ `AMOUNT_MISMATCH`, or missing receipt (`202 pending`) as a confirmed revert.
 * - Retains the pending marker and shared invoice lock whenever reconciliation is
 *   pending, ambiguous, or missing a transaction hash while the invoice is unpaid.
 */
export async function reconcilePendingBrowserWalletPayment(params: {
  readonly record: StoredBrowserWalletPendingPayment;
  readonly txHashOverride?: Hex | null;
  readonly storage?: StorageLike | null;
  readonly checkBackendInvoiceStatus?: (
    invoicePublicId: string
  ) => Promise<BackendInvoiceStatusCheck>;
  readonly verifyBackendTx?: (args: {
    readonly invoicePublicId: string;
    readonly txHash: Hex;
  }) => Promise<{
    readonly httpStatus: number;
    readonly body: {
      readonly verified?: unknown;
      readonly pending?: unknown;
      readonly invoice?: PublicPaymentRequest;
      readonly code?: unknown;
      readonly error?: unknown;
    } | null;
  }>;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
}): Promise<BrowserWalletReconciliationOutcome> {
  const { record } = params;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const overrideHash = params.txHashOverride
    ? normalizeTxHash(params.txHashOverride)
    : null;

  // HIGH-2: If the pending attempt already recorded an exact `record.txHash`,
  // a different `txHashOverride` MUST NEVER reconcile or clear this pending lock!
  if (
    record.txHash &&
    overrideHash &&
    overrideHash.toLowerCase() !== record.txHash.toLowerCase()
  ) {
    return {
      status: "ambiguous",
      txHash: record.txHash,
      error:
        "Provided transaction hash does not match the recorded Browser Wallet transaction for this invoice. Existing payment marker and lock have been retained.",
    };
  }

  // Track whether the hash being verified is authoritatively linked to this attempt
  // (recorded directly from the wallet submission, NOT an arbitrary manual override
  // for a lost-response attempt that never returned a txHash).
  const isHashLinkedToAttempt = Boolean(record.txHash);
  const effectiveTxHash = record.txHash ?? overrideHash ?? undefined;

  // 1. Check backend invoice status first (catches settlement from any tab/device)
  const backendCheck = params.checkBackendInvoiceStatus
    ? await params.checkBackendInvoiceStatus(record.invoicePublicId)
    : await fetchBackendInvoiceStatus({
        invoicePublicId: record.invoicePublicId,
        fetchImpl: params.fetchImpl,
      });

  if (!backendCheck.ok) {
    if (params.storage) {
      saveBrowserWalletPendingPayment(params.storage, {
        ...record,
        state: "ambiguous",
        updatedAtSec: nowSec,
      });
    }
    return {
      status: "ambiguous",
      ...(record.txHash ? { txHash: record.txHash } : {}),
      error: `Could not reach TapYeti backend to verify invoice status (${backendCheck.error}). Keeping payment lock active until verified.`,
    };
  }

  if (backendCheck.invoice.status === "paid") {
    const settledHash =
      normalizeTxHash(backendCheck.invoice.tx_hash) ?? effectiveTxHash;
    finalizeBrowserWalletAfterBackendVerification({
      walletAddress: record.walletAddress,
      invoicePublicId: record.invoicePublicId,
      attemptId: record.attemptId,
      outcome: "settled",
      storage: params.storage,
    });
    return {
      status: "already_settled",
      invoice: backendCheck.invoice,
      ...(settledHash ? { txHash: settledHash } : {}),
    };
  }

  // 2. Without a transaction hash, we cannot prove the lost/timed-out wallet call did not broadcast
  if (!effectiveTxHash) {
    if (params.storage) {
      saveBrowserWalletPendingPayment(params.storage, {
        ...record,
        state: "ambiguous",
        updatedAtSec: nowSec,
      });
    }
    return {
      status: "ambiguous",
      error:
        "No transaction hash was recorded before the wallet response was lost. Check your browser wallet activity or Celoscan and submit the transaction hash below to reconcile before attempting another payment.",
    };
  }

  // 3. Verify the actual transaction against TapYeti backend `/api/payments/verify`
  try {
    let httpStatus: number;
    let body: {
      readonly verified?: unknown;
      readonly pending?: unknown;
      readonly invoice?: PublicPaymentRequest;
      readonly code?: unknown;
      readonly error?: unknown;
    } | null;

    if (params.verifyBackendTx) {
      const res = await params.verifyBackendTx({
        invoicePublicId: record.invoicePublicId,
        txHash: effectiveTxHash,
      });
      httpStatus = res.httpStatus;
      body = res.body;
    } else {
      const fetchImpl = params.fetchImpl ?? fetch;
      const response = await fetchImpl("/api/payments/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          publicId: record.invoicePublicId,
          txHash: effectiveTxHash,
        }),
      });
      httpStatus = response.status;
      body = (await response.json().catch(() => null)) as typeof body;
    }

    // MEDIUM-1: Browser Wallet verification NEVER enables Altana-bundle-only RECIPIENT_MISMATCH unlocking!
    const classification = classifyBackendVerifyResponse({
      httpStatus,
      body,
      assetSymbol: record.assetSymbol,
      verifiedAltanaBundleTx: false,
    });

    if (classification === "settled") {
      finalizeBrowserWalletAfterBackendVerification({
        walletAddress: record.walletAddress,
        invoicePublicId: record.invoicePublicId,
        attemptId: record.attemptId,
        outcome: "settled",
        storage: params.storage,
      });
      return {
        status: "settled",
        invoice: body?.invoice ?? {
          ...backendCheck.invoice,
          status: "paid",
          tx_hash: effectiveTxHash,
          paid_at: new Date(nowSec * 1000).toISOString(),
        },
        txHash: effectiveTxHash,
      };
    }

    if (classification === "pending") {
      if (params.storage && isHashLinkedToAttempt) {
        saveBrowserWalletPendingPayment(params.storage, {
          ...record,
          state: "submitted",
          txHash: effectiveTxHash,
          updatedAtSec: nowSec,
        });
      }
      return {
        status: "pending",
        txHash: effectiveTxHash,
      };
    }

    if (classification === "reverted_no_transfer") {
      // HIGH-2: Only unlock on authoritative TX_REVERTED when the hash is
      // authoritatively linked to this pending attempt (`record.txHash`).
      // An unlinked manually supplied hash for a lost-response attempt MUST NOT unlock!
      if (!isHashLinkedToAttempt) {
        if (params.storage) {
          saveBrowserWalletPendingPayment(params.storage, {
            ...record,
            state: "ambiguous",
            updatedAtSec: nowSec,
          });
        }
        return {
          status: "ambiguous",
          error:
            "The manually entered transaction hash reverted, but no transaction hash was recorded for the original lost-response wallet attempt. Existing payment lock has been retained because the original attempt cannot be proven unbroadcast.",
        };
      }

      finalizeBrowserWalletAfterBackendVerification({
        walletAddress: record.walletAddress,
        invoicePublicId: record.invoicePublicId,
        attemptId: record.attemptId,
        outcome: "reverted_no_transfer",
        storage: params.storage,
      });
      return {
        status: "reverted_no_transfer",
        txHash: effectiveTxHash,
        canRetryPayment: true,
        error:
          typeof body?.error === "string" && body.error
            ? `On-chain verification confirmed no payment settled to the merchant (${body.error}). The invoice lock has been cleared so you may retry.`
            : "On-chain verification confirmed this transaction reverted or did not transfer funds to the merchant. The invoice lock has been cleared so you may retry.",
      };
    }

    // Ambiguous (RECIPIENT_MISMATCH, USD₮ AMOUNT_MISMATCH, CELO mismatch, generic 400, 409, 429, 5xx, malformed) -> RETAIN LOCK!
    if (params.storage) {
      saveBrowserWalletPendingPayment(params.storage, {
        ...record,
        state: "ambiguous",
        updatedAtSec: nowSec,
      });
    }
    return {
      status: "ambiguous",
      ...(record.txHash ? { txHash: record.txHash } : {}),
      error:
        typeof body?.error === "string" && body.error
          ? `Backend verification could not confirm non-settlement (${body.error}). Keeping invoice locked to prevent duplicate payment.`
          : "Backend verification returned an inconclusive result. Keeping invoice locked to prevent duplicate payment.",
    };
  } catch (err) {
    // Network error / timeout -> NEVER classify as revert; RETAIN marker & lock!
    if (params.storage) {
      saveBrowserWalletPendingPayment(params.storage, {
        ...record,
        state: "ambiguous",
        updatedAtSec: nowSec,
      });
    }
    return {
      status: "ambiguous",
      ...(record.txHash ? { txHash: record.txHash } : {}),
      error: `Network error or timeout while verifying transaction (${err instanceof Error ? err.message : "unknown error"}). Keeping invoice locked until verified.`,
    };
  }
}
