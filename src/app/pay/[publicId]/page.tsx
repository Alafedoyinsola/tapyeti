import { Suspense } from "react";
import Link from "next/link";
import { TapYetiWordmark } from "@/components/brand/tapyeti-brand";
import { PayCheckoutClient } from "@/components/checkout/pay-checkout-client";
import { TapIcon } from "@/components/ui/tap-icons";
import {
  isValidPublicInvoiceId,
  type PublicPaymentRequest,
} from "@/lib/payments/constants";
import { createClient } from "@/lib/supabase/server";

type PayPageProps = {
  params: Promise<{ publicId: string }>;
};

export default function PayInvoicePage({ params }: PayPageProps) {
  return (
    <div className="flex min-h-screen flex-col bg-ivory text-navy">
      <header className="border-b border-line bg-ivory/95">
        <div className="mx-auto flex h-16 max-w-3xl items-center justify-between px-5">
          <TapYetiWordmark href="/" surface="light" size="sm" />
          <span className="font-mono text-[11px] font-medium text-slate uppercase">
            Non-custodial Celo checkout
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
                Loading verified payment request...
              </p>
            </div>
          }
        >
          <PayInvoiceContent params={params} />
        </Suspense>
      </main>
    </div>
  );
}

async function PayInvoiceContent({ params }: PayPageProps) {
  const { publicId } = await params;

  if (!isValidPublicInvoiceId(publicId)) {
    return (
      <div className="w-full max-w-md rounded-[22px] border border-line-strong bg-surface p-7 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-ivory text-navy">
          <TapIcon name="alert" className="h-5 w-5" />
        </div>
        <h1 className="font-display-tight mt-4 text-xl font-bold text-navy">
          Invalid payment link
        </h1>
        <p className="mt-2 text-sm text-slate">
          This TapYeti checkout URL is malformed. Please tap the merchant&apos;s
          NFC sticker or scan their QR code again.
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
  const { data, error } = await supabase.rpc("get_public_payment_request", {
    p_public_id: publicId,
  });

  const invoice = (Array.isArray(data) ? data[0] : data) as
    | PublicPaymentRequest
    | undefined;

  if (error || !invoice) {
    return (
      <div className="w-full max-w-md rounded-[22px] border border-line-strong bg-surface p-7 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-ivory text-navy">
          <TapIcon name="receipt" className="h-5 w-5" />
        </div>
        <h1 className="font-display-tight mt-4 text-xl font-bold text-navy">
          Payment request not found
        </h1>
        <p className="mt-2 text-sm text-slate">
          We couldn&apos;t find this payment request. Ask the merchant to issue a
          fresh payment request or check the link.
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

  return <PayCheckoutClient initialInvoice={invoice} />;
}
