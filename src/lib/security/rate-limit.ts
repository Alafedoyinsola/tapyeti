import { createHash } from "node:crypto";

/**
 * Atomic Redis Lua fixed-window counter:
 * - Increments KEYS[1]
 * - Sets PEXPIRE atomically on first hit (or heals missing TTL)
 * - Returns {currentCount, remainingTtlMs} in one round-trip so concurrent
 *   serverless invocations across Vercel instances cannot race or bypass limits.
 */
export const ATOMIC_RATE_LIMIT_LUA_SCRIPT = [
  "local current = redis.call('INCR', KEYS[1])",
  "if current == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end",
  "local pttl = redis.call('PTTL', KEYS[1])",
  "if pttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); pttl = tonumber(ARGV[1]) end",
  "return {current, pttl}",
].join(" ");

export type RateLimitBucketConfig = {
  readonly scope: string;
  readonly maxRequests: number;
  readonly windowMs: number;
};

/**
 * Separate, reasoned limits for public payment endpoints:
 * - Checkout polls `POST /api/payments/verify` up to 20 times every 2.5s (~50s).
 *   30 req / 60s per (IP, publicId) comfortably supports a full 20-poll confirmation
 *   cycle + manual retry without blocking legitimate customers, while capping abuse.
 * - 45 req / 60s per IP for verification supports 1-2 concurrent checkouts behind shared
 *   merchant Wi-Fi NAT while stopping broad RPC-flooding attacks.
 * - Status endpoint allows 40 req / 60s per (IP, publicId) and 90 req / 60s per IP.
 */
export const RATE_LIMIT_POLICIES = {
  paymentVerify: {
    perIp: {
      scope: "pay_verify_ip",
      maxRequests: 45,
      windowMs: 60_000,
    },
    perIpAndInvoice: {
      scope: "pay_verify_ip_inv",
      maxRequests: 30,
      windowMs: 60_000,
    },
  },
  paymentStatus: {
    perIp: {
      scope: "pay_status_ip",
      maxRequests: 90,
      windowMs: 60_000,
    },
    perIpAndInvoice: {
      scope: "pay_status_ip_inv",
      maxRequests: 40,
      windowMs: 60_000,
    },
  },
} as const;

export type AtomicIncrementResult = {
  readonly count: number;
  readonly ttlMs: number;
};

export interface DistributedRateLimitStore {
  incrementAtomic(key: string, windowMs: number): Promise<AtomicIncrementResult>;
}

export type RateLimitCheckOutcome =
  | {
      readonly allowed: true;
      readonly status: "ok";
      readonly limit: number;
      readonly remaining: number;
      readonly resetAtEpochSec: number;
    }
  | {
      readonly allowed: true;
      readonly status: "unconfigured";
    }
  | {
      readonly allowed: false;
      readonly status: "limited";
      readonly httpStatus: 429;
      readonly limit: number;
      readonly remaining: 0;
      readonly retryAfterSec: number;
      readonly resetAtEpochSec: number;
    }
  | {
      readonly allowed: false;
      readonly status: "unavailable";
      readonly httpStatus: 503;
      readonly retryAfterSec: number;
    };

const UPSTASH_TIMEOUT_MS = 3_500;
let loggedUnconfiguredOnce = false;

function isValidIpToken(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  // IPv4 or IPv6 characters only (no whitespace, newlines, or arbitrary payloads)
  return /^[0-9a-fA-F:.]+$/.test(trimmed);
}

function firstIpFromList(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const first = headerValue.split(",")[0]?.trim() ?? "";
  return isValidIpToken(first) ? first : null;
}

/**
 * Extracts a client identity strictly from platform-verified forwarding headers.
 * Never trusts arbitrary client-supplied `x-forwarded-for` headers outside a verified
 * hosting platform. Returns a short SHA-256 hash so raw client IPs are never stored
 * in cleartext inside Redis keys.
 */
