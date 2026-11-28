"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { PasswordField } from "@/components/auth/password-field";
import { TapIcon } from "@/components/ui/tap-icons";

const MIN_PASSWORD_LENGTH = 8;

function formatUpdateError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();

  if (lower.includes("same password") || lower.includes("different from the old")) {
    return "Your new password must be different from your previous password.";
  }

  if (lower.includes("weak") || lower.includes("short") || lower.includes("least")) {
    return "Choose a stronger password with at least 8 characters.";
  }

  if (lower.includes("session") || lower.includes("expired") || lower.includes("jwt")) {
    return "Your recovery session has expired. Request a new password reset link and try again.";
  }

  return "Could not update your password right now. Please try again.";
}

export default function ResetPasswordForm({
  email,
}: {
  email: string | null;
}) {
  const router = useRouter();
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

      const { error: updateError } = await supabase.auth.updateUser({
        password,
      });

      if (updateError) {
        setError(formatUpdateError(updateError.message));
        return;
      }

      setPassword("");
      setConfirmPassword("");
      setMessage(
        "Your password has been updated. Opening your TapYeti merchant workspace..."
      );

      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("Something went wrong while saving your password. Please try again.");
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {email && (
        <div className="rounded-xl border border-line bg-ivory/75 px-4 py-3">
          <p className="font-mono text-[10px] font-semibold tracking-wider text-slate uppercase">
            Updating password for
          </p>
          <p className="mt-0.5 truncate text-sm font-semibold text-navy">
            {email}
          </p>
        </div>
      )}

      <PasswordField
        id="new-password"
        name="password"
        label="New password"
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
        hint="Use at least 8 characters."
        disabled={loading}
      />

      <PasswordField
        id="confirm-new-password"
        name="confirm_password"
        label="Confirm new password"
        value={confirmPassword}
        onChange={(val) => {
          setConfirmPassword(val);
          if (error) {
            setError("");
          }
        }}
        autoComplete="new-password"
        placeholder="Re-enter your new password"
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
            <span>Saving password...</span>
          </>
        ) : (
          <>
            <span>Save password and continue</span>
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
  );
}
