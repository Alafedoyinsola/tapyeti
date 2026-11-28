import type { ReactNode } from "react";
import Link from "next/link";
import {
  ContactlessField,
  TapYetiWordmark,
} from "@/components/brand/tapyeti-brand";
import { TapIcon } from "@/components/ui/tap-icons";

type AuthShellProps = {
  eyebrow: string;
  title: string;
  description: string;
  asideHeading?: string;
  asideDescription?: string;
  mobileBannerTitle?: string;
  mobileBannerDescription?: string;
  backHref?: string;
  backLabel?: string;
  footerNote?: string;
  children: ReactNode;
};

export function AuthShell({
  eyebrow,
  title,
  description,
  asideHeading = "Your counter, ready for contactless Celo payments.",
  asideDescription = "Access your TapYeti merchant workspace to manage your business profile, verify your receiving wallet on Celo Mainnet, and prepare your NFC and QR payment points.",
  mobileBannerTitle = "Contactless merchant workspace",
  mobileBannerDescription = "Secure account access for your Celo Mainnet payment point.",
  backHref = "/",
  backLabel = "Back to TapYeti",
  footerNote = "Protected Supabase authentication · No wallet private keys requested",
  children,
}: AuthShellProps) {
  return (
    <div className="grid min-h-screen bg-ivory text-navy lg:grid-cols-[0.95fr_1.05fr]">
      {/* Left Branded Editorial Panel (Desktop) */}
      <aside className="bg-tactile-grid-dark relative hidden flex-col justify-between overflow-hidden bg-navy p-12 text-ivory lg:flex xl:p-16">
        <ContactlessField
          surface="dark"
          animated
          className="absolute -right-28 -bottom-28 h-[460px] w-[460px] opacity-85"
        />

        <div className="relative z-10">
          <TapYetiWordmark href="/" surface="dark" size="md" showTagline />
        </div>

        <div className="relative z-10 max-w-md">
          <p className="inline-flex items-center gap-2 rounded-full border border-citron/30 bg-citron/10 px-3 py-1 font-mono text-[11px] font-medium tracking-wider text-citron uppercase">
            <span
              className="h-1.5 w-1.5 rounded-full bg-citron"
              aria-hidden="true"
            />
            Merchant Workspace
          </p>

          <h1 className="font-display-tight mt-6 text-4xl leading-[1.08] font-bold text-ivory xl:text-[44px]">
            {asideHeading}
          </h1>

          <p className="mt-5 text-sm leading-7 text-ivory/80">
            {asideDescription}
          </p>

          <ul className="mt-9 space-y-4 border-t border-ivory/15 pt-7">
            {[
              {
                icon: "lock" as const,
                title: "Email & password protection",
                detail:
                  "Encrypted credentials with Supabase SSR cookie sessions and secure password recovery.",
              },
              {
                icon: "shield" as const,
                title: "Cryptographic wallet ownership",
                detail:
                  "Prove control of your Celo receiving wallet with a signature—never a seed phrase.",
              },
              {
                icon: "nfc" as const,
                title: "Built for USD₮ & native CELO",
                detail:
                  "Direct wallet-to-wallet settlement on Celo Mainnet (42220).",
              },
            ].map((item) => (
              <li key={item.title} className="flex items-start gap-3.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-ivory/20 bg-navy-elevated text-citron">
                  <TapIcon name={item.icon} className="h-4 w-4" />
                </span>
                <div>
                  <p className="text-sm font-semibold text-ivory">
                    {item.title}
                  </p>
                  <p className="mt-0.5 text-xs text-ivory/75">{item.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className="relative z-10 flex items-center justify-between text-xs text-ivory/75">
          <span className="font-mono">CELO MAINNET · 42220</span>
          <span>Tap. Authorize. Pay.</span>
        </div>
      </aside>

      {/* Right Authentication Stage */}
      <main className="flex flex-col justify-between px-5 py-6 sm:px-10 lg:px-16 lg:py-12">
        <div className="mx-auto flex w-full max-w-md items-center justify-between gap-3">
          <div className="lg:hidden">
            <TapYetiWordmark href="/" surface="light" size="sm" />
          </div>
          <Link
            href={backHref}
            className="ml-auto inline-flex min-h-[44px] items-center gap-1.5 whitespace-nowrap rounded-xl px-3 text-xs font-semibold text-slate transition-colors hover:bg-ivory-subtle hover:text-navy"
          >
            <span>{backLabel}</span>
          </Link>
        </div>

        <div className="mx-auto my-6 w-full max-w-md lg:my-10">
          {/* Compact Contactless Brand Header for Tablet & Mobile (< lg) */}
          <div className="bg-tactile-grid-dark relative mb-5 overflow-hidden rounded-2xl bg-navy px-5 py-4 text-ivory lg:hidden">
            <ContactlessField
              surface="dark"
              animated
              className="absolute -top-20 -right-20 h-56 w-56 opacity-80"
            />
            <div className="relative z-10">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold tracking-wider text-citron uppercase">
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-citron"
                    aria-hidden="true"
                  />
                  Tap. Authorize. Pay.
                </span>
                <span className="font-mono text-[10px] text-ivory/75">
                  CELO · 42220
                </span>
              </div>
              <p className="font-display-tight mt-2 text-lg font-bold text-ivory">
                {mobileBannerTitle}
              </p>
              <p className="mt-0.5 text-xs text-ivory/80">
                {mobileBannerDescription}
              </p>
            </div>
          </div>

          <div className="rounded-[24px] border border-line-strong bg-surface p-7 shadow-[0_20px_50px_-30px_rgba(11,22,44,0.16)] sm:p-10">
            <p className="font-mono text-[11px] font-semibold tracking-[0.16em] text-slate uppercase">
              {eyebrow}
            </p>

            <h2 className="font-display-tight mt-2.5 text-3xl font-bold text-navy">
              {title}
            </h2>

            <p className="mt-3 text-sm leading-6 text-slate">{description}</p>

            <div className="mt-7">{children}</div>
          </div>

          <div className="mt-6 flex items-center justify-center gap-2 text-xs text-slate">
            <TapIcon name="shield" className="h-3.5 w-3.5 shrink-0 text-navy" />
            <span>{footerNote}</span>
          </div>
        </div>

        <div className="mx-auto flex w-full max-w-md items-center justify-between text-[11px] text-slate-muted">
          <span>TapYeti Merchant Portal</span>
          <span className="font-mono">Celo · 42220</span>
        </div>
      </main>
    </div>
  );
}