export function extractTrustedClientIdentity(
  headers: Pick<Headers, "get">,
  options?: {
    readonly isVercel?: boolean;
    readonly trustCloudflare?: boolean;
  }
): string {
  const isVercel = options?.isVercel ?? process.env.VERCEL === "1";
  const trustCloudflare =
    options?.trustCloudflare ?? process.env.RATE_LIMIT_TRUST_CLOUDFLARE === "true";

  let rawIdentity: string | null = null;

  if (isVercel) {
    // Vercel edge unconditionally overwrites `x-vercel-forwarded-for` and `x-real-ip`.
    rawIdentity =
      firstIpFromList(headers.get("x-vercel-forwarded-for")) ??
      firstIpFromList(headers.get("x-real-ip"));
  } else if (trustCloudflare) {
    rawIdentity = firstIpFromList(headers.get("cf-connecting-ip"));
  }

  // Fallback bucket prevents attackers from spoofing random X-Forwarded-For headers
  // when running outside a verified edge proxy.
  const normalized = rawIdentity ?? "unverified-client";
  return createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

/**
 * Creates a distributed atomic rate-limit store backed by Upstash Redis REST API.
 * Uses a single atomic `EVAL` Lua command over HTTPS (zero in-memory fallback, zero extra deps).
 */
export function createUpstashRedisRateLimitStore(config: {
  readonly restUrl: string;
  readonly restToken: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): DistributedRateLimitStore {
  const normalizedUrl = config.restUrl.replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? UPSTASH_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? fetch;

  return {
    async incrementAtomic(key: string, windowMs: number): Promise<AtomicIncrementResult> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetchImpl(normalizedUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.restToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([
            "EVAL",
            ATOMIC_RATE_LIMIT_LUA_SCRIPT,
            "1",
            key,
            String(windowMs),
          ]),
          cache: "no-store",
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Distributed rate limit store returned HTTP ${response.status}.`);
        }

        const payload = (await response.json()) as {
          result?: unknown;
          error?: unknown;
        };

        if (payload.error) {
          throw new Error("Distributed rate limit store returned a command error.");
        }

        if (
          !Array.isArray(payload.result) ||
          payload.result.length < 2
        ) {
          throw new Error("Distributed rate limit store returned an unexpected payload.");
        }

        const count = Number(payload.result[0]);
        const ttlMs = Number(payload.result[1]);

        if (!Number.isFinite(count) || count < 1 || !Number.isFinite(ttlMs)) {
          throw new Error("Distributed rate limit store returned invalid counter values.");
        }

        return {
          count,
          ttlMs: Math.max(1_000, ttlMs),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

let cachedEnvStoreKey: string | null = null;
let cachedEnvStore: DistributedRateLimitStore | null = null;

export type ResolvedStoreState =
  | { readonly status: "configured"; readonly store: DistributedRateLimitStore }
  | { readonly status: "unconfigured" }
  | { readonly status: "malformed" };

export function isProductionRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.VERCEL_ENV === "production" || env.NODE_ENV === "production";
}

/**
 * Resolves the configured Upstash Redis store from environment variables.
 * - Both missing -> `unconfigured`
 * - Only one set (partial credentials) or malformed/non-HTTPS URL -> `malformed`
 *   (always fails closed, never treated as healthy or bypassable by unconfigured opt-out)
 */
export function resolveConfiguredDistributedStore(
  env: Record<string, string | undefined> = process.env
): ResolvedStoreState {
  const restUrl = env.UPSTASH_REDIS_REST_URL?.trim() ?? "";
  const restToken = env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? "";

  if (!restUrl && !restToken) {
    return { status: "unconfigured" };
  }

  // Partial credentials must fail closed rather than silently passing as unconfigured.
  if (!restUrl || !restToken) {
    return { status: "malformed" };
  }

  try {
    const parsed = new URL(restUrl);
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (!isHttps && !isLocalHttp) {
      return { status: "malformed" };
    }
  } catch {
    return { status: "malformed" };
  }

  const cacheKey = `${restUrl}\0${restToken}`;
  if (cachedEnvStore && cachedEnvStoreKey === cacheKey) {
    return { status: "configured", store: cachedEnvStore };
  }

  const store = createUpstashRedisRateLimitStore({ restUrl, restToken });
  cachedEnvStoreKey = cacheKey;
  cachedEnvStore = store;
  return { status: "configured", store };
}

/**
 * Evaluates one or more atomic distributed rate-limit buckets.
 *
 * Failure & unconfigured semantics:
 * - Never silently substitutes an in-memory Map.
 * - Partial or malformed Upstash configuration ALWAYS fails closed (HTTP 503 + Retry-After: 30),
 *   even if `RATE_LIMIT_ALLOW_UNCONFIGURED=true`.
 * - Missing Upstash configuration:
 *     - In production (`VERCEL_ENV === "production"` or `NODE_ENV === "production"`):
 *       FAILS CLOSED by default (HTTP 503 + Retry-After: 30) unless the deliberate override
 *       `RATE_LIMIT_ALLOW_UNCONFIGURED=true` is explicitly set (must NOT be enabled for public
 *       production traffic).
 *     - In local development: passes through with `status: "unconfigured"` and logs a single warning.
 * - Configured provider failure or timeout ALWAYS fails closed (HTTP 503 + Retry-After: 15),
 *   regardless of `RATE_LIMIT_ALLOW_UNCONFIGURED`.
 */
export async function checkDistributedRateLimit(params: {
  readonly buckets: readonly {
    readonly config: RateLimitBucketConfig;
    readonly keySuffix: string;
  }[];
  readonly store?: DistributedRateLimitStore | null;
  readonly isProduction?: boolean;
  readonly allowUnconfiguredInProduction?: boolean;
  readonly env?: Record<string, string | undefined>;
  readonly nowMs?: number;
}): Promise<RateLimitCheckOutcome> {
  const env = params.env ?? process.env;
  const inProduction = params.isProduction ?? isProductionRuntime(env);
  const allowUnconfigured =
    params.allowUnconfiguredInProduction ??
    env.RATE_LIMIT_ALLOW_UNCONFIGURED === "true";

  let activeStore: DistributedRateLimitStore | null;

  if (params.store !== undefined) {
    activeStore = params.store;
  } else {
    const resolved = resolveConfiguredDistributedStore(env);
    if (resolved.status === "malformed") {
      console.error(
        "Distributed rate limit configuration is partial or malformed; failing closed."
      );
      return {
        allowed: false,
        status: "unavailable",
        httpStatus: 503,
        retryAfterSec: 30,
      };
    }
    activeStore = resolved.status === "configured" ? resolved.store : null;
  }

  if (!activeStore) {
    if (inProduction && !allowUnconfigured) {
      return {
        allowed: false,
        status: "unavailable",
        httpStatus: 503,
        retryAfterSec: 30,
      };
    }

    if (!loggedUnconfiguredOnce) {
      loggedUnconfiguredOnce = true;
      console.warn(
        "Distributed rate limiting is not configured (set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN for production)."
      );
    }

    return { allowed: true, status: "unconfigured" };
  }

  const nowMs = params.nowMs ?? Date.now();
  let tightestLimit = Number.POSITIVE_INFINITY;
  let tightestRemaining = Number.POSITIVE_INFINITY;
  let tightestResetAtSec = Math.ceil((nowMs + 60_000) / 1000);

  for (const bucket of params.buckets) {
    const redisKey = `tapyeti:rl:${bucket.config.scope}:${bucket.keySuffix}`;

    let result: AtomicIncrementResult;
    try {
      result = await activeStore.incrementAtomic(redisKey, bucket.config.windowMs);
    } catch {
      console.error("Distributed rate limit check failed for scope:", bucket.config.scope);
      return {
        allowed: false,
        status: "unavailable",
        httpStatus: 503,
        retryAfterSec: 15,
      };
    }

    const retryAfterSec = Math.max(1, Math.ceil(result.ttlMs / 1000));
    const resetAtEpochSec = Math.ceil((nowMs + result.ttlMs) / 1000);

    if (result.count > bucket.config.maxRequests) {
      return {
        allowed: false,
        status: "limited",
        httpStatus: 429,
        limit: bucket.config.maxRequests,
        remaining: 0,
        retryAfterSec,
        resetAtEpochSec,
      };
    }

    const remaining = Math.max(0, bucket.config.maxRequests - result.count);
    if (remaining < tightestRemaining) {
      tightestRemaining = remaining;
      tightestLimit = bucket.config.maxRequests;
      tightestResetAtSec = resetAtEpochSec;
    }
  }

  return {
    allowed: true,
    status: "ok",
    limit: Number.isFinite(tightestLimit) ? tightestLimit : 0,
    remaining: Number.isFinite(tightestRemaining) ? tightestRemaining : 0,
    resetAtEpochSec: tightestResetAtSec,
  };
}

export function buildRateLimitHeaders(
  outcome: RateLimitCheckOutcome
): Record<string, string> {
  if (outcome.status === "limited") {
    return {
      "Retry-After": String(outcome.retryAfterSec),
      "X-RateLimit-Limit": String(outcome.limit),
      "X-RateLimit-Remaining": "0",
      "X-RateLimit-Reset": String(outcome.resetAtEpochSec),
    };
  }

  if (outcome.status === "unavailable") {
    return {
      "Retry-After": String(outcome.retryAfterSec),
    };
  }

  if (outcome.status === "ok") {
    return {
      "X-RateLimit-Limit": String(outcome.limit),
      "X-RateLimit-Remaining": String(outcome.remaining),
      "X-RateLimit-Reset": String(outcome.resetAtEpochSec),
    };
  }

  return {};
}
