import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import {
  fetchCeloTransactionEvidence,
  verifyOnchainPaymentEvidence,
  type InvoiceForVerification,
} from "@/lib/celo/verify-payment";
import {
  PAYMENT_REQUEST_SAFE_COLUMNS,
  isValidPublicInvoiceId,
  normalizeTxHash,
  type MerchantPaymentRequest,
} from "@/lib/payments/constants";
import {
  RATE_LIMIT_POLICIES,
  buildRateLimitHeaders,
  checkDistributedRateLimit,
  extractTrustedClientIdentity,
} from "@/lib/security/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";

function getExpectedOrigin(): string | null {
  const rawUrl = process.env.APP_URL;
  if (!rawUrl) {
    return null;
  }

  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function toPublicSummary(row: MerchantPaymentRequest) {
  return {
    public_id: row.public_id,
    merchant_name: row.merchant_name_snapshot,
    recipient_wallet_address: row.recipient_wallet_address,
    chain_id: row.chain_id,
    asset_symbol: row.asset_symbol,
    token_address: row.token_address,
    token_decimals: row.token_decimals,
    amount_display: row.amount_display,
    amount_atomic: row.amount_atomic_text,
    memo: row.memo,
    status: row.status,
    expires_at: row.expires_at,
    paid_at: row.paid_at,
    tx_hash: row.tx_hash,
  };
}

/**
 * Independent backend Celo Mainnet payment verification & settlement endpoint.
 * Accepts ONLY `{ publicId, txHash }` from the browser — never trusts client-submitted
 * amounts, recipient addresses, payer claims, block timestamps, or success flags.
 */
export async function POST(request: NextRequest) {
  const expectedOrigin = getExpectedOrigin();
  const origin = request.headers.get("origin");

  if (expectedOrigin && origin && origin !== expectedOrigin) {
    return NextResponse.json(
      { error: "Invalid request origin." },
      { status: 403 }
    );
  }

  const clientIdentity = extractTrustedClientIdentity(request.headers);

  // Enforce IP-level distributed rate limit BEFORE parsing payload or touching DB/RPC.
  const ipRateLimit = await checkDistributedRateLimit({
    buckets: [
      {
        config: RATE_LIMIT_POLICIES.paymentVerify.perIp,
        keySuffix: clientIdentity,
      },
    ],
  });

  if (!ipRateLimit.allowed) {
    return NextResponse.json(
      {
        error:
          ipRateLimit.status === "limited"
            ? "Too many payment verification attempts. Please wait briefly before retrying."
            : "Payment verification is temporarily unavailable. Please retry shortly.",
      },
      {
        status: ipRateLimit.httpStatus,
        headers: buildRateLimitHeaders(ipRateLimit),
      }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  if (typeof body !== "object" || body === null) {
    return NextResponse.json(
      { error: "Request body must be a JSON object." },
      { status: 400 }
    );
  }

  const { publicId, txHash: rawTxHash } = body as {
    publicId?: unknown;
    txHash?: unknown;
  };

  if (!isValidPublicInvoiceId(publicId)) {
    return NextResponse.json(
      { error: "Invalid payment request identifier." },
      { status: 400 }
    );
  }

  const txHash = normalizeTxHash(rawTxHash);
  if (!txHash) {
    return NextResponse.json(
      { error: "A valid 66-character 0x EVM transaction hash is required." },
      { status: 400 }
    );
  }

  // Enforce per-(client, invoice) distributed rate limit BEFORE DB lookup and Celo RPC fetch.
  const invoiceRateLimit = await checkDistributedRateLimit({
    buckets: [
      {
        config: RATE_LIMIT_POLICIES.paymentVerify.perIpAndInvoice,
        keySuffix: `${clientIdentity}:${publicId}`,
      },
    ],
  });

  if (!invoiceRateLimit.allowed) {
    return NextResponse.json(
      {
        error:
          invoiceRateLimit.status === "limited"
            ? "Too many verification attempts for this payment request. Please wait briefly before retrying."
            : "Payment verification is temporarily unavailable. Please retry shortly.",
      },
      {
        status: invoiceRateLimit.httpStatus,
        headers: buildRateLimitHeaders(invoiceRateLimit),
      }
    );
  }

  try {
    const admin = createAdminClient();

    const { data: invoiceRow, error: lookupError } = await admin
      .from("payment_requests")
      .select(PAYMENT_REQUEST_SAFE_COLUMNS)
      .eq("public_id", publicId)
      .maybeSingle();

    if (lookupError) {
      console.error("Invoice lookup failed during verification:", lookupError.message);
      return NextResponse.json(
        { error: "Could not load payment request." },
        { status: 500 }
      );
    }

    if (!invoiceRow) {
      return NextResponse.json(
        { error: "Payment request not found." },
        { status: 404 }
      );
    }

    const invoice = invoiceRow as unknown as MerchantPaymentRequest;

    // Idempotent return when already settled by the exact same transaction hash
    if (invoice.status === "paid") {
      if (invoice.tx_hash?.toLowerCase() === txHash) {
        return NextResponse.json({
          verified: true,
          alreadySettled: true,
          invoice: toPublicSummary(invoice),
        });
      }

      return NextResponse.json(
        { error: "This payment request has already been paid by a different transaction." },
        { status: 409 }
      );
    }

    if (invoice.status === "cancelled") {
      return NextResponse.json(
        { error: "This payment request was cancelled and cannot be settled." },
        { status: 409 }
      );
    }

    // Independently fetch transaction, receipt, and block header directly from Celo Mainnet RPC
    const evidence = await fetchCeloTransactionEvidence(txHash);

    if (evidence.status === "pending") {
      return NextResponse.json(
        {
          verified: false,
          pending: true,
          message: evidence.message,
        },
        { status: 202 }
      );
    }

    if (evidence.status === "rpc_error") {
      return NextResponse.json(
        { error: evidence.message },
        { status: 503 }
      );
    }

    const verification = verifyOnchainPaymentEvidence({
      invoice: invoice as InvoiceForVerification,
      expectedTxHash: txHash,
      tx: evidence.tx,
      receipt: evidence.receipt,
      blockTimestampMs: evidence.blockTimestampMs,
      chainId: evidence.chainId,
    });

    if (!verification.ok) {
      return NextResponse.json(
        { error: verification.error, code: verification.code },
        { status: verification.httpStatus }
      );
    }

    const s = verification.settlement;

    const { error: settleError } = await admin.rpc(
      "record_verified_payment_settlement",
      {
        p_public_id: s.publicId,
        p_verified_chain_id: s.verifiedChainId,
        p_verified_recipient: s.verifiedRecipient,
        p_verified_asset_symbol: s.verifiedAssetSymbol,
        p_verified_token_address: s.verifiedTokenAddress,
        p_verified_amount_atomic: s.verifiedAmountAtomic,
        p_verified_payer: s.verifiedPayer,
        p_tx_hash: s.txHash,
        p_tx_succeeded: s.txSucceeded,
        p_block_number: Number(s.blockNumber),
        p_block_timestamp: s.blockTimestampIso,
      }
    );

    if (settleError) {
      console.error("record_verified_payment_settlement failed:", settleError.message);

      if (settleError.code === "23505") {
        // Re-check whether a concurrent verification request just settled this exact invoice with the same tx
        const { data: refreshed } = await admin
          .from("payment_requests")
          .select(PAYMENT_REQUEST_SAFE_COLUMNS)
          .eq("public_id", publicId)
          .maybeSingle();

        const refreshedRow = refreshed as unknown as MerchantPaymentRequest | null;
        if (
          refreshedRow &&
          refreshedRow.status === "paid" &&
          refreshedRow.tx_hash?.toLowerCase() === txHash
        ) {
          return NextResponse.json({
            verified: true,
            alreadySettled: true,
            invoice: toPublicSummary(refreshedRow),
          });
        }

        return NextResponse.json(
          { error: "This transaction hash has already been used to settle another payment request." },
          { status: 409 }
        );
      }

      if (settleError.code === "P0001" || settleError.code === "22023") {
        return NextResponse.json(
          { error: settleError.message },
          { status: 400 }
        );
      }

      return NextResponse.json(
        { error: "Could not record verified settlement. Please retry." },
        { status: 500 }
      );
    }

    const { data: settledRow } = await admin
      .from("payment_requests")
      .select(PAYMENT_REQUEST_SAFE_COLUMNS)
      .eq("public_id", publicId)
      .maybeSingle();

    revalidatePath("/dashboard");
    revalidatePath(`/pay/${publicId}`);

    return NextResponse.json({
      verified: true,
      alreadySettled: false,
      invoice: settledRow
        ? toPublicSummary(settledRow as unknown as MerchantPaymentRequest)
        : {
            ...toPublicSummary(invoice),
            status: "paid" as const,
            tx_hash: s.txHash,
            paid_at: new Date().toISOString(),
          },
    });
  } catch (error) {
    console.error("Payment verification endpoint error:", error);
    return NextResponse.json(
      { error: "Payment verification is temporarily unavailable." },
      { status: 500 }
    );
  }
}
