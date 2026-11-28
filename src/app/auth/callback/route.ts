import { createClient } from "@/lib/supabase/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";

const ALLOWED_EMAIL_OTP_TYPES = new Set<EmailOtpType>([
  "signup",
  "recovery",
  "email",
  "invite",
  "email_change",
  "magiclink",
]);

function getSafeNextPath(requestedNext: string | null): string {
  if (requestedNext?.startsWith("/") && !requestedNext.startsWith("//")) {
    return requestedNext;
  }

  return "/dashboard";
}

export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get("code");
  const tokenHash = requestUrl.searchParams.get("token_hash");
  const typeParam = requestUrl.searchParams.get("type");
  const requestedNext = requestUrl.searchParams.get("next");

  const next = getSafeNextPath(requestedNext);
  const supabase = await createClient();

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);

    if (!error) {
      return NextResponse.redirect(new URL(next, requestUrl.origin));
    }
  } else if (
    tokenHash &&
    typeParam &&
    ALLOWED_EMAIL_OTP_TYPES.has(typeParam as EmailOtpType)
  ) {
    const { error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: typeParam as EmailOtpType,
    });

    if (!error) {
      return NextResponse.redirect(new URL(next, requestUrl.origin));
    }
  }

  const fallbackPath =
    next === "/reset-password" ? "/forgot-password" : "/sign-in";
  const errorUrl = new URL(fallbackPath, requestUrl.origin);
  errorUrl.searchParams.set("error", "auth_callback");

  return NextResponse.redirect(errorUrl);
}
