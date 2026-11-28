import { Suspense } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import {
  ContactlessField,
  TapYetiWordmark,
} from "@/components/brand/tapyeti-brand";
import { CounterPlaqueCard } from "@/components/dashboard/counter-plaque-card";
import { PaymentRequestsPanel } from "@/components/dashboard/payment-requests-panel";
import { StatusBadge } from "@/components/ui/status-badge";
import { TapIcon } from "@/components/ui/tap-icons";
import WalletConnection from "@/components/wallet-connection";
import { getAltanaCeloConfigSummary } from "@/lib/altana/config";
import {
  PAYMENT_REQUEST_SAFE_COLUMNS,
  type MerchantPaymentRequest,
} from "@/lib/payments/constants";
import { saveMerchantProfile, signOut } from "./actions";

type DashboardPageProps = {
  searchParams: Promise<{
    profile?: string;
    error?: string;
  }>;
};

type MerchantProfileSummary = {
  business_name: string | null;
  wallet_address: string | null;
  wallet_verified_at: string | null;
  wallet_chain_id: number | null;
  public_counter_id: string | null;
};

function formatShortAddress(address: string): string {
  return `${address.slice(0, 8)}...${address.slice(-6)}`;
}

function getAppOrigin(): string {
  const raw = process.env.APP_URL?.trim();
  if (!raw) return "http://localhost:3000";
  try {
    return new URL(raw).origin;
  } catch {
    return "http://localhost:3000";
  }
}

function isMissingSchemaObjectError(
  error: { code?: string; message?: string } | null
): boolean {
  if (!error) return false;
  if (
    error.code === "42703" ||
    error.code === "42P01" ||
    error.code === "PGRST204" ||
    error.code === "PGRST205"
  ) {
    return true;
  }
  const msg = (error.message ?? "").toLowerCase();
  return (
    msg.includes("public_counter_id") ||
    msg.includes("payment_requests") ||
    msg.includes("schema cache")
  );
}

export default function DashboardPage({ searchParams }: DashboardPageProps) {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-ivory px-5">
          <div className="relative flex h-12 w-12 items-center justify-center rounded-2xl bg-navy text-citron">
            <span
              aria-hidden="true"
              className="animate-tap-pulse absolute inset-0 rounded-2xl border-2 border-citron"
            />
            <TapIcon name="nfc" className="h-5 w-5" />
          </div>
          <p className="text-sm font-medium text-slate">
            Loading your merchant workspace...
          </p>
        </main>
      }
    >
      <DashboardContent searchParams={searchParams} />
    </Suspense>
  );
}

