"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import QRCode from "qrcode";
import { NfcCounterPlaque } from "@/components/checkout/checkout-primitives";
import { TapIcon } from "@/components/ui/tap-icons";

const subscribeNoop = () => () => {};

export function CounterPlaqueCard({
  merchantName,
  isMerchantReady,
  publicCounterId,
  appOrigin,
}: {
  merchantName: string;
  isMerchantReady: boolean;
  publicCounterId: string | null;
  appOrigin: string;
}) {
  const [copied, setCopied] = useState(false);
  const [qrState, setQrState] = useState<{
    url: string;
    dataUrl: string;
  } | null>(null);

  const resolvedOrigin = useSyncExternalStore(
    subscribeNoop,
    () => window.location.origin,
    () => appOrigin
  );

  const counterPath = publicCounterId ? `/c/${publicCounterId}` : null;
  const counterUrl = counterPath ? `${resolvedOrigin}${counterPath}` : null;

  useEffect(() => {
    if (!counterUrl) {
      return;
    }

    let cancelled = false;
    QRCode.toDataURL(counterUrl, {
      width: 180,
      margin: 2,
      color: { dark: "#0B162C", light: "#FFFFFF" },
    })
      .then((dataUrl) => {
        if (!cancelled) setQrState({ url: counterUrl, dataUrl });
      })
      .catch(() => {
        if (!cancelled) setQrState(null);
      });

    return () => {
      cancelled = true;
    };
  }, [counterUrl]);

  const qrDataUrl =
    counterUrl && qrState?.url === counterUrl ? qrState.dataUrl : null;

  async function copyCounterUrl() {
    if (!counterUrl || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(counterUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="space-y-3">
      <NfcCounterPlaque
        compact
        merchantName={merchantName}
        subtitle={
          isMerchantReady && publicCounterId
            ? "Reusable NFC sticker & QR counter link"
            : isMerchantReady
              ? "Counter plaque identity ready for NFC & QR"
              : "Preview of your counter payment point"
        }
        statusLabel={
          isMerchantReady && publicCounterId
            ? "NFC counter live"
            : isMerchantReady
              ? "Wallet verified"
              : "Setup preview"
        }
      />

      {publicCounterId && counterPath && (
        <div className="rounded-[22px] border border-line-strong bg-surface p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="font-mono text-[10px] font-semibold tracking-[0.14em] text-slate uppercase">
                NFC NDEF / QR Counter URL
              </p>
              <p className="mt-1.5 break-all rounded-lg border border-line bg-ivory/75 px-3 py-2 font-mono text-[11px] text-navy">
                {counterUrl}
              </p>

              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={copyCounterUrl}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong bg-ivory px-3 text-xs font-semibold text-navy hover:border-navy"
                >
                  <TapIcon
                    name={copied ? "check" : "copy"}
                    className="h-3.5 w-3.5"
                  />
                  <span>{copied ? "Copied" : "Copy NFC URL"}</span>
                </button>

                <Link
                  href={counterPath}
                  target="_blank"
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-navy px-3 text-xs font-semibold text-ivory hover:bg-navy-elevated"
                >
                  <span>Test counter tap</span>
                  <TapIcon name="arrow" className="h-3.5 w-3.5 text-citron" />
                </Link>
              </div>
            </div>

            {qrDataUrl && (
              <div className="shrink-0 rounded-xl border border-line bg-white p-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt="Reusable counter QR code"
                  width={92}
                  height={92}
                  className="h-[92px] w-[92px] rounded"
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
