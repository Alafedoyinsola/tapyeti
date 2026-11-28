export type SecurityHeader = {
  readonly key: string;
  readonly value: string;
};

function extractOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function toWebSocketOrigin(httpsOrigin: string): string | null {
  try {
    const parsed = new URL(httpsOrigin);
    if (parsed.protocol === "https:") {
      return `wss://${parsed.host}`;
    }
    if (parsed.protocol === "http:") {
      return `ws://${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Builds TapYeti's Content-Security-Policy-Report-Only header value based on verified
 * browser-side external origins used by the application:
 * - Self-hosted fonts via `next/font/google` (`font-src 'self' data:`)
 * - QR code PNG data URIs (`img-src 'self' data: blob:`)
 * - Next.js hydration & injected wallet providers (`script-src 'self' 'unsafe-inline'`)
 * - Supabase Auth/PostgREST origin (pinned to `NEXT_PUBLIC_SUPABASE_URL` when set)
 * - Public Celo Mainnet RPCs (`forno.celo.org`, `celo-rpc.publicnode.com`)
 * - Altana Relay (`https://relay.altana.network`)
 *
 * Server-only `CELO_RPC_URL` is intentionally excluded so private RPC provider hostnames
 * or tenant identifiers are never reflected in browser response headers.
 */
export function buildReportOnlyCsp(options?: {
  readonly supabaseUrl?: string | null;
}): string {
  const supabaseOrigin = extractOrigin(
    options?.supabaseUrl !== undefined
      ? options.supabaseUrl
      : process.env.NEXT_PUBLIC_SUPABASE_URL
  );

  const connectSources = new Set<string>(["'self'"]);

  if (supabaseOrigin) {
    connectSources.add(supabaseOrigin);
    const wsOrigin = toWebSocketOrigin(supabaseOrigin);
    if (wsOrigin) connectSources.add(wsOrigin);
  } else {
    // Fallback only when NEXT_PUBLIC_SUPABASE_URL is absent at build time.
    connectSources.add("https://*.supabase.co");
    connectSources.add("wss://*.supabase.co");
  }

  connectSources.add("https://forno.celo.org");
  connectSources.add("https://celo-rpc.publicnode.com");
  connectSources.add("https://relay.altana.network");

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline'",
    `connect-src ${Array.from(connectSources).join(" ")}`,
  ].join("; ");
}

/**
 * Returns TapYeti's HTTP response security headers for Next.js `headers()`.
 * - CSP is strictly `Content-Security-Policy-Report-Only` so checkout, auth, QR rendering,
 *   and injected browser wallets can be observed in production before enforcement.
 * - `Strict-Transport-Security` is emitted only in production HTTPS builds.
 */
export function buildSecurityHeaders(options?: {
  readonly isProduction?: boolean;
  readonly supabaseUrl?: string | null;
}): SecurityHeader[] {
  const isProduction =
    options?.isProduction ?? process.env.NODE_ENV === "production";

  const headers: SecurityHeader[] = [
    {
      key: "X-Content-Type-Options",
      value: "nosniff",
    },
    {
      key: "X-Frame-Options",
      value: "DENY",
    },
    {
      key: "Referrer-Policy",
      value: "strict-origin-when-cross-origin",
    },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
    },
    {
      key: "Content-Security-Policy-Report-Only",
      value: buildReportOnlyCsp({
        supabaseUrl: options?.supabaseUrl,
      }),
    },
  ];

  if (isProduction) {
    headers.push({
      key: "Strict-Transport-Security",
      value: "max-age=31536000; includeSubDomains",
    });
  }

  return headers;
}
