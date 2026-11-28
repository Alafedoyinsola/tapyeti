import { Suspense } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { TapYetiWordmark } from "@/components/brand/tapyeti-brand";
import { NfcCounterPlaque } from "@/components/checkout/checkout-primitives";
import { TapIcon } from "@/components/ui/tap-icons";
import {
  isValidPublicCounterId,
  type PublicCounterCheckout,
} from "@/lib/payments/constants";
import { createClient } from "@/lib/supabase/server";

type CounterPageProps = {
  params: Promise<{ counterId: string }>;
};

export default function CounterEntryPage({ params }: CounterPageProps) {
  return (
    <div className="flex min-h-screen flex-col bg-ivory text-navy">
      <header className="border-b border-line bg-ivory/95">
        <div className="mx-auto flex h-16 max-w-3xl items-center justify-between px-5">
          <TapYetiWordmark href="/" surface="light" size="sm" />
          <span className="font-mono text-[11px] font-medium text-slate uppercase">
            NFC Counter Entry
          </span>
        </div>
      </header>

      <main className="flex flex-1 flex-col items-center justify-center px-5 py-10">
        <Suspense
          fallback={
            <div className="flex flex-col items-center gap-3">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-navy text-citron">
                <TapIcon name="nfc" className="h-5 w-5" />
              </div>
              <p className="text-sm font-medium text-slate">
                Checking active counter payment...
              </p>
            </div>
          }
        >
          <CounterEntryContent params={params} />
        </Suspense>
      </main>
    </div>
  );
}

async function CounterEntryContent({ params }: CounterPageProps) {
  const { counterId } = await params;

  if (!isValidPublicCounterId(counterId)) {
    return (
      <div className="w-full max-w-md rounded-[22px] border border-line-strong bg-surface p-7 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-ivory text-navy">
          <TapIcon name="alert" className="h-5 w-5" />
        </div>
        <h1 className="font-display-tight mt-4 text-xl font-bold text-navy">
          Invalid counter tag
        </h1>
        <p className="mt-2 text-sm text-slate">
          This NFC counter identifier is not valid. Please tap the merchant&apos;s
          TapYeti counter plaque again.
        </p>
        <Link
          href="/"
          className="mt-6 inline-flex h-11 items-center justify-center rounded-xl bg-navy px-5 text-sm font-semibold text-ivory hover:bg-navy-elevated"
        >
          Back to TapYeti
        </Link>
      </div>
    );
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("get_public_counter_checkout", {
    p_public_counter_id: counterId,
  });

  const counter = (Array.isArray(data) ? data[0] : data) as
    | PublicCounterCheckout
    | undefined;

  if (error || !counter) {
    return (
      <div className="w-full max-w-md rounded-[22px] border border-line-strong bg-surface p-7 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-ivory text-navy">
          <TapIcon name="nfc" className="h-5 w-5" />
        </div>
        <h1 className="font-display-tight mt-4 text-xl font-bold text-navy">
          Counter not active
        </h1>
        <p className="mt-2 text-sm text-slate">
          This counter payment point is not yet verified or does not exist.
        </p>
        <Link
          href="/"
          className="mt-6 inline-flex h-11 items-center justify-center rounded-xl bg-navy px-5 text-sm font-semibold text-ivory hover:bg-navy-elevated"
        >
          Back to TapYeti
        </Link>
      </div>
    );
  }

  if (counter.active_invoice_public_id) {
    redirect(`/pay/${counter.active_invoice_public_id}`);
  }

  return (
    <div className="w-full max-w-md space-y-5">
      <NfcCounterPlaque
        merchantName={counter.merchant_name}
        subtitle="Counter connected · Waiting for merchant invoice"
        statusLabel="Counter ready"
      />

      <div className="rounded-[22px] border border-line-strong bg-surface p-6 text-center">
        <h1 className="font-display-tight text-lg font-bold text-navy">
          No active payment at this counter yet
        </h1>
        <p className="mt-2 text-xs leading-6 text-slate">
          Ask <strong>{counter.merchant_name}</strong> to create and pin your
          order total, then tap refresh to review and approve your payment.
        </p>
        <a
          href={`/c/${counterId}`}
          className="mt-5 inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-navy px-5 text-sm font-semibold text-ivory hover:bg-navy-elevated"
        >
          <TapIcon name="refresh" className="h-4 w-4 text-citron" />
          <span>Check for active payment</span>
        </a>
      </div>
    </div>
  );
}
