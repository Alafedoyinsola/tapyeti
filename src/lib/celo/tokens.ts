import {
  formatUnits,
  getAddress,
  parseUnits,
  type Address,
} from "viem";
import { celo } from "viem/chains";

export const CELO_MAINNET_CHAIN_ID = celo.id; // 42220

export const SUPPORTED_ASSET_SYMBOLS = ["USDT", "CELO", "CNGN"] as const;

export type AssetSymbol = (typeof SUPPORTED_ASSET_SYMBOLS)[number];

/** ERC-20 assets: paid with a token `transfer`, verified from the token's Transfer log. */
export type Erc20AssetSymbol = Exclude<AssetSymbol, "CELO">;

/**
 * Verified official Tether USD (USD₮) ERC-20 token contract on Celo Mainnet (Chain ID 42220).
 * Decimals: 6
 */
export const CELO_MAINNET_USDT_ADDRESS: Address = getAddress(
  "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e"
);

/**
 * Compliant Naira (cNGN) ERC-20 token contract on Celo Mainnet (Chain ID 42220).
 * Decimals: 6 (1 cNGN = ₦1). Upgradeable proxy with issuer pause/blacklist
 * controls; a paused or blocked transfer reverts and is rejected by settlement.
 */
export const CELO_MAINNET_CNGN_ADDRESS: Address = getAddress(
  "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f"
);

export type Erc20CeloAsset =
  | {
      readonly symbol: "USDT";
      readonly displaySymbol: "USD₮";
      readonly name: "Tether USD";
      readonly kind: "erc20";
      readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
      readonly decimals: 6;
      readonly tokenAddress: Address;
      readonly maxAmountDisplay: "1000000";
      readonly maxAmountFormatted: "1,000,000";
      readonly maxAmountAtomic: bigint;
    }
  | {
      readonly symbol: "CNGN";
      readonly displaySymbol: "cNGN";
      readonly name: "Compliant Naira";
      readonly kind: "erc20";
      readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
      readonly decimals: 6;
      readonly tokenAddress: Address;
      readonly maxAmountDisplay: "10000000";
      readonly maxAmountFormatted: "10,000,000";
      readonly maxAmountAtomic: bigint;
    };

export type NativeCeloAsset = {
  readonly symbol: "CELO";
  readonly displaySymbol: "CELO";
  readonly name: "Celo";
  readonly kind: "native";
  readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly decimals: 18;
  /**
   * Native CELO transfers use native transaction `value` directly to the recipient wallet,
   * NOT an ERC-20 contract call.
   */
  readonly tokenAddress: null;
  readonly maxAmountDisplay: "1000000";
  readonly maxAmountFormatted: "1,000,000";
  readonly maxAmountAtomic: bigint;
};

export type SupportedCeloAsset = Erc20CeloAsset | NativeCeloAsset;

export const CELO_MAINNET_ASSETS: {
  readonly USDT: Extract<Erc20CeloAsset, { symbol: "USDT" }>;
  readonly CELO: NativeCeloAsset;
  readonly CNGN: Extract<Erc20CeloAsset, { symbol: "CNGN" }>;
} = {
  USDT: {
    symbol: "USDT",
    displaySymbol: "USD₮",
    name: "Tether USD",
    kind: "erc20",
    chainId: CELO_MAINNET_CHAIN_ID,
    decimals: 6,
    tokenAddress: CELO_MAINNET_USDT_ADDRESS,
    maxAmountDisplay: "1000000",
    maxAmountFormatted: "1,000,000",
    maxAmountAtomic: parseUnits("1000000", 6), // 1,000,000,000,000
  },
  CELO: {
    symbol: "CELO",
    displaySymbol: "CELO",
    name: "Celo",
    kind: "native",
    chainId: CELO_MAINNET_CHAIN_ID,
    decimals: 18,
    tokenAddress: null,
    maxAmountDisplay: "1000000",
    maxAmountFormatted: "1,000,000",
    maxAmountAtomic: parseUnits("1000000", 18), // 1,000,000,000,000,000,000,000,000
  },
  CNGN: {
    symbol: "CNGN",
    displaySymbol: "cNGN",
    name: "Compliant Naira",
    kind: "erc20",
    chainId: CELO_MAINNET_CHAIN_ID,
    decimals: 6,
    tokenAddress: CELO_MAINNET_CNGN_ADDRESS,
    maxAmountDisplay: "10000000",
    maxAmountFormatted: "10,000,000",
    maxAmountAtomic: parseUnits("10000000", 6), // 10,000,000,000,000
  },
} as const;

/** Human-facing symbol for an asset (USD₮, CELO, cNGN). */
export function getAssetDisplaySymbol(symbol: AssetSymbol): string {
  return CELO_MAINNET_ASSETS[symbol].displaySymbol;
}

const STRICT_DECIMAL_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const STRICT_ATOMIC_INTEGER_PATTERN = /^[1-9]\d{0,77}$/;
const ZERO_ATOMIC = BigInt(0);

export type ValidatedPaymentAmount = {
  readonly asset: SupportedCeloAsset;
  /** Canonical base-10 decimal string derived via viem formatUnits (no floating-point loss). */
  readonly amountDisplay: string;
  /** Exact integer amount in smallest asset unit (6-decimal USD₮ units or 18-decimal CELO wei). */
  readonly amountAtomic: bigint;
  /** Exact base-10 integer string suitable for PostgreSQL `amount_atomic` / `amount_atomic_text` and settlement RPCs. */
  readonly amountAtomicString: string;
};

