import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getAddress, isAddress } from "viem";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

const CELO_CHAIN_ID = 42220;

function getExpectedAppUrl(): URL | null {
  const rawUrl = process.env.APP_URL;
  if (!rawUrl) {
    return null;
  }

  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest) {
  const expectedAppUrl = getExpectedAppUrl();
  const origin = request.headers.get("origin");

  if (!expectedAppUrl) {
    console.error("APP_URL environment variable is missing or invalid.");
    return NextResponse.json(
      { error: "Wallet verification is temporarily unavailable." },
      { status: 500 }
    );
  }

  if (!origin || origin !== expectedAppUrl.origin) {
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
    !("walletAddress" in body) ||
    !("chainId" in body)
  ) {
    return NextResponse.json(
      { error: "Wallet address and chain ID are required." },
      { status: 400 }
    );
  }

  const { walletAddress, chainId } = body as {
    walletAddress: unknown;
    chainId: unknown;
  };

  if (
    typeof walletAddress !== "string" ||
    !isAddress(walletAddress)
  ) {
    return NextResponse.json(
      { error: "A valid EVM wallet address is required." },
      { status: 400 }
    );
  }

  if (chainId !== CELO_CHAIN_ID) {
    return NextResponse.json(
      { error: "Please connect your wallet to Celo Mainnet." },
      { status: 400 }
    );
  }

  let address: `0x${string}`;

  try {
    address = getAddress(walletAddress);
  } catch {
    return NextResponse.json(
      { error: "Wallet address has an invalid checksum." },
      { status: 400 }
    );
  }
  const nonce = randomBytes(32).toString("hex");
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + 5 * 60 * 1000);

  const message = [
    "TapYeti Merchant Wallet Verification",
    "",
    `Domain: ${expectedAppUrl.host}`,
    `Address: ${address}`,
    `Chain ID: ${CELO_CHAIN_ID}`,
    `Merchant ID: ${userId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
    "",
    "Sign this message to prove ownership of this wallet.",
    "This signature does not authorize a payment or move funds.",
  ].join("\n");

  try {
    const admin = createAdminClient();

    // Ensure the merchant profile exists and has a saved business name BEFORE
    // invalidating prior challenges or issuing a new challenge that would later fail to save.
    const { data: profile, error: profileError } = await admin
      .from("merchant_profiles")
      .select("id, business_name")
      .eq("id", userId)
      .maybeSingle();

    if (profileError) {
      console.error(
        "Merchant profile check failed before challenge:",
        profileError.message
      );

      return NextResponse.json(
        { error: "Could not verify your merchant profile. Please try again." },
        { status: 500 }
      );
    }

    if (
      !profile ||
      typeof profile.business_name !== "string" ||
      profile.business_name.trim().length < 2
    ) {
      return NextResponse.json(
        {
          error:
            "Please save your business name before verifying your receiving wallet.",
        },
        { status: 400 }
      );
    }

    const { error: invalidateError } = await admin
      .from("wallet_verification_challenges")
      .update({ consumed_at: issuedAt.toISOString() })
      .eq("user_id", userId)
      .is("consumed_at", null);

    if (invalidateError) {
      console.error(
        "Previous wallet challenge invalidation failed:",
        invalidateError.message
      );

      return NextResponse.json(
        { error: "Could not prepare wallet verification." },
        { status: 500 }
      );
    }

    const { data: challenge, error: insertError } = await admin
      .from("wallet_verification_challenges")
      .insert({
        user_id: userId,
        wallet_address: address,
        chain_id: CELO_CHAIN_ID,
        nonce,
        message,
        expires_at: expiresAt.toISOString(),
      })
      .select("id")
      .single();

    if (insertError || !challenge) {
      console.error(
        "Wallet challenge creation failed:",
        insertError?.message
      );

      return NextResponse.json(
        { error: "Could not create wallet verification challenge." },
        { status: 500 }
      );
    }

    return NextResponse.json({
      challengeId: challenge.id,
      message,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (error) {
    console.error("Wallet challenge error:", error);

    return NextResponse.json(
      { error: "Wallet verification is temporarily unavailable." },
      { status: 500 }
    );
  }
}

