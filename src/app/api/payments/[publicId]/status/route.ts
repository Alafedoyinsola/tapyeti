import { NextResponse, type NextRequest } from "next/server";
import {
  isValidPublicInvoiceId,
  type PublicPaymentRequest,
} from "@/lib/payments/constants";
import {
  RATE_LIMIT_POLICIES,
  buildRateLimitHeaders,
  checkDistributedRateLimit,
  extractTrustedClientIdentity,
} from "@/lib/security/rate-limit";
import { createClient } from "@/lib/supabase/server";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ publicId: string }> }
) {
  const { publicId } = await context.params;
  const clientIdentity = extractTrustedClientIdentity(request.headers);

  if (!isValidPublicInvoiceId(publicId)) {
    const ipLimit = await checkDistributedRateLimit({
      buckets: [
        {
          config: RATE_LIMIT_POLICIES.paymentStatus.perIp,
          keySuffix: clientIdentity,
        },
      ],
    });
    if (!ipLimit.allowed) {
      return NextResponse.json(
        {
          error:
            ipLimit.status === "limited"
              ? "Too many payment status requests. Please retry shortly."
              : "Payment status checks are temporarily unavailable. Please retry shortly.",
        },
        {
          status: ipLimit.httpStatus,
          headers: buildRateLimitHeaders(ipLimit),
        }
      );
    }

    return NextResponse.json(
      { error: "Invalid payment request identifier." },
      { status: 400 }
    );
  }

  // Enforce distributed rate limits BEFORE hitting Supabase RPC.
  const rateLimit = await checkDistributedRateLimit({
    buckets: [
      {
        config: RATE_LIMIT_POLICIES.paymentStatus.perIp,
        keySuffix: clientIdentity,
      },
      {
        config: RATE_LIMIT_POLICIES.paymentStatus.perIpAndInvoice,
        keySuffix: `${clientIdentity}:${publicId}`,
      },
    ],
  });

  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error:
          rateLimit.status === "limited"
            ? "Too many payment status requests. Please retry shortly."
            : "Payment status checks are temporarily unavailable. Please retry shortly.",
      },
      {
        status: rateLimit.httpStatus,
        headers: buildRateLimitHeaders(rateLimit),
      }
    );
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_public_payment_request", {
    p_public_id: publicId,
  });

  if (error) {
    console.error("Public payment request lookup failed:", error.message);
    return NextResponse.json(
      { error: "Could not load payment status." },
      { status: 500 }
    );
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row) {
    return NextResponse.json(
      { error: "Payment request not found." },
      { status: 404, headers: buildRateLimitHeaders(rateLimit) }
    );
  }

  return NextResponse.json(
    {
      invoice: row as PublicPaymentRequest,
    },
    { headers: buildRateLimitHeaders(rateLimit) }
  );
}
