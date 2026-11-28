import { NextResponse, type NextRequest } from "next/server";
import {
  isValidPublicInvoiceId,
  type PublicPaymentRequest,
} from "@/lib/payments/constants";
import { createClient } from "@/lib/supabase/server";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ publicId: string }> }
) {
  const { publicId } = await context.params;
  if (!isValidPublicInvoiceId(publicId)) {
    return NextResponse.json(
      { error: "Invalid payment request identifier." },
      { status: 400 }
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
      { status: 404 }
    );
  }

  return NextResponse.json({
    invoice: row as PublicPaymentRequest,
  });
}
