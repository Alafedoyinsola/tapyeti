import Link from "next/link";

type MarkTheme = "navy" | "citron" | "ivory";
type MarkSize = "sm" | "md" | "lg";

const MARK_DIMENSIONS: Record<MarkSize, string> = {
  sm: "h-8 w-8",
  md: "h-9 w-9",
  lg: "h-12 w-12",
};

/**
 * TapYeti Emblem — "The Tap Node"
 * A grounded physical tap focal point radiating calibrated contactless NFC arcs.
 * Designed to scale cleanly from favicons and headers to QR medallions and NFC stickers.
 */
export function TapYetiMark({
  theme = "navy",
  size = "md",
  className = "",
}: {
  theme?: MarkTheme;
  size?: MarkSize;
  className?: string;
}) {
  const palette = {
    navy: {
      bg: "#0B162C",
      ringOuter: "rgba(246, 244, 238, 0.45)",
      ringInner: "#F6F4EE",
      node: "#D4F234",
      stroke: "rgba(246, 244, 238, 0.14)",
    },
    citron: {
      bg: "#D4F234",
      ringOuter: "rgba(11, 22, 44, 0.42)",
      ringInner: "#0B162C",
      node: "#0B162C",
      stroke: "rgba(11, 22, 44, 0.12)",
    },
    ivory: {
      bg: "#F6F4EE",
      ringOuter: "rgba(11, 22, 44, 0.38)",
      ringInner: "#0B162C",
      node: "#0B162C",
      stroke: "#DFDBD0",
    },
  }[theme];

  return (
    <svg
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      className={`${MARK_DIMENSIONS[size]} shrink-0 ${className}`}
    >
      <rect
        x="0.75"
        y="0.75"
        width="38.5"
        height="38.5"
        rx="11"
        fill={palette.bg}
        stroke={palette.stroke}
        strokeWidth="1.5"
      />
      {/* Outer calibrated contactless wave */}
      <path
        d="M12.5 11.25C20.5 11.25 28.75 19.5 28.75 27.5"
        stroke={palette.ringOuter}
        strokeWidth="2.4"
        strokeLinecap="round"
      />
      {/* Inner verification arc */}
      <path
        d="M12.5 17.5C17.35 17.5 22.5 22.65 22.5 27.5"
        stroke={palette.ringInner}
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      {/* Focal Tap Core */}
      <circle cx="13.5" cy="26.5" r="3.6" fill={palette.node} />
    </svg>
  );
}

/**
 * TapYeti Wordmark + Symbol lockup.
 */
export function TapYetiWordmark({
  href = "/",
  surface = "light",
  size = "md",
  showTagline = false,
}: {
  href?: string | null;
  surface?: "light" | "dark";
  size?: "sm" | "md" | "lg";
  showTagline?: boolean;
}) {
  const isDark = surface === "dark";
  const textSize = {
    sm: "text-lg",
    md: "text-[22px]",
    lg: "text-2xl",
  }[size];

  const content = (
    <span className="inline-flex shrink-0 items-center gap-2.5 whitespace-nowrap">
      <TapYetiMark theme={isDark ? "citron" : "navy"} size={size} />
      <span className="flex flex-col">
        <span
          className={`font-display-tight ${textSize} inline-flex items-baseline whitespace-nowrap leading-none font-bold ${
            isDark ? "text-ivory" : "text-navy"
          }`}
        >
          <span>tap</span>
          <span className={isDark ? "text-ivory/80 font-semibold" : "text-navy/75 font-semibold"}>
            yeti
          </span>
          <span
            className={`ml-0.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
              isDark ? "bg-citron" : "bg-citron ring-1 ring-navy/25"
            }`}
            aria-hidden="true"
          />
        </span>
        {showTagline && (
          <span
            className={`mt-1 whitespace-nowrap text-[10px] font-medium tracking-[0.14em] uppercase ${
              isDark ? "text-ivory/75" : "text-slate"
            }`}
          >
            Tap. Authorize. Pay.
          </span>
        )}
      </span>
    </span>
  );

  if (href === null) {
    return content;
  }

  return (
    <Link
      href={href}
      aria-label="TapYeti home"
      className={`inline-flex min-h-[44px] shrink-0 items-center rounded-xl transition-opacity hover:opacity-90 ${
        isDark ? "focus-citron" : ""
      }`}
    >
      {content}
    </Link>
  );
}

/**
 * Architectural concentric NFC signal arcs used as purposeful composition
 * backdrops on Midnight Navy stages, sign-in panels, and payment cards.
 */
export function ContactlessField({
  surface = "dark",
  animated = false,
  className = "",
}: {
  surface?: "dark" | "light";
  animated?: boolean;
  className?: string;
}) {
  const strokeMain =
    surface === "dark" ? "rgba(246, 244, 238, 0.11)" : "rgba(11, 22, 44, 0.08)";
  const strokeAccent =
    surface === "dark" ? "rgba(212, 242, 52, 0.28)" : "rgba(11, 22, 44, 0.14)";

  return (
    <svg
      viewBox="0 0 420 420"
      fill="none"
      aria-hidden="true"
      className={`pointer-events-none select-none ${className}`}
    >
      <circle
        cx="210"
        cy="210"
        r="58"
        stroke={strokeAccent}
        strokeWidth="1.25"
        className={animated ? "animate-tap-arc" : undefined}
      />
      <circle
        cx="210"
        cy="210"
        r="106"
        stroke={strokeMain}
        strokeWidth="1"
        strokeDasharray="6 6"
      />
      <circle
        cx="210"
        cy="210"
        r="154"
        stroke={strokeMain}
        strokeWidth="1"
        className={animated ? "animate-tap-arc-delayed" : undefined}
      />
      <circle
        cx="210"
        cy="210"
        r="202"
        stroke={strokeMain}
        strokeWidth="1"
      />
      {/* Directional contactless arc highlight */}
      <path
        d="M210 104C268.542 104 316 151.458 316 210"
        stroke={strokeAccent}
        strokeWidth="2"
        strokeLinecap="round"
        className={animated ? "animate-tap-arc" : undefined}
      />
      <path
        d="M210 56C295.052 56 364 124.948 364 210"
        stroke={strokeAccent}
        strokeWidth="1.5"
        strokeLinecap="round"
        opacity="0.55"
        className={animated ? "animate-tap-arc-delayed" : undefined}
      />
    </svg>
  );
}
