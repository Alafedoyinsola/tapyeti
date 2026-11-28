export type StatusTone =
  | "verified"
  | "paid"
  | "pending"
  | "expired"
  | "cancelled"
  | "unconfigured"
  | "network"
  | "citron";

const TONE_STYLES: Record<
  StatusTone,
  { container: string; dot: string; defaultLabel: string }
> = {
  verified: {
    container:
      "border-[#b7e1cc] bg-[#e7f6ee] text-[#0e6343]",
    dot: "bg-[#11845a]",
    defaultLabel: "Verified",
  },
  paid: {
    container:
      "border-[#b7e1cc] bg-[#e7f6ee] text-[#0e6343]",
    dot: "bg-[#11845a]",
    defaultLabel: "Paid",
  },
  pending: {
    container:
      "border-[#efd596] bg-[#fef7e6] text-[#7c4a08]",
    dot: "bg-[#c67c10]",
    defaultLabel: "Pending",
  },
  expired: {
    container:
      "border-line-strong bg-ivory-subtle text-slate",
    dot: "bg-slate-muted",
    defaultLabel: "Expired",
  },
  cancelled: {
    container:
      "border-[#f5c2cd] bg-[#fff1f3] text-[#9b1636]",
    dot: "bg-[#c42348]",
    defaultLabel: "Cancelled",
  },
  unconfigured: {
    container:
      "border-line bg-ivory text-slate",
    dot: "bg-slate-muted/60",
    defaultLabel: "Not configured",
  },
  network: {
    container:
      "border-navy/15 bg-navy/[0.04] text-navy",
    dot: "bg-citron ring-1 ring-navy/30",
    defaultLabel: "Celo Mainnet",
  },
  citron: {
    container:
      "border-citron bg-citron text-navy",
    dot: "bg-navy",
    defaultLabel: "Active",
  },
};

export function StatusBadge({
  tone,
  label,
  pulse = false,
  className = "",
}: {
  tone: StatusTone;
  label?: string;
  pulse?: boolean;
  className?: string;
}) {
  const style = TONE_STYLES[tone];

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold tracking-tight ${style.container} ${className}`}
    >
      <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
        {pulse && (
          <span
            className={`animate-tap-pulse absolute inline-flex h-full w-full rounded-full ${style.dot}`}
          />
        )}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${style.dot}`} />
      </span>
      <span>{label ?? style.defaultLabel}</span>
    </span>
  );
}
