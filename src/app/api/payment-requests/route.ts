import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import {
  CELO_MAINNET_CHAIN_ID,
  validateAndParsePaymentAmount,
} from "@/lib/celo/tokens";
import {
  DEFAULT_INVOICE_EXPIRY_MINUTES,
  MAX_INVOICE_EXPIRY_MINUTES,
  MIN_INVOICE_EXPIRY_MINUTES,
  PAYMENT_REQUEST_SAFE_COLUMNS,
  normalizeMemo,
  type MerchantPaymentRequest,
} from "@/lib/payments/constants";
import { createClient } from "@/lib/supabase/server";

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

export async function GET() {
  const supabase = await createClient();
  const { data, error: authError } = await supabase.auth.getClaims();
  const userId = data?.claims?.sub;

  if (authError || typeof userId !== "string") {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401 }
    );
  }

  const { data: rows, error } = await supabase
    .from("payment_requests")
    .select(PAYMENT_REQUEST_SAFE_COLUMNS)
    .eq("merchant_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) {
    console.error("Failed to list payment requests:", error.message);
    return NextResponse.json(
      { error: "Could not load payment requests." },
      { status: 500 }
    );
  }

  return NextResponse.json({
    paymentRequests: (rows ?? []) as unknown as MerchantPaymentRequest[],
  });
}

export async function POST(request: NextRequest) {
  const expectedOrigin = getExpectedOrigin();
  const origin = request.headers.get("origin");

  if (!expectedOrigin) {
    console.error("APP_URL environment variable is missing or invalid.");
    return NextResponse.json(
      { error: "Payment request creation is temporarily unavailable." },
      { status: 500 }
    );
  }

  if (!origin || origin !== expectedOrigin) {
    return NextResponse.json(
      { error: "Invalid request origin." },
      { status: 403 }
    );
  }

  const supabase = await createClient();
  const { data, error: authError } = await supabase.auth.getClaims();
  const userId = data?.claims?.sub;

  if (authError || typeof userId !== "string") {
    return NextResponse.json(
      { error: "Authentication required." },
      { status: 401 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400 }
    );
  }

  if (typeof body !== "object" || body === null) {
    return NextResponse.json(
      { error: "Invalid request payload." },
      { status: 400 }
    );
  }

  const {
    assetSymbol,
    amount,
    memo: rawMemo,
    expiresInMinutes: rawExpiry,
    isActiveCounter: rawActiveCounter,
  } = body as {
    assetSymbol?: unknown;
    amount?: unknown;
    memo?: unknown;
    expiresInMinutes?: unknown;
    isActiveCounter?: unknown;
  };

  const parsedAmount = validateAndParsePaymentAmount(amount, assetSymbol);
  if (!parsedAmount.ok) {
    return NextResponse.json({ error: parsedAmount.error }, { status: 400 });
  }

  const parsedMemo = normalizeMemo(rawMemo);
  if (!parsedMemo.ok) {
    return NextResponse.json({ error: parsedMemo.error }, { status: 400 });
  }

  let expiresInMinutes: number = DEFAULT_INVOICE_EXPIRY_MINUTES;
  if (rawExpiry !== undefined && rawExpiry !== null) {
    if (
      typeof rawExpiry !== "number" ||
      !Number.isInteger(rawExpiry) ||
      rawExpiry < MIN_INVOICE_EXPIRY_MINUTES ||
      rawExpiry > MAX_INVOICE_EXPIRY_MINUTES
    ) {
      return NextResponse.json(
        {
          error: `Expiry must be an integer between ${MIN_INVOICE_EXPIRY_MINUTES} and ${MAX_INVOICE_EXPIRY_MINUTES} minutes.`,
        },
        { status: 400 }
      );
    }
    expiresInMinutes = rawExpiry;
  }

  const pinToCounter = rawActiveCounter === true;
  const expiresAtIso = new Date(
    Date.now() + expiresInMinutes * 60 * 1000
  ).toISOString();

  // Insert with `is_active_counter: false` first, then atomically pin via
  // `activate_counter_payment_request` when requested so existing active counter
  // invoices are cleanly swapped without hitting the partial unique constraint.
  const { data: inserted, error: insertError } = await supabase
    .from("payment_requests")
    .insert({
      merchant_id: userId,
      chain_id: CELO_MAINNET_CHAIN_ID,
      asset_symbol: parsedAmount.value.asset.symbol,
      token_address: parsedAmount.value.asset.tokenAddress,
      token_decimals: parsedAmount.value.asset.decimals,
      amount_display: parsedAmount.value.amountDisplay,
      amount_atomic: parsedAmount.value.amountAtomicString,
      memo: parsedMemo.value,
      status: "pending",
      is_active_counter: false,
      expires_at: expiresAtIso,
    })
    .select(PAYMENT_REQUEST_SAFE_COLUMNS)
    .single();

  if (insertError || !inserted) {
    console.error("Payment request creation failed:", insertError?.message);
    const message = insertError?.message ?? "";

    if (
      message.includes("verified non-zero Celo Mainnet receiving wallet") ||
      message.includes("business name must be saved") ||
      message.includes("Merchant profile does not exist")
    ) {
      return NextResponse.json({ error: message }, { status: 400 });
    }

    return NextResponse.json(
      { error: "Could not create payment request. Please try again." },
      { status: 500 }
    );
  }

  let created = inserted as unknown as MerchantPaymentRequest;

  if (pinToCounter) {
    const { error: activateError } = await supabase.rpc(
      "activate_counter_payment_request",
      { p_public_id: created.public_id }
    );

    if (activateError) {
      console.error(
        "Created payment request but counter pin failed:",
        activateError.message
      );
    } else {
      created = { ...created, is_active_counter: true };
    }
  }

  revalidatePath("/dashboard");

  return NextResponse.json(
    { paymentRequest: created },
    { status: 201 }
  );
}
