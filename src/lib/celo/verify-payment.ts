import {
  decodeEventLog,
  getAddress,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { createCeloPublicClient } from "./rpc.ts";
import {
  CELO_MAINNET_ASSETS,
  CELO_MAINNET_CHAIN_ID,
  validateStoredAtomicAmount,
  type AssetSymbol,
  type Erc20AssetSymbol,
} from "./tokens.ts";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const BLOCK_TIMESTAMP_SKEW_MS = 60 * 1000;

export const ERC20_PAYMENT_ABI = parseAbi([
  "function transfer(address to, uint256 value) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export type CheckoutTransactionPayload =
  | {
      readonly kind: "erc20";
      readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
      readonly tokenAddress: Address;
      readonly recipient: Address;
      readonly amountAtomic: bigint;
      readonly amountDisplay: string;
      readonly assetSymbol: Erc20AssetSymbol;
    }
  | {
      readonly kind: "native";
      readonly chainId: typeof CELO_MAINNET_CHAIN_ID;
      readonly tokenAddress: null;
      readonly recipient: Address;
      readonly amountAtomic: bigint;
      readonly amountDisplay: string;
      readonly assetSymbol: "CELO";
    };

/**
 * Builds deterministic, validated Celo Mainnet transaction parameters from a server-issued invoice.
 * Uses exact `BigInt` atomic amounts validated from PostgreSQL text strings (zero floating-point math).
 */
export function buildCheckoutPaymentPayload(invoice: {
  readonly chain_id: number;
  readonly asset_symbol: AssetSymbol;
  readonly token_address: string | null;
  readonly recipient_wallet_address: string;
  readonly amount_atomic: string;
}): { ok: true; payload: CheckoutTransactionPayload } | { ok: false; error: string } {
  if (invoice.chain_id !== CELO_MAINNET_CHAIN_ID) {
    return { ok: false, error: "Invoice is not configured for Celo Mainnet (42220)." };
  }

  if (
    !isAddress(invoice.recipient_wallet_address) ||
    invoice.recipient_wallet_address.toLowerCase() === ZERO_ADDRESS
  ) {
    return { ok: false, error: "Invoice recipient wallet address is invalid." };
  }

  const recipient = getAddress(invoice.recipient_wallet_address);
  const parsedAmount = validateStoredAtomicAmount(
    invoice.amount_atomic,
    invoice.asset_symbol
  );

  if (!parsedAmount.ok) {
    return { ok: false, error: parsedAmount.error };
  }

  const asset = parsedAmount.value.asset;

  if (asset.kind === "erc20") {
    if (
      !invoice.token_address ||
      invoice.token_address.toLowerCase() !== asset.tokenAddress.toLowerCase()
    ) {
      return {
        ok: false,
        error: `Invoice ${asset.displaySymbol} token contract does not match the official Celo Mainnet ${asset.displaySymbol} contract.`,
      };
    }

    return {
      ok: true,
      payload: {
        kind: "erc20",
        chainId: CELO_MAINNET_CHAIN_ID,
        tokenAddress: asset.tokenAddress,
        recipient,
        amountAtomic: parsedAmount.value.amountAtomic,
        amountDisplay: parsedAmount.value.amountDisplay,
        assetSymbol: asset.symbol,
      },
    };
  }

  if (invoice.token_address !== null) {
    return {
      ok: false,
      error: "Native CELO invoice must not specify an ERC-20 token contract.",
    };
  }

  return {
    ok: true,
    payload: {
      kind: "native",
      chainId: CELO_MAINNET_CHAIN_ID,
      tokenAddress: null,
      recipient,
      amountAtomic: parsedAmount.value.amountAtomic,
      amountDisplay: parsedAmount.value.amountDisplay,
      assetSymbol: "CELO",
    },
  };
}

export type OnchainLogLike = {
  readonly address: string;
  readonly data: Hex;
  readonly topics: readonly Hex[];
};

export type OnchainTxLike = {
  readonly hash: Hex;
  readonly from: string;
  readonly to: string | null;
  readonly value: bigint;
  readonly chainId?: number;
};

export type OnchainReceiptLike = {
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  readonly logs: readonly OnchainLogLike[];
};

export type InvoiceForVerification = {
  readonly public_id: string;
  readonly chain_id: number;
  readonly asset_symbol: AssetSymbol;
  readonly token_address: string | null;
  readonly recipient_wallet_address: string;
  readonly amount_atomic_text: string;
  readonly status: "pending" | "paid" | "expired" | "cancelled";
  readonly created_at: string;
  readonly expires_at: string;
};

export type VerifiedOnchainSettlement = {
  readonly publicId: string;
  readonly verifiedChainId: typeof CELO_MAINNET_CHAIN_ID;
  readonly verifiedRecipient: Address;
  readonly verifiedAssetSymbol: AssetSymbol;
  readonly verifiedTokenAddress: Address | null;
  readonly verifiedAmountAtomic: string;
  readonly verifiedPayer: Address;
  readonly txHash: Hex;
  readonly txSucceeded: true;
  readonly blockNumber: string;
  readonly blockTimestampIso: string;
};

export type VerificationOutcome =
  | {
      readonly ok: true;
      readonly settlement: VerifiedOnchainSettlement;
    }
  | {
      readonly ok: false;
      readonly httpStatus: 400 | 409;
      readonly code:
        | "INVALID_INVOICE"
        | "INVOICE_TERMINAL"
        | "TX_REVERTED"
        | "CHAIN_MISMATCH"
        | "RECIPIENT_MISMATCH"
        | "TOKEN_MISMATCH"
        | "AMOUNT_MISMATCH"
        | "INVALID_PAYER"
        | "INVALID_BLOCK"
        | "BLOCK_BEFORE_INVOICE"
        | "BLOCK_AFTER_EXPIRY"
        | "BLOCK_IN_FUTURE";
      readonly error: string;
    };

/**
 * Pure, deterministic Celo Mainnet payment verification matching all 9 invariants enforced by
 * `public.record_verified_payment_settlement(...)`. Never trusts any browser-submitted claim.
 */
export function verifyOnchainPaymentEvidence(params: {
  readonly invoice: InvoiceForVerification;
  readonly expectedTxHash: Hex;
  readonly tx: OnchainTxLike;
  readonly receipt: OnchainReceiptLike;
  readonly blockTimestampMs: number;
  readonly chainId: number;
  readonly nowMs?: number;
}): VerificationOutcome {
  const {
    invoice,
    expectedTxHash,
    tx,
    receipt,
    blockTimestampMs,
    chainId,
    nowMs = Date.now(),
  } = params;

  if (invoice.status === "cancelled") {
    return {
      ok: false,
      httpStatus: 409,
      code: "INVOICE_TERMINAL",
      error: "This payment request was cancelled and cannot be settled.",
    };
  }

  if (invoice.status === "paid") {
    return {
      ok: false,
      httpStatus: 409,
      code: "INVOICE_TERMINAL",
      error: "This payment request has already been paid.",
    };
  }

  if (chainId !== CELO_MAINNET_CHAIN_ID || invoice.chain_id !== CELO_MAINNET_CHAIN_ID) {
    return {
      ok: false,
      httpStatus: 400,
      code: "CHAIN_MISMATCH",
      error: "Transaction must be confirmed on Celo Mainnet (Chain ID 42220).",
    };
  }

  if (tx.chainId !== undefined && tx.chainId !== CELO_MAINNET_CHAIN_ID) {
    return {
      ok: false,
      httpStatus: 400,
      code: "CHAIN_MISMATCH",
      error: "Transaction chain ID does not match Celo Mainnet (42220).",
    };
  }

  if (receipt.status !== "success") {
    return {
      ok: false,
      httpStatus: 400,
      code: "TX_REVERTED",
      error: "The onchain transaction failed or reverted and did not settle the payment.",
    };
  }

  if (receipt.blockNumber <= BigInt(0) || !Number.isFinite(blockTimestampMs)) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_BLOCK",
      error: "Confirmed block number and block timestamp are required.",
    };
  }

  const createdAtMs = Date.parse(invoice.created_at);
  const expiresAtMs = Date.parse(invoice.expires_at);

  if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs)) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INVOICE",
      error: "Invoice timestamps are invalid.",
    };
  }

  if (blockTimestampMs < createdAtMs - BLOCK_TIMESTAMP_SKEW_MS) {
    return {
      ok: false,
      httpStatus: 400,
      code: "BLOCK_BEFORE_INVOICE",
      error:
        "This transaction was confirmed before the invoice was created and cannot be used to settle it.",
    };
  }

  if (blockTimestampMs > expiresAtMs) {
    return {
      ok: false,
      httpStatus: 400,
      code: "BLOCK_AFTER_EXPIRY",
      error:
        "This transaction was confirmed after the invoice expired and cannot settle it.",
    };
  }

  if (blockTimestampMs > nowMs + BLOCK_TIMESTAMP_SKEW_MS) {
    return {
      ok: false,
      httpStatus: 400,
      code: "BLOCK_IN_FUTURE",
      error: "Transaction block timestamp is implausibly in the future.",
    };
  }

  if (
    !isAddress(invoice.recipient_wallet_address) ||
    invoice.recipient_wallet_address.toLowerCase() === ZERO_ADDRESS
  ) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INVOICE",
      error: "Invoice recipient wallet snapshot is invalid.",
    };
  }

  const expectedRecipient = getAddress(invoice.recipient_wallet_address);
  const parsedAmount = validateStoredAtomicAmount(
    invoice.amount_atomic_text,
    invoice.asset_symbol
  );

  if (!parsedAmount.ok) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INVOICE",
      error: parsedAmount.error,
    };
  }

  const expectedAmountAtomic = parsedAmount.value.amountAtomic;
  const canonicalTxHash = expectedTxHash.toLowerCase() as Hex;

  if (tx.hash.toLowerCase() !== canonicalTxHash) {
    return {
      ok: false,
      httpStatus: 400,
      code: "INVALID_INVOICE",
      error: "Fetched transaction hash does not match requested transaction hash.",
    };
  }

  let verifiedPayer: Address;
  let verifiedTokenAddress: Address | null = null;

  if (invoice.asset_symbol === "CELO") {
    if (invoice.token_address !== null) {
      return {
        ok: false,
        httpStatus: 400,
        code: "TOKEN_MISMATCH",
        error: "Native CELO invoice cannot specify an ERC-20 token contract.",
      };
    }

    if (!tx.to || !isAddress(tx.to)) {
      return {
        ok: false,
        httpStatus: 400,
        code: "RECIPIENT_MISMATCH",
        error: "Native CELO transaction does not have a valid recipient address.",
      };
    }

    if (tx.to.toLowerCase() !== expectedRecipient.toLowerCase()) {
      return {
        ok: false,
        httpStatus: 400,
        code: "RECIPIENT_MISMATCH",
        error:
          "Onchain CELO transfer recipient does not match the invoice's verified merchant address.",
      };
    }

    if (tx.value !== expectedAmountAtomic) {
      return {
        ok: false,
        httpStatus: 400,
        code: "AMOUNT_MISMATCH",
        error:
          "Onchain CELO transfer amount does not match the exact invoice amount.",
      };
    }

    if (!isAddress(tx.from) || tx.from.toLowerCase() === ZERO_ADDRESS) {
      return {
        ok: false,
        httpStatus: 400,
        code: "INVALID_PAYER",
        error: "Onchain transaction sender address is missing or zero.",
      };
    }

    verifiedPayer = getAddress(tx.from);
    verifiedTokenAddress = null;
  } else {
    // ERC-20 (USD₮ or cNGN) verification via the invoice asset's official
    // Celo Mainnet token contract Transfer event logs only.
    const asset = CELO_MAINNET_ASSETS[invoice.asset_symbol];
    if (asset.kind !== "erc20") {
      return {
        ok: false,
        httpStatus: 400,
        code: "INVALID_INVOICE",
        error: "Invoice asset is not a supported ERC-20 token.",
      };
    }
    const officialTokenAddress = asset.tokenAddress;

    if (
      !invoice.token_address ||
      invoice.token_address.toLowerCase() !== officialTokenAddress.toLowerCase()
    ) {
      return {
        ok: false,
        httpStatus: 400,
        code: "TOKEN_MISMATCH",
        error: `Invoice ${asset.displaySymbol} token contract does not match the official Celo Mainnet ${asset.displaySymbol} contract.`,
      };
    }

    const matchingTransfers: Array<{ from: Address; value: bigint }> = [];

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== officialTokenAddress.toLowerCase()) {
        continue;
      }

      if (log.topics.length === 0) {
        continue;
      }

      try {
        const decoded = decodeEventLog({
          abi: ERC20_PAYMENT_ABI,
          eventName: "Transfer",
          data: log.data,
          topics: log.topics as [Hex, ...Hex[]],
          strict: true,
        });

        const toAddr = decoded.args.to;
        const fromAddr = decoded.args.from;
        const transferValue = decoded.args.value;

        if (
          isAddress(toAddr) &&
          toAddr.toLowerCase() === expectedRecipient.toLowerCase() &&
          isAddress(fromAddr) &&
          fromAddr.toLowerCase() !== ZERO_ADDRESS
        ) {
          matchingTransfers.push({
            from: getAddress(fromAddr),
            value: transferValue,
          });
        }
      } catch {
        // Ignore non-Transfer logs on the token contract (e.g. Approval)
      }
    }

    if (matchingTransfers.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: "RECIPIENT_MISMATCH",
        error: `No verified Celo Mainnet ${asset.displaySymbol} Transfer event to the merchant's address was found in this transaction.`,
      };
    }

    const exactTransfer = matchingTransfers.find(
      (transfer) => transfer.value === expectedAmountAtomic
    );

    if (!exactTransfer) {
      return {
        ok: false,
        httpStatus: 400,
        code: "AMOUNT_MISMATCH",
        error: `The verified ${asset.displaySymbol} transfer amount to the merchant does not match the exact invoice amount.`,
      };
    }

    verifiedPayer = exactTransfer.from;
    verifiedTokenAddress = officialTokenAddress;
  }

  return {
    ok: true,
    settlement: {
      publicId: invoice.public_id,
      verifiedChainId: CELO_MAINNET_CHAIN_ID,
      verifiedRecipient: expectedRecipient,
      verifiedAssetSymbol: invoice.asset_symbol,
      verifiedTokenAddress,
      verifiedAmountAtomic: expectedAmountAtomic.toString(),
      verifiedPayer,
      txHash: canonicalTxHash,
      txSucceeded: true,
      blockNumber: receipt.blockNumber.toString(),
      blockTimestampIso: new Date(blockTimestampMs).toISOString(),
    },
  };
}

