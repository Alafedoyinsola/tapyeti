import { Suspense } from "react";
import type { Metadata } from "next";
import { AuthShell } from "@/components/auth/auth-shell";
import { TapIcon } from "@/components/ui/tap-icons";
import ForgotPasswordForm from "./forgot-password-form";

export const metadata: Metadata = {
  title: "Reset or Set Password | TapYeti",
  description:
    "Recover your TapYeti merchant password or establish a password for an existing passwordless merchant account.",
};

type ForgotPasswordPageProps = {
  searchParams: Promise<{
    mode?: string;
    error?: string;
  }>;
};

async function ForgotPasswordContent({
  searchParams,
}: ForgotPasswordPageProps) {
  const params = await searchParams;
  const isSetupMode = params.mode === "setup";
  const hasCallbackError = params.error === "auth_callback";

  return (
    <AuthShell
      eyebrow={isSetupMode ? "Existing merchant setup" : "Password recovery"}
      title={isSetupMode ? "Set your account password." : "Reset your password."}
      description={
        isSetupMode
          ? "Enter the email address linked to your existing TapYeti account. We'll send a secure link so you can set a password without creating a duplicate account—keeping your business profile and verified Celo wallet intact."
          : "Enter your business email address and we'll send a secure password recovery link to establish a new password."
      }
      asideHeading="Recover access while keeping your verified wallet intact."
      asideDescription="Whether you forgot your password or previously signed in with an email link, setting a password through recovery preserves your exact merchant profile, verified Celo wallet, and account history."
      mobileBannerTitle={
        isSetupMode ? "Set password for existing account" : "Account recovery"
      }
      mobileBannerDescription="Preserves your business profile and verified Celo wallet."
      backHref="/sign-in"
      backLabel="Back to sign in"
    >
      {hasCallbackError && (
        <div
          role="alert"
          className="mb-6 flex items-start gap-3 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-4 text-sm leading-6 text-[#9b1636]"
        >
          <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            Your password reset link has expired or has already been used.
            Request a fresh recovery email below.
          </p>
        </div>
      )}

      <ForgotPasswordForm isSetupMode={isSetupMode} />
    </AuthShell>
  );
}

export default function ForgotPasswordPage({
  searchParams,
}: ForgotPasswordPageProps) {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-ivory px-5">
          <p className="text-sm font-medium text-slate">
            Loading password recovery...
          </p>
        </main>
      }
    >
      <ForgotPasswordContent searchParams={searchParams} />
    </Suspense>
  );
}
