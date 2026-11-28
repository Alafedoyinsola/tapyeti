import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import {
  getAddress,
  isAddress,
  isHex,
  type Address,
} from "viem";
import { verifyCeloWalletSignature } from "@/lib/celo/rpc";
import { CELO_MAINNET_CHAIN_ID } from "@/lib/celo/tokens";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

const CELO_CHAIN_ID = CELO_MAINNET_CHAIN_ID;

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

export async function POST(request: NextRequest) {
  const expectedOrigin = getExpectedOrigin();
  const origin = request.headers.get("origin");

  if (!expectedOrigin) {
    console.error("APP_URL environment variable is missing or invalid.");
    return NextResponse.json(
      { error: "Wallet verification is temporarily unavailable." },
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

  if (
    typeof body !== "object" ||
    body === null ||
    !("challengeId" in body) ||
    !("signature" in body)
  ) {
    return NextResponse.json(
      { error: "Challenge ID and signature are required." },
      { status: 400 }
    );
  }

  const { challengeId, signature } = body as {
    challengeId: unknown;
    signature: unknown;
  };

  if (
    typeof challengeId !== "string" ||
    challengeId.length > 100
  ) {
    return NextResponse.json(
      { error: "Invalid challenge ID." },
      { status: 400 }
    );
  }

  if (
    typeof signature !== "string" ||
    !isHex(signature) ||
    signature.length < 4 ||
    signature.length > 20000
  ) {
    return NextResponse.json(
      { error: "Invalid wallet signature." },
      { status: 400 }
    );
  }

  try {
    const admin = createAdminClient();

    // Confirm the merchant profile row exists and has a saved business name BEFORE
    // consuming the challenge so challenges are never burned when the profile cannot be updated.
    const { data: existingProfile, error: existingProfileError } = await admin
      .from("merchant_profiles")
      .select("id, business_name")
      .eq("id", userId)
      .maybeSingle();

    if (existingProfileError) {
      console.error(
        "Merchant profile lookup failed during verification:",
        existingProfileError.message
      );

      return NextResponse.json(
        { error: "Could not verify your merchant profile. Please try again." },
        { status: 500 }
      );
    }

    if (
      !existingProfile ||
      typeof existingProfile.business_name !== "string" ||
      existingProfile.business_name.trim().length < 2
    ) {
      return NextResponse.json(
        {
          error:
            "Please save your business name before verifying your receiving wallet.",
        },
        { status: 400 }
      );
    }

    const { data: challenge, error: challengeError } = await admin
      .from("wallet_verification_challenges")
      .select(
        "id, wallet_address, chain_id, message, expires_at, consumed_at"
      )
      .eq("id", challengeId)
      .eq("user_id", userId)
      .maybeSingle();

    if (challengeError) {
      console.error(
        "Wallet challenge lookup failed:",
        challengeError.message
      );

      return NextResponse.json(
        { error: "Could not retrieve wallet verification challenge." },
        { status: 500 }
      );
    }

    if (!challenge) {
      return NextResponse.json(
        { error: "Wallet verification challenge not found." },
        { status: 404 }
      );
    }

    if (challenge.consumed_at) {
      return NextResponse.json(
        { error: "This wallet verification challenge has already been used." },
        { status: 400 }
      );
    }

    if (Date.parse(challenge.expires_at) <= Date.now()) {
      return NextResponse.json(
        { error: "Wallet verification challenge has expired. Please try again." },
        { status: 400 }
      );
    }

    if (
      challenge.chain_id !== CELO_CHAIN_ID ||
      typeof challenge.wallet_address !== "string" ||
      !isAddress(challenge.wallet_address) ||
      typeof challenge.message !== "string"
    ) {
      return NextResponse.json(
        { error: "Wallet verification challenge is invalid." },
        { status: 400 }
      );
    }

    const walletAddress = getAddress(challenge.wallet_address) as Address;

    const signatureCheck = await verifyCeloWalletSignature({
      address: walletAddress,
      message: challenge.message,
      signature,
    });

    if (!signatureCheck.ok) {
      console.error(
        "Onchain wallet signature verification unavailable:",
        signatureCheck.reason
      );

      return NextResponse.json(
        { error: "Could not verify the wallet signature on Celo. Please try again." },
        { status: 503 }
      );
    }

    if (!signatureCheck.valid) {
      return NextResponse.json(
        { error: "The signature does not prove ownership of this wallet." },
        { status: 400 }
      );
    }

    const verifiedAt = new Date().toISOString();

    const { data: consumedChallenge, error: consumeError } = await admin
      .from("wallet_verification_challenges")
      .update({ consumed_at: verifiedAt })
      .eq("id", challengeId)
      .eq("user_id", userId)
      .is("consumed_at", null)
      .gt("expires_at", verifiedAt)
      .select("id")
      .maybeSingle();

    if (consumeError) {
      console.error(
        "Wallet challenge consumption failed:",
        consumeError.message
      );

      return NextResponse.json(
        { error: "Could not complete wallet verification." },
        { status: 500 }
      );
    }

    if (!consumedChallenge) {
      return NextResponse.json(
        { error: "This challenge has expired or has already been used." },
        { status: 409 }
      );
    }

    const { data: updatedProfile, error: profileError } = await admin
      .from("merchant_profiles")
      .update({
        wallet_address: walletAddress,
        wallet_verified_at: verifiedAt,
        wallet_chain_id: CELO_CHAIN_ID,
      })
      .eq("id", userId)
      .select("id")
      .maybeSingle();

    if (profileError || !updatedProfile) {
      console.error(
        "Verified wallet could not be saved:",
        profileError?.message ?? "Merchant profile not found."
      );

      return NextResponse.json(
        { error: "The wallet was verified but could not be saved. Please create a new challenge and try again." },
        { status: 500 }
      );
    }

    revalidatePath("/dashboard");

    return NextResponse.json({
      success: true,
      walletAddress,
      chainId: CELO_CHAIN_ID,
      verifiedAt,
    });
  } catch (error) {
    console.error("Wallet verification error:", error);

    return NextResponse.json(
      { error: "Wallet verification is temporarily unavailable." },
      { status: 500 }
    );
  }
}