function getCeloPublicClient() {
  return createCeloPublicClient();
}

export type FetchedCeloEvidence =
  | {
      readonly status: "found";
      readonly chainId: number;
      readonly tx: OnchainTxLike;
      readonly receipt: OnchainReceiptLike;
      readonly blockTimestampMs: number;
    }
  | {
      readonly status: "pending";
      readonly message: string;
    }
  | {
      readonly status: "rpc_error";
      readonly message: string;
    };

/**
 * Independently fetches transaction, receipt, and confirmed block header directly from Celo Mainnet RPC.
 */
export async function fetchCeloTransactionEvidence(
  txHash: Hex
): Promise<FetchedCeloEvidence> {
  const client = getCeloPublicClient();

  try {
    const [chainId, receipt] = await Promise.all([
      client.getChainId(),
      client.getTransactionReceipt({ hash: txHash }).catch((err: unknown) => {
        if (
          err instanceof Error &&
          (err.name === "TransactionReceiptNotFoundError" ||
            err.message.toLowerCase().includes("could not be found"))
        ) {
          return null;
        }
        throw err;
      }),
    ]);

    if (!receipt) {
      return {
        status: "pending",
        message:
          "Transaction has not been confirmed on Celo Mainnet yet. Waiting for block confirmation...",
      };
    }

    const [tx, block] = await Promise.all([
      client.getTransaction({ hash: txHash }),
      client.getBlock({ blockNumber: receipt.blockNumber }),
    ]);

    return {
      status: "found",
      chainId,
      tx: {
        hash: tx.hash,
        from: tx.from,
        to: tx.to,
        value: tx.value,
        chainId: tx.chainId,
      },
      receipt: {
        status: receipt.status,
        blockNumber: receipt.blockNumber,
        logs: receipt.logs.map((log) => ({
          address: log.address,
          data: log.data,
          topics: log.topics,
        })),
      },
      blockTimestampMs: Number(block.timestamp) * 1000,
    };
  } catch (error) {
    console.error("Celo RPC transaction verification fetch failed:", error);
    return {
      status: "rpc_error",
      message:
        "Could not reach Celo Mainnet RPC to verify this transaction. Please retry shortly.",
    };
  }
}
