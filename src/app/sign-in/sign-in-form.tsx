"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { PasswordField } from "@/components/auth/password-field";
import { TapIcon } from "@/components/ui/tap-icons";

function formatSignInError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();

  if (lower.includes("email not confirmed")) {
    return "Please confirm your email address using the confirmation email we sent before signing in.";
  }

  if (
    lower.includes("invalid login credentials") ||
    lower.includes("invalid credentials")
  ) {
    return "Invalid email or password. If you created your account previously without a password, use 'Set a password' below to keep your existing profile and verified wallet.";
  }

  if (lower.includes("rate limit") || lower.includes("too many")) {
    return "Too many sign-in attempts. Please wait a moment and try again.";
  }

  return "Unable to sign in right now. Please check your credentials and try again.";
}

export default function SignInForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submittingRef.current) {
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!normalizedEmail || !password) {
      setError("Enter both your business email address and password.");
      return;
    }

    submittingRef.current = true;
    setError("");
    setLoading(true);

    try {
      const supabase = createClient();

      const { data, error: authError } = await supabase.auth.signInWithPassword(
        {
          email: normalizedEmail,
          password,
        }
      );

      if (authError) {
        setError(formatSignInError(authError.message));
        return;
      }

      if (!data.session) {
        setError(
          "Sign-in could not establish a session. Please try again."
        );
        return;
      }

      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      <form onSubmit={handleSubmit} className="space-y-5">
        <div>
          <label
            htmlFor="email"
            className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
          >
            Business email address
          </label>

          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            disabled={loading}
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              if (error) {
                setError("");
              }
            }}
            placeholder="you@business.com"
            className="w-full rounded-xl border border-line-strong bg-ivory/40 px-4 py-3.5 text-sm text-navy transition placeholder:text-slate-muted/75 hover:border-navy/40 focus:border-navy focus:bg-surface focus-visible:ring-2 focus-visible:ring-navy/20 disabled:cursor-not-allowed disabled:opacity-60"
          />
        </div>

        <PasswordField
          id="password"
          name="password"
          label="Password"
          value={password}
          onChange={(val) => {
            setPassword(val);
            if (error) {
              setError("");
            }
          }}
          autoComplete="current-password"
          placeholder="Enter your password"
          disabled={loading}
          labelAction={
            <Link
              href="/forgot-password"
              className="inline-flex min-h-[44px] items-center whitespace-nowrap rounded-lg px-2 text-xs font-semibold text-navy underline-offset-2 transition-colors hover:bg-ivory-subtle hover:underline"
            >
              Forgot password?
            </Link>
          }
        />

        <button
          type="submit"
          disabled={loading}
          className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-all hover:bg-navy-elevated active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-65"
        >
          {loading ? (
            <>
              <span
                aria-hidden="true"
                className="animate-subtle-spin h-4 w-4 rounded-full border-2 border-ivory/30 border-t-citron"
              />
              <span>Signing in...</span>
            </>
          ) : (
            <>
              <span>Sign in</span>
              <TapIcon name="arrow-right" className="h-4 w-4 text-citron" />
            </>
          )}
        </button>

        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex items-start gap-3 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-4 text-sm leading-6 text-[#9b1636]"
          >
            <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{error}</p>
          </div>
        )}
      </form>

      {/* Existing Passwordless Merchant Setup Path */}
      <div className="rounded-xl border border-line bg-ivory/75 p-4 text-xs leading-5 text-slate">
        <p className="font-semibold text-navy">
          Previously signed in without a password?
        </p>
        <p className="mt-1">
          Set a password for your existing account to preserve your saved
          business profile and verified Celo receiving wallet.
        </p>
        <Link
          href="/forgot-password?mode=setup"
          className="mt-2 inline-flex min-h-[44px] items-center gap-1.5 font-semibold text-navy underline-offset-2 hover:underline"
        >
          <TapIcon name="key" className="h-3.5 w-3.5 shrink-0" />
          <span>Set a password for my existing account</span>
        </Link>
      </div>

      {/* Create Account Link */}
      <div className="flex items-center justify-center gap-1.5 border-t border-line pt-4 text-xs text-slate">
        <span>New to TapYeti?</span>
        <Link
          href="/sign-up"
          className="inline-flex min-h-[44px] items-center whitespace-nowrap rounded-lg px-2 font-semibold text-navy transition-colors hover:bg-ivory-subtle"
        >
          Create account
        </Link>
      </div>
    </div>
  );
}
