import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { isValidPublicInvoiceId } from "@/lib/payments/constants";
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
      { error: "Counter activation is temporarily unavailable." },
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

  const { error } = await supabase.rpc("activate_counter_payment_request", {
    p_public_id: publicId,
  });

  if (error) {
    console.error("Counter activation failed:", error.message);
    if (error.code === "P0001") {
      return NextResponse.json(
        { error: "Only unexpired pending payment requests can be pinned to your counter." },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: "Could not pin payment request to counter." },
      { status: 500 }
    );
  }

  revalidatePath("/dashboard");

  return NextResponse.json({ success: true, publicId });
}
