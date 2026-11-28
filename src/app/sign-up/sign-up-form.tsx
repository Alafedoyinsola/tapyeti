"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { PasswordField } from "@/components/auth/password-field";
import { TapIcon } from "@/components/ui/tap-icons";

const MIN_PASSWORD_LENGTH = 8;

function formatSignUpError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();

  if (lower.includes("already registered") || lower.includes("already exists")) {
    return "An account with this email already exists. Sign in or use 'Set a password for my existing account' if you previously signed in without a password.";
  }

  if (lower.includes("password") && (lower.includes("weak") || lower.includes("short") || lower.includes("least"))) {
    return "Choose a stronger password with at least 8 characters.";
  }

  if (lower.includes("rate limit") || lower.includes("too many")) {
    return "Too many registration attempts. Please wait a moment and try again.";
  }

  return "Could not create your account right now. Please try again.";
}

export default function SignUpForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submittingRef.current) {
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!normalizedEmail) {
      setError("Enter a valid business email address.");
      return;
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      setError("Password must be at least 8 characters long.");
      return;
    }

    if (password !== confirmPassword) {
      setError("Passwords do not match. Re-enter both fields identically.");
      return;
    }

    submittingRef.current = true;
    setError("");
    setMessage("");
    setLoading(true);

    try {
      const supabase = createClient();

      const { data, error: signUpError } = await supabase.auth.signUp({
        email: normalizedEmail,
        password,
        options: {
          emailRedirectTo: `${window.location.origin}/auth/callback?next=/dashboard`,
        },
      });

      if (signUpError) {
        setError(formatSignUpError(signUpError.message));
        return;
      }

      // When Supabase email confirmation is disabled, a live session is returned immediately.
      if (data.session) {
        router.replace("/dashboard");
        router.refresh();
        return;
      }

      // When email confirmation is enabled (or an existing confirmed user triggers Supabase's
      // anti-enumeration obfuscated response without creating a duplicate), provide neutral guidance.
      setPassword("");
      setConfirmPassword("");
      setMessage(
        "Check your email to confirm your account before signing in. If you already had a passwordless TapYeti account with this email, use 'Set a password for my existing account' so your profile and verified wallet stay intact."
      );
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
            htmlFor="signup-email"
            className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
          >
            Business email address
          </label>

          <input
            id="signup-email"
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
          id="signup-password"
          name="password"
          label="Password"
          value={password}
          onChange={(val) => {
            setPassword(val);
            if (error) {
              setError("");
            }
          }}
          autoComplete="new-password"
          placeholder="Minimum 8 characters"
          minLength={MIN_PASSWORD_LENGTH}
          hint="Use at least 8 characters. Avoid reusing passwords from other services."
          disabled={loading}
        />

        <PasswordField
          id="signup-confirm-password"
          name="confirm_password"
          label="Confirm password"
          value={confirmPassword}
          onChange={(val) => {
            setConfirmPassword(val);
            if (error) {
              setError("");
            }
          }}
          autoComplete="new-password"
          placeholder="Re-enter your password"
          minLength={MIN_PASSWORD_LENGTH}
          disabled={loading}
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
              <span>Creating account...</span>
            </>
          ) : (
            <>
              <span>Create merchant account</span>
              <TapIcon name="arrow-right" className="h-4 w-4 text-citron" />
            </>
          )}
        </button>

        {message && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-start gap-3 rounded-xl border border-[#b7e1cc] bg-[#e7f6ee] p-4 text-sm leading-6 text-[#0e6343]"
          >
            <TapIcon name="check" className="mt-0.5 h-4 w-4 shrink-0" />
            <p>{message}</p>
          </div>
        )}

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

      <div className="space-y-2 border-t border-line pt-4 text-center text-xs text-slate">
        <div className="flex items-center justify-center gap-1.5">
          <span>Already have a merchant account?</span>
          <Link
            href="/sign-in"
            className="inline-flex min-h-[44px] items-center whitespace-nowrap rounded-lg px-2 font-semibold text-navy transition-colors hover:bg-ivory-subtle"
          >
            Sign in
          </Link>
        </div>
        <Link
          href="/forgot-password?mode=setup"
          className="inline-flex min-h-[44px] items-center whitespace-nowrap rounded-lg px-2 font-medium text-slate underline-offset-2 transition-colors hover:text-navy hover:underline"
        >
          Had a passwordless account? Set a password instead
        </Link>
      </div>
    </div>
  );
}
