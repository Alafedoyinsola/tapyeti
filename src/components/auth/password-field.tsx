"use client";

import { useState, type ReactNode } from "react";
import { TapIcon } from "@/components/ui/tap-icons";

type PasswordFieldProps = {
  id: string;
  name: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: "current-password" | "new-password";
  placeholder?: string;
  disabled?: boolean;
  minLength?: number;
  hint?: string;
  labelAction?: ReactNode;
};

export function PasswordField({
  id,
  name,
  label,
  value,
  onChange,
  autoComplete,
  placeholder = "Enter your password",
  disabled = false,
  minLength,
  hint,
  labelAction,
}: PasswordFieldProps) {
  const [visible, setVisible] = useState(false);
  const hintId = hint ? `${id}-hint` : undefined;

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <label
          htmlFor={id}
          className="block text-xs font-semibold tracking-wide text-navy uppercase"
        >
          {label}
        </label>
        {labelAction}
      </div>

      <div className="relative">
        <input
          id={id}
          name={name}
          type={visible ? "text" : "password"}
          autoComplete={autoComplete}
          required
          minLength={minLength}
          disabled={disabled}
          value={value}
          aria-describedby={hintId}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          className="w-full rounded-xl border border-line-strong bg-ivory/40 py-3.5 pr-12 pl-4 text-sm text-navy transition placeholder:text-slate-muted/75 hover:border-navy/40 focus:border-navy focus:bg-surface focus-visible:ring-2 focus-visible:ring-navy/20 disabled:cursor-not-allowed disabled:opacity-60"
        />

        <button
          type="button"
          onClick={() => setVisible((prev) => !prev)}
          disabled={disabled}
          aria-label={visible ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          aria-pressed={visible}
          className="absolute top-1/2 right-1 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-slate transition-colors hover:bg-ivory-subtle hover:text-navy disabled:cursor-not-allowed disabled:opacity-50"
        >
          <TapIcon name={visible ? "eye-off" : "eye"} className="h-4.5 w-4.5" />
        </button>
      </div>

      {hint && (
        <p id={hintId} className="mt-1.5 text-xs text-slate">
          {hint}
        </p>
      )}
    </div>
  );
}
