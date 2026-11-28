import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import {
  PAYMENT_REQUEST_SAFE_COLUMNS,
  isValidPublicInvoiceId,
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

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ publicId: string }> }
) {
  const expectedOrigin = getExpectedOrigin();
  const origin = request.headers.get("origin");

  if (!expectedOrigin) {
    return NextResponse.json(
      { error: "Cancellation is temporarily unavailable." },
      { status: 500 }
    );
  }

  if (!origin || origin !== expectedOrigin) {
    return NextResponse.json(
      { error: "Invalid request origin." },
      { status: 403 }
    );
  }

  const { publicId } = await context.params;
  if (!isValidPublicInvoiceId(publicId)) {
    return NextResponse.json(
      { error: "Invalid payment request identifier." },
      { status: 400 }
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

  const { data: updated, error } = await supabase
    .from("payment_requests")
    .update({ status: "cancelled" })
    .eq("public_id", publicId)
    .eq("merchant_id", userId)
    .select(PAYMENT_REQUEST_SAFE_COLUMNS)
    .maybeSingle();

  if (error) {
    console.error("Payment request cancel failed:", error.message);
    if (error.code === "P0001") {
      return NextResponse.json(
        { error: "This payment request has already expired and cannot be cancelled." },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: "Could not cancel this payment request." },
      { status: 500 }
    );
  }

  if (!updated) {
    return NextResponse.json(
      { error: "Pending payment request not found or already finalized." },
      { status: 404 }
    );
  }

  revalidatePath("/dashboard");
  revalidatePath(`/pay/${publicId}`);

  return NextResponse.json({
    success: true,
    paymentRequest: updated as unknown as MerchantPaymentRequest,
  });
}
