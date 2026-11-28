import { Suspense } from "react";
import type { Metadata } from "next";
import { AuthShell } from "@/components/auth/auth-shell";
import { TapIcon } from "@/components/ui/tap-icons";
import SignInForm from "./sign-in-form";

export const metadata: Metadata = {
  title: "Merchant Sign In | TapYeti",
  description:
    "Sign in with your email and password to access your TapYeti merchant workspace on Celo Mainnet.",
};

type SignInPageProps = {
  searchParams: Promise<{
    error?: string;
    reset?: string;
  }>;
};

async function SignInStatusBanner({ searchParams }: SignInPageProps) {
  const params = await searchParams;

  if (params.error === "auth_callback") {
    return (
      <div
        role="alert"
        className="mb-6 flex items-start gap-3 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-4 text-sm leading-6 text-[#9b1636]"
      >
        <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          Your confirmation or recovery link has expired or could not be
          verified. Sign in below or request a fresh link.
        </p>
      </div>
    );
  }

  if (params.reset === "success") {
    return (
      <div
        role="status"
        className="mb-6 flex items-start gap-3 rounded-xl border border-[#b7e1cc] bg-[#e7f6ee] p-4 text-sm leading-6 text-[#0e6343]"
      >
        <TapIcon name="check" className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          Your password has been saved. Sign in with your email and new
          password below.
        </p>
      </div>
    );
  }

  return null;
}

export default function SignInPage({ searchParams }: SignInPageProps) {
  return (
    <AuthShell
      eyebrow="Merchant access"
      title="Welcome back."
      description="Sign in with your business email and password to open your TapYeti merchant workspace."
    >
      <Suspense fallback={null}>
        <SignInStatusBanner searchParams={searchParams} />
      </Suspense>
      <SignInForm />
    </AuthShell>
  );
}
