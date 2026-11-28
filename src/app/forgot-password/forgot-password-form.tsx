"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { TapIcon } from "@/components/ui/tap-icons";

export default function ForgotPasswordForm({
  isSetupMode,
}: {
  isSetupMode: boolean;
}) {
  const [email, setEmail] = useState("");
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
      setError("Enter your business email address.");
      return;
    }

    submittingRef.current = true;
    setError("");
    setMessage("");
    setLoading(true);

    try {
      const supabase = createClient();

      const { error: resetError } = await supabase.auth.resetPasswordForEmail(
        normalizedEmail,
        {
          redirectTo: `${window.location.origin}/auth/callback?next=/reset-password`,
        }
      );

      if (resetError) {
        if (
          resetError.message.toLowerCase().includes("rate limit") ||
          resetError.message.toLowerCase().includes("security purposes")
        ) {
          setError(
            "Please wait a moment before requesting another recovery email."
          );
          return;
        }
        setError(
          "Could not send the recovery email right now. Please try again."
        );
        return;
      }

      // Neutral confirmation message avoids account enumeration.
      setMessage(
        "If a TapYeti merchant account exists for that email address, we've sent a secure link to set your new password. Open the link on this device to continue."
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
            htmlFor="recovery-email"
            className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
          >
            Business email address
          </label>

          <input
            id="recovery-email"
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
              <span>Sending secure link...</span>
            </>
          ) : (
            <>
              <span>
                {isSetupMode
                  ? "Send password setup link"
                  : "Send password reset link"}
              </span>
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

      <div className="rounded-xl border border-line bg-ivory/75 p-4 text-xs leading-5 text-slate">
        <p className="font-semibold text-navy">Your merchant data stays intact</p>
        <p className="mt-1">
          Setting or resetting your password updates credentials on your
          existing Supabase account—your business name and verified Celo Mainnet
          receiving wallet are never altered or duplicated.
        </p>
      </div>

      <div className="flex items-center justify-center gap-1.5 border-t border-line pt-4 text-xs text-slate">
        <span>Remembered your password?</span>
        <Link
          href="/sign-in"
          className="inline-flex min-h-[44px] items-center whitespace-nowrap rounded-lg px-2 font-semibold text-navy transition-colors hover:bg-ivory-subtle"
        >
          Back to sign in
        </Link>
      </div>
    </div>
  );
}