export type AmountValidationResult =
  | {
      readonly ok: true;
      readonly value: ValidatedPaymentAmount;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function isSupportedAssetSymbol(value: unknown): value is AssetSymbol {
  return (
    typeof value === "string" &&
    (SUPPORTED_ASSET_SYMBOLS as readonly string[]).includes(value)
  );
}

export function getSupportedAsset(symbol: AssetSymbol): SupportedCeloAsset {
  return CELO_MAINNET_ASSETS[symbol];
}

/**
 * Validates that a value is a strict positive base-10 integer string (1–78 digits,
 * matching PostgreSQL `numeric(78, 0)` bounds) with NO whitespace, signs, decimals,
 * leading zeros, or exponent notation, and never a JavaScript `number`.
 */
export function isValidAtomicAmountString(value: unknown): value is string {
  return typeof value === "string" && STRICT_ATOMIC_INTEGER_PATTERN.test(value);
}

/**
 * Strictly validates a human-entered decimal string for USD₮ (6 decimals) or native CELO (18 decimals)
 * and converts it into exact base units using viem `parseUnits` / `formatUnits`.
 * Never uses JavaScript `Number()` or floating-point arithmetic.
 *
 * Rejects:
 * - Empty/non-string input, signs (+/-), scientific notation, commas, hex, leading zeros ("00", "01")
 * - Zero and negative values
 * - Fractional precision exceeding the asset's decimals (6 for USD₮, 18 for CELO)
 * - Amounts exceeding the configured per-invoice maximum (1,000,000 USD₮ or 1,000,000 CELO)
 */
export function validateAndParsePaymentAmount(
  rawInput: unknown,
  symbol: unknown
): AmountValidationResult {
  if (!isSupportedAssetSymbol(symbol)) {
    return {
      ok: false,
      error: "Unsupported payment asset. Choose USD₮, CELO or cNGN.",
    };
  }

  if (typeof rawInput !== "string") {
    return {
      ok: false,
      error: "Payment amount must be provided as a decimal string.",
    };
  }

  const trimmed = rawInput.trim();

  if (trimmed.length === 0) {
    return {
      ok: false,
      error: "Enter a payment amount.",
    };
  }

  if (trimmed.startsWith("-")) {
    return {
      ok: false,
      error: "Payment amount must be greater than zero.",
    };
  }

  if (!STRICT_DECIMAL_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error:
        "Enter a valid numeric amount using digits and at most one decimal point (for example, 25 or 25.50).",
    };
  }

  const asset = CELO_MAINNET_ASSETS[symbol];
  const [integerPart, fractionalPart = ""] = trimmed.split(".");

  if (fractionalPart.length > asset.decimals) {
    return {
      ok: false,
      error: `${asset.displaySymbol} supports at most ${asset.decimals} decimal places.`,
    };
  }

  // Up to the asset's max digits: 7 for USD₮/CELO ("1000000"), 8 for cNGN ("10000000").
  if (integerPart.length > asset.maxAmountDisplay.length) {
    return {
      ok: false,
      error: `Payment amount cannot exceed ${asset.maxAmountFormatted} ${asset.displaySymbol}.`,
    };
  }

  let amountAtomic: bigint;

  try {
    amountAtomic = parseUnits(trimmed, asset.decimals);
  } catch {
    return {
      ok: false,
      error: "Invalid payment amount.",
    };
  }

  if (amountAtomic <= ZERO_ATOMIC) {
    return {
      ok: false,
      error: "Payment amount must be greater than zero.",
    };
  }

  if (amountAtomic > asset.maxAmountAtomic) {
    return {
      ok: false,
      error: `Payment amount cannot exceed ${asset.maxAmountFormatted} ${asset.displaySymbol}.`,
    };
  }

  const amountDisplay = formatUnits(amountAtomic, asset.decimals);

  return {
    ok: true,
    value: {
      asset,
      amountDisplay,
      amountAtomic,
      amountAtomicString: amountAtomic.toString(),
    },
  };
}

/**
 * Non-throwing validator for exact atomic integer strings read from PostgreSQL `amount_atomic_text`
 * or RPC responses (`get_public_payment_request`). Rejects JS `number` values, whitespace, signs,
 * decimals, exponent notation, leading zeros, >78 digits, and out-of-bounds values.
 */
export function validateStoredAtomicAmount(
  atomicString: unknown,
  symbol: unknown
): AmountValidationResult {
  if (!isSupportedAssetSymbol(symbol)) {
    return {
      ok: false,
      error: "Unsupported payment asset.",
    };
  }

  const asset = CELO_MAINNET_ASSETS[symbol];

  if (!isValidAtomicAmountString(atomicString)) {
    return {
      ok: false,
      error: `Invalid stored atomic amount string for ${asset.symbol}.`,
    };
  }

  const amountAtomic = BigInt(atomicString);

  if (amountAtomic <= ZERO_ATOMIC || amountAtomic > asset.maxAmountAtomic) {
    return {
      ok: false,
      error: `Stored atomic amount out of bounds for ${asset.symbol}.`,
    };
  }

  return {
    ok: true,
    value: {
      asset,
      amountDisplay: formatUnits(amountAtomic, asset.decimals),
      amountAtomic,
      amountAtomicString: atomicString,
    },
  };
}

/**
 * Parses and validates an exact atomic integer string stored in PostgreSQL `amount_atomic_text`
 * and formats it back to a canonical human-readable decimal string via viem `formatUnits`.
 * Throws if passed a JavaScript `number` or any malformed/out-of-bounds string.
 */
export function parseStoredAtomicAmount(
  atomicString: unknown,
  symbol: AssetSymbol
): ValidatedPaymentAmount {
  const result = validateStoredAtomicAmount(atomicString, symbol);

  if (!result.ok) {
    throw new Error(result.error);
  }

  return result.value;
}
