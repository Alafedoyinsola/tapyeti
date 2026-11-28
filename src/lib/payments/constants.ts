import type { AssetSymbol } from "@/lib/celo/tokens";

/**
 * Explicit safe SELECT column list for `public.payment_requests`.
 * Deliberately omits raw `amount_atomic numeric(78, 0)` (which is ungranted for SELECT
 * to prevent IEEE-754 precision loss on 18-decimal CELO) and reads `amount_atomic_text`.
 */
export const PAYMENT_REQUEST_SAFE_COLUMNS = [
  "id",
  "public_id",
  "merchant_id",
  "merchant_name_snapshot",
  "recipient_wallet_address",
  "chain_id",
  "asset_symbol",
  "token_address",
  "token_decimals",
  "amount_display",
  "amount_atomic_text",
  "memo",
  "status",
  "is_active_counter",
  "expires_at",
  "paid_at",
  "paid_block_number",
  "paid_block_timestamp",
  "cancelled_at",
  "tx_hash",
  "payer_wallet_address",
  "created_at",
  "updated_at",
].join(", ");

export const PUBLIC_INVOICE_ID_PATTERN = /^inv_[0-9a-f]{32}$/;
export const PUBLIC_COUNTER_ID_PATTERN = /^ctr_[0-9a-f]{32}$/;
export const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

export const INVOICE_EXPIRY_MINUTES_OPTIONS = [5, 15, 30, 60] as const;
export const DEFAULT_INVOICE_EXPIRY_MINUTES = 15;
export const MIN_INVOICE_EXPIRY_MINUTES = 1;
export const MAX_INVOICE_EXPIRY_MINUTES = 1440;
export const MAX_INVOICE_MEMO_LENGTH = 140;

export const CELOSCAN_TX_BASE_URL = "https://celoscan.io/tx/";
export const CELOSCAN_ADDRESS_BASE_URL = "https://celoscan.io/address/";

export type PaymentRequestStatus = "pending" | "paid" | "expired" | "cancelled";

export type MerchantPaymentRequest = {
  id: string;
  public_id: string;
  merchant_id: string;
  merchant_name_snapshot: string;
  recipient_wallet_address: string;
  chain_id: number;
  asset_symbol: AssetSymbol;
  token_address: string | null;
  token_decimals: number;
  amount_display: string;
  amount_atomic_text: string;
  memo: string | null;
  status: PaymentRequestStatus;
  is_active_counter: boolean;
  expires_at: string;
  paid_at: string | null;
  paid_block_number: number | null;
  paid_block_timestamp: string | null;
  cancelled_at: string | null;
  tx_hash: string | null;
  payer_wallet_address: string | null;
  created_at: string;
  updated_at: string;
};

export type PublicPaymentRequest = {
  public_id: string;
  merchant_name: string;
  recipient_wallet_address: string;
  chain_id: number;
  asset_symbol: AssetSymbol;
  token_address: string | null;
  token_decimals: number;
  amount_display: string;
  amount_atomic: string;
  memo: string | null;
  status: PaymentRequestStatus;
  expires_at: string;
  paid_at: string | null;
  tx_hash: string | null;
};

export type PublicCounterCheckout = {
  public_counter_id: string;
  merchant_name: string;
  active_invoice_public_id: string | null;
};

export function isValidPublicInvoiceId(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_INVOICE_ID_PATTERN.test(value);
}

export function isValidPublicCounterId(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_COUNTER_ID_PATTERN.test(value);
}

export function normalizeTxHash(value: unknown): `0x${string}` | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!TX_HASH_PATTERN.test(trimmed)) {
    return null;
  }

  return trimmed.toLowerCase() as `0x${string}`;
}

export function normalizeMemo(raw: unknown): {
  ok: true;
  value: string | null;
} | {
  ok: false;
  error: string;
} {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }

  if (typeof raw !== "string") {
    return { ok: false, error: "Memo must be a text string." };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }

  if (trimmed.length > MAX_INVOICE_MEMO_LENGTH) {
    return {
      ok: false,
      error: `Memo cannot exceed ${MAX_INVOICE_MEMO_LENGTH} characters.`,
    };
  }

  return { ok: true, value: trimmed };
}

export function getEffectivePaymentStatus(
  status: PaymentRequestStatus,
  expiresAt: string,
  nowMs: number = Date.now()
): PaymentRequestStatus {
  if (status === "pending" && Date.parse(expiresAt) <= nowMs) {
    return "expired";
  }

  return status;
}

export function formatShortAddress(address: string): string {
  if (address.length <= 14) {
    return address;
  }

  return `${address.slice(0, 8)}...${address.slice(-6)}`;
}

export function formatShortTxHash(txHash: string): string {
  if (txHash.length <= 18) {
    return txHash;
  }

  return `${txHash.slice(0, 10)}...${txHash.slice(-8)}`;
}
