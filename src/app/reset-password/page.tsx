import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { AuthShell } from "@/components/auth/auth-shell";
import { TapIcon } from "@/components/ui/tap-icons";
import ResetPasswordForm from "./reset-password-form";

export const metadata: Metadata = {
  title: "Set New Password | TapYeti",
  description:
    "Choose a new password for your TapYeti merchant account on Celo Mainnet.",
};

async function ResetPasswordContent() {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  const hasActiveSession = Boolean(!error && data?.claims?.sub);
  const email =
    typeof data?.claims?.email === "string" ? data.claims.email : null;

  return (
    <AuthShell
      eyebrow="Password update"
      title={hasActiveSession ? "Choose a new password." : "Recovery session required."}
      description={
        hasActiveSession
          ? "Set a strong password of at least 8 characters for your TapYeti merchant account. Your business profile and verified Celo wallet remain untouched."
          : "To set or reset your password, open the secure recovery link from your email inbox."
      }
      asideHeading="Finish securing your merchant workspace."
      asideDescription="Once your password is saved, you can sign in directly with your email and password while keeping your verified Celo Mainnet receiving wallet."
      mobileBannerTitle="Set your new password"
      mobileBannerDescription="Updates credentials on your existing merchant account."
      backHref="/sign-in"
      backLabel="Back to sign in"
    >
      {hasActiveSession ? (
        <ResetPasswordForm email={email} />
      ) : (
        <div className="space-y-5">
          <div
            role="alert"
            className="flex items-start gap-3 rounded-xl border border-[#efd596] bg-[#fef7e6] p-4 text-sm leading-6 text-[#7c4a08]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              No active password recovery session was detected. Recovery links
              expire after a short time and can only be used once.
            </p>
          </div>

          <Link
            href="/forgot-password"
            className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-colors hover:bg-navy-elevated"
          >
            <span>Request a new recovery link</span>
            <TapIcon name="arrow-right" className="h-4 w-4 text-citron" />
          </Link>
        </div>
      )}
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-ivory px-5">
          <p className="text-sm font-medium text-slate">
            Verifying your recovery session...
          </p>
        </main>
      }
    >
      <ResetPasswordContent />
    </Suspense>
  );
}