async function DashboardContent({ searchParams }: DashboardPageProps) {
  const params = await searchParams;
  const supabase = await createClient();

  const { data, error: authError } = await supabase.auth.getClaims();

  if (authError || !data?.claims) {
    redirect("/sign-in");
  }

  const userId = data.claims.sub;

  if (typeof userId !== "string") {
    redirect("/sign-in");
  }

  const email =
    typeof data.claims.email === "string"
      ? data.claims.email
      : "Merchant account";

  let profile: MerchantProfileSummary | null = null;
  let profileError: { code?: string; message?: string } | null = null;
  let migrationPending = false;

  const { data: fullProfile, error: fullProfileError } = await supabase
    .from("merchant_profiles")
    .select(
      "business_name, wallet_address, wallet_verified_at, wallet_chain_id, public_counter_id"
    )
    .eq("id", userId)
    .maybeSingle();

  if (fullProfileError && isMissingSchemaObjectError(fullProfileError)) {
    migrationPending = true;
    const { data: legacyProfile, error: legacyError } = await supabase
      .from("merchant_profiles")
      .select("business_name, wallet_address, wallet_verified_at, wallet_chain_id")
      .eq("id", userId)
      .maybeSingle();

    profileError = legacyError;
    profile = legacyProfile
      ? {
          ...legacyProfile,
          public_counter_id: null,
        }
      : null;
  } else {
    profileError = fullProfileError;
    profile = (fullProfile as MerchantProfileSummary | null) ?? null;
  }

  let paymentRequests: MerchantPaymentRequest[] = [];
  if (!migrationPending) {
    const { data: rows, error: requestsError } = await supabase
      .from("payment_requests")
      .select(PAYMENT_REQUEST_SAFE_COLUMNS)
      .order("created_at", { ascending: false })
      .limit(50);

    if (requestsError) {
      if (isMissingSchemaObjectError(requestsError)) {
        migrationPending = true;
      } else {
        console.error("Failed to load merchant payment requests:", requestsError.message);
      }
    } else if (rows) {
      paymentRequests = rows as unknown as MerchantPaymentRequest[];
    }
  }

  const appOrigin = getAppOrigin();
  const altanaConfig = getAltanaCeloConfigSummary();

  const hasBusinessProfile = Boolean(
    profile?.business_name && profile.business_name.trim().length >= 2
  );
  const hasVerifiedWallet = Boolean(
    profile?.wallet_address &&
      profile?.wallet_verified_at &&
      profile?.wallet_chain_id === 42220
  );
  const isMerchantReady = hasBusinessProfile && hasVerifiedWallet;

  return (
    <div className="min-h-screen bg-ivory text-navy">
      {/* Top Merchant Workspace Navigation */}
      <header className="sticky top-0 z-30 border-b border-line bg-ivory/95 backdrop-blur-md">
        <div className="mx-auto flex h-[72px] max-w-6xl items-center justify-between gap-4 px-5 sm:px-8">
          <div className="flex items-center gap-3.5">
            <TapYetiWordmark href="/" surface="light" size="sm" />
            <span
              aria-hidden="true"
              className="hidden h-5 w-px bg-line-strong sm:block"
            />
            <span className="hidden font-mono text-[11px] font-medium tracking-wider text-slate uppercase sm:inline">
              Merchant Workspace
            </span>
          </div>

          <div className="flex items-center gap-2.5 sm:gap-3.5">
            <StatusBadge
              tone="network"
              label="Celo · 42220"
              className="hidden sm:inline-flex"
            />

            <span className="hidden max-w-[200px] truncate rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-slate md:inline-block">
              {email}
            </span>

            <form action={signOut}>
              <button
                type="submit"
                className="inline-flex min-h-[44px] items-center justify-center whitespace-nowrap rounded-xl border border-line-strong bg-surface px-4 text-xs font-semibold text-navy transition-colors hover:border-navy hover:bg-ivory-subtle sm:text-sm"
              >
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 py-8 sm:px-8 sm:py-10">
        {/* Asymmetric Command Banner (Midnight Navy) */}
        <section
          aria-labelledby="merchant-command-heading"
          className="bg-tactile-grid-dark relative overflow-hidden rounded-[26px] bg-navy p-6 text-ivory sm:p-8 lg:p-10"
        >
          <ContactlessField
            surface="dark"
            animated
            className="absolute -top-20 -right-20 h-80 w-80 opacity-80"
          />

          <div className="relative z-10 grid items-center gap-8 lg:grid-cols-[1.2fr_0.8fr]">
            {/* Left: Business Identity & Readiness Progression */}
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-ivory/15 bg-ivory/8 px-3 py-1 font-mono text-[11px] font-medium text-citron">
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-citron"
                    aria-hidden="true"
                  />
                  {isMerchantReady ? "Counter ready" : "Account onboarding"}
                </span>
                <span className="font-mono text-[11px] text-ivory/75">
                  {email}
                </span>
              </div>

              <h1
                id="merchant-command-heading"
                className="font-display-tight mt-4 text-3xl font-bold text-ivory sm:text-4xl"
              >
                {profile?.business_name
                  ? profile.business_name
                  : "Set up your TapYeti business."}
              </h1>

              <p className="mt-2.5 max-w-xl text-sm leading-6 text-ivory/72">
                {isMerchantReady
                  ? "Your business identity and Celo Mainnet receiving wallet are verified. You are ready for TapYeti payment requests and NFC counter checkout."
                  : !hasBusinessProfile
                    ? "Save your business name first, then verify your Celo Mainnet receiving wallet to activate your payment point."
                    : "Your business profile is saved. Complete wallet verification below to lock in your Celo Mainnet receiving address."}
              </p>

              {/* 3-Step Merchant Readiness Stepper */}
              <ol
                aria-label="Merchant onboarding checklist"
                className="mt-6 flex flex-wrap gap-2.5 text-xs"
              >
                {[
                  { label: "01 Account", done: true },
                  { label: "02 Business profile", done: hasBusinessProfile },
                  { label: "03 Verified Celo wallet", done: hasVerifiedWallet },
                ].map((step) => (
                  <li
                    key={step.label}
                    className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 font-medium ${
                      step.done
                        ? "border-citron/35 bg-citron/12 text-citron"
                        : "border-ivory/15 bg-navy-elevated text-ivory/65"
                    }`}
                  >
                    <TapIcon
                      name={step.done ? "check" : "clock"}
                      className="h-3.5 w-3.5"
                    />
                    <span>{step.label}</span>
                  </li>
                ))}
              </ol>
            </div>

            {/* Right: Prominent Payment Request Action Panel */}
            <div className="rounded-2xl border border-ivory/15 bg-navy-elevated/95 p-5 sm:p-6">
              <div className="flex items-center justify-between gap-2">
                <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-ivory/80 uppercase">
                  Payment requests
                </p>
                <span className="whitespace-nowrap font-mono text-[10px] text-citron">
                  USD₮ · CELO
                </span>
              </div>

              <p className="font-display-tight mt-2 text-lg font-bold text-ivory">
                {isMerchantReady
                  ? "Ready to issue counter invoices"
                  : "Unlock contactless payment requests"}
              </p>

              <p className="mt-1.5 text-xs leading-5 text-ivory/80">
                {isMerchantReady && profile?.wallet_address
                  ? `Verified destination locked to ${formatShortAddress(profile.wallet_address)} on Celo Mainnet.`
                  : "Complete business profile and Celo wallet verification to enable USD₮ and native CELO payment requests."}
              </p>

              <div className="mt-5">
                {isMerchantReady ? (
                  <a
                    href="#payment-activity"
                    className="focus-citron inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-citron px-4 text-sm font-bold text-navy transition-colors hover:bg-citron-hover"
                  >
                    <TapIcon name="nfc" className="h-4 w-4" />
                    <span>Create &amp; manage payment requests</span>
                  </a>
                ) : (
                  <a
                    href={
                      hasBusinessProfile
                        ? "#receiving-wallet-heading"
                        : "#merchant-profile-heading"
                    }
                    className="focus-citron inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-citron px-4 text-sm font-bold text-navy transition-colors hover:bg-citron-hover"
                  >
                    <span>
                      {hasBusinessProfile
                        ? "Verify receiving wallet"
                        : "Complete business profile"}
                    </span>
                    <TapIcon name="arrow-right" className="h-4 w-4" />
                  </a>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Main Asymmetric 2-Column Workspace */}
        <div className="mt-8 grid items-start gap-7 lg:grid-cols-[1.15fr_0.85fr]">
          {/* Primary Column: Wallet Verification Milestone + Payment Requests */}
          <div className="space-y-7">
            <WalletConnection
              hasBusinessProfile={hasBusinessProfile}
              initialWalletAddress={
                hasVerifiedWallet ? (profile?.wallet_address ?? null) : null
              }
              initialVerifiedAt={
                hasVerifiedWallet ? (profile?.wallet_verified_at ?? null) : null
              }
            />

            <PaymentRequestsPanel
              isMerchantReady={isMerchantReady}
              migrationPending={migrationPending}
              initialPaymentRequests={paymentRequests}
              appOrigin={appOrigin}
            />
          </div>

          {/* Secondary Rail: Business Profile, Account Details & Counter Preview */}
          <div className="space-y-7">
            {/* Merchant Profile Form Card */}
            <section
              aria-labelledby="merchant-profile-heading"
              className="rounded-[22px] border border-line-strong bg-surface p-6 sm:p-7"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-slate uppercase">
                    Business identity
                  </p>
                  <h2
                    id="merchant-profile-heading"
                    className="font-display-tight mt-0.5 text-xl font-bold text-navy"
                  >
                    Your merchant profile
                  </h2>
                </div>
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-ivory text-navy">
                  <TapIcon name="store" className="h-4.5 w-4.5" />
                </span>
              </div>

              <p className="mt-2 text-sm leading-6 text-slate">
                {profile?.business_name
                  ? "This name is shown to customers when they tap your NFC sticker or scan your QR checkout."
                  : "Add your business name to set up your TapYeti merchant profile."}
              </p>

              {profileError && (
                <div
                  role="alert"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-4 text-sm text-[#9b1636]"
                >
                  <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
                  <p>
                    We couldn&apos;t load your business profile. Please refresh
                    the page and try again.
                  </p>
                </div>
              )}

              {params.profile === "saved" && (
                <div
                  role="status"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-[#b7e1cc] bg-[#e7f6ee] p-4 text-sm text-[#0e6343]"
                >
                  <TapIcon name="check" className="mt-0.5 h-4 w-4 shrink-0" />
                  <p>Your business profile has been saved successfully.</p>
                </div>
              )}

              {params.error === "invalid_name" && (
                <div
                  role="alert"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-4 text-sm text-[#9b1636]"
                >
                  <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
                  <p>Business name must contain between 2 and 100 characters.</p>
                </div>
              )}

              {params.error === "save_failed" && (
                <div
                  role="alert"
                  className="mt-5 flex items-start gap-2.5 rounded-xl border border-[#f5c2cd] bg-[#fff1f3] p-4 text-sm text-[#9b1636]"
                >
                  <TapIcon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
                  <p>We couldn&apos;t save your profile. Please try again.</p>
                </div>
              )}

              <form action={saveMerchantProfile} className="mt-6 space-y-4">
                <div>
                  <label
                    htmlFor="business_name"
                    className="mb-2 block text-xs font-semibold tracking-wide text-navy uppercase"
                  >
                    Business name
                  </label>

                  <input
                    id="business_name"
                    name="business_name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={100}
                    defaultValue={profile?.business_name ?? ""}
                    placeholder="e.g. Northstar Coffee"
                    className="w-full rounded-xl border border-line-strong bg-ivory/40 px-4 py-3 text-sm text-navy transition placeholder:text-slate-muted/75 hover:border-navy/40 focus:border-navy focus:bg-surface focus-visible:ring-2 focus-visible:ring-navy/20"
                  />
                </div>

                <button
                  type="submit"
                  disabled={!!profileError}
                  className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory transition-colors hover:bg-navy-elevated disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <span>
                    {profile?.business_name
                      ? "Update business profile"
                      : "Save business profile"}
                  </span>
                </button>
              </form>
            </section>

            {/* Account & Settlement Overview */}
            <section
              aria-labelledby="account-overview-heading"
              className="rounded-[22px] border border-line-strong bg-surface p-6 sm:p-7"
            >
              <h2
                id="account-overview-heading"
                className="font-display-tight text-lg font-bold text-navy"
              >
                Account overview
              </h2>

              <dl className="mt-5 divide-y divide-line text-sm">
                <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
                  <dt className="text-xs font-medium text-slate">Business</dt>
                  <dd className="text-right font-semibold text-navy">
                    {profile?.business_name ?? "Not yet registered"}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 py-3">
                  <dt className="text-xs font-medium text-slate">Account email</dt>
                  <dd className="max-w-[210px] truncate text-right font-medium text-navy">
                    {email}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 py-3">
                  <dt className="text-xs font-medium text-slate">Session</dt>
                  <dd>
                    <StatusBadge
                      tone="verified"
                      label="Authenticated"
                      className="px-2.5 py-0.5 text-[11px]"
                    />
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 py-3">
                  <dt className="text-xs font-medium text-slate">Network</dt>
                  <dd className="font-mono text-xs font-semibold text-navy">
                    Celo Mainnet · {altanaConfig.chainId}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 py-3">
                  <dt className="text-xs font-medium text-slate">
                    Altana ERC-8004
                  </dt>
                  <dd className="font-mono text-[11px] font-semibold text-navy">
                    {formatShortAddress(altanaConfig.erc8004Registry)}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 py-3">
                  <dt className="text-xs font-medium text-slate">
                    ERC-8021 attribution
                  </dt>
                  <dd className="font-mono text-[11px] font-semibold text-navy">
                    {altanaConfig.attributionCodes.join(", ")}
                  </dd>
                </div>

                <div className="py-3 last:pb-0">
                  <div className="flex items-center justify-between gap-4">
                    <dt className="text-xs font-medium text-slate">
                      Receiving wallet
                    </dt>
                    <dd>
                      {hasVerifiedWallet ? (
                        <StatusBadge
                          tone="verified"
                          label="Verified"
                          className="px-2.5 py-0.5 text-[11px]"
                        />
                      ) : (
                        <StatusBadge
                          tone="unconfigured"
                          label="Not configured"
                          className="px-2.5 py-0.5 text-[11px]"
                        />
                      )}
                    </dd>
                  </div>

                  {hasVerifiedWallet && profile?.wallet_address && (
                    <p className="mt-2.5 break-all rounded-lg border border-line bg-ivory/75 px-3 py-2 font-mono text-[11px] text-navy">
                      {profile.wallet_address}
                    </p>
                  )}
                </div>
              </dl>
            </section>

            {/* Counter Hardware & Live NFC/QR Counter Plaque */}
            <CounterPlaqueCard
              merchantName={profile?.business_name ?? "Your Business Name"}
              isMerchantReady={isMerchantReady}
              publicCounterId={profile?.public_counter_id ?? null}
              appOrigin={appOrigin}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
