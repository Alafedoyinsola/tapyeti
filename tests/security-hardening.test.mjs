import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { NextRequest } from "next/server.js";
import { privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import nextConfig from "../next.config.ts";
import {
  CELO_DEFAULT_PRIMARY_RPC_URL,
  CELO_DEFAULT_SECONDARY_RPC_URL,
  createCeloPublicClient,
  resolveCeloRpcUrls,
  verifyCeloWalletSignature,
} from "../src/lib/celo/rpc.ts";
import {
  RATE_LIMIT_POLICIES,
  buildRateLimitHeaders,
  checkDistributedRateLimit,
  createUpstashRedisRateLimitStore,
  extractTrustedClientIdentity,
  resolveConfiguredDistributedStore,
} from "../src/lib/security/rate-limit.ts";
import {
  buildReportOnlyCsp,
  buildSecurityHeaders,
} from "../src/lib/security/headers.ts";
import {
  getSupabasePublicConfig,
  sanitizeEnvValue,
} from "../src/lib/supabase/env.ts";

const REPO_ROOT = process.cwd();

// Built-in Node 24 module hook so route handlers using `@/*` and `server-only` can be
// directly imported and executed in route-level regression tests with zero extra deps.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return {
        url: "data:text/javascript,export {};",
        shortCircuit: true,
      };
    }
    if (
      specifier === "next/server" ||
      specifier === "next/cache" ||
      specifier === "next/headers"
    ) {
      return nextResolve(`${specifier}.js`, context);
    }
    if (specifier.startsWith("@/")) {
      const rel = specifier.slice(2);
      const candidates = [
        path.join(REPO_ROOT, "src", `${rel}.ts`),
        path.join(REPO_ROOT, "src", `${rel}.tsx`),
        path.join(REPO_ROOT, "src", rel, "index.ts"),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return {
            url: pathToFileURL(candidate).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

/**
 * Starts a real local HTTP server simulating Upstash Redis REST `EVAL` atomically
 * so concurrency and route-level tests exercise the real HTTP client + Lua contract.
 */
async function startMockUpstashServer(options = {}) {
  const counters = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (options.customHandler) {
        options.customHandler(req, res, Buffer.concat(chunks).toString("utf8"));
        return;
      }

      if (req.headers.authorization !== "Bearer test-upstash-token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body[0], "EVAL");
      const key = String(body[3]);
      const windowMs = Number(body[4]);
      const now = Date.now();

      const existing = counters.get(key);
      if (!existing || existing.expiresAt <= now) {
        const entry = { count: 1, expiresAt: now + windowMs };
        counters.set(key, entry);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: [entry.count, windowMs] }));
        return;
      }

      existing.count += 1;
      const ttlMs = Math.max(1, existing.expiresAt - now);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result: [existing.count, ttlMs] }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Starts a real local JSON-RPC HTTP server for deterministic RPC fallback tests.
 */
async function startMockJsonRpcServer(handler) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
      handler(payload, res, hits);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    getHits: () => hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("P1 Rate Limiting: allows requests below limit, returns 429 + Retry-After above limit, and supports 20-poll checkout", async () => {
  const mockUpstash = await startMockUpstashServer();
  try {
    const store = createUpstashRedisRateLimitStore({
      restUrl: mockUpstash.url,
      restToken: "test-upstash-token",
    });

    const invoiceId = "inv_1234567890abcdef1234567890abcd";
    const clientHash = extractTrustedClientIdentity(
      new Headers({ "x-vercel-forwarded-for": "203.0.113.10" }),
      { isVercel: true }
    );

    // Legitimate 20-poll checkout confirmation cycle on paymentVerify must NEVER be blocked
    for (let i = 1; i <= 20; i++) {
      const res = await checkDistributedRateLimit({
        store,
        buckets: [
          {
            config: RATE_LIMIT_POLICIES.paymentVerify.perIpAndInvoice,
            keySuffix: `${clientHash}:${invoiceId}`,
          },
        ],
      });
      assert.equal(res.allowed, true, `Legitimate poll ${i}/20 must be allowed`);
      assert.equal(res.status, "ok");
    }

    // Consume remaining 10 requests up to maxRequests = 30
    for (let i = 21; i <= 30; i++) {
      const res = await checkDistributedRateLimit({
        store,
        buckets: [
          {
            config: RATE_LIMIT_POLICIES.paymentVerify.perIpAndInvoice,
            keySuffix: `${clientHash}:${invoiceId}`,
          },
        ],
      });
      assert.equal(res.allowed, true);
    }

    // 31st request must return 429 with Retry-After header
    const blocked = await checkDistributedRateLimit({
      store,
      buckets: [
        {
          config: RATE_LIMIT_POLICIES.paymentVerify.perIpAndInvoice,
          keySuffix: `${clientHash}:${invoiceId}`,
        },
      ],
    });
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed && blocked.status === "limited") {
      assert.equal(blocked.httpStatus, 429);
      assert.ok(blocked.retryAfterSec >= 1);
      const headers = buildRateLimitHeaders(blocked);
      assert.ok(Number(headers["Retry-After"]) >= 1);
      assert.equal(headers["X-RateLimit-Remaining"], "0");
    } else {
      assert.fail("Expected status === 'limited' with HTTP 429");
    }

    // Legitimate 20-poll status check also succeeds cleanly
    for (let i = 1; i <= 20; i++) {
      const statusRes = await checkDistributedRateLimit({
        store,
        buckets: [
          {
            config: RATE_LIMIT_POLICIES.paymentStatus.perIpAndInvoice,
            keySuffix: `${clientHash}:${invoiceId}`,
          },
        ],
      });
      assert.equal(statusRes.allowed, true);
    }
  } finally {
    await mockUpstash.close();
  }
});

test("P1 Rate Limiting: concurrent requests cannot bypass atomic distributed limiter", async () => {
  const mockUpstash = await startMockUpstashServer();
  try {
    const store = createUpstashRedisRateLimitStore({
      restUrl: mockUpstash.url,
      restToken: "test-upstash-token",
    });

    const bucket = {
      config: { scope: "concurrency_test", maxRequests: 10, windowMs: 60_000 },
      keySuffix: "concurrent-client",
    };

    const outcomes = await Promise.all(
      Array.from({ length: 30 }, () =>
        checkDistributedRateLimit({ store, buckets: [bucket] })
      )
    );

    const allowedCount = outcomes.filter((o) => o.allowed).length;
    const limitedCount = outcomes.filter(
      (o) => !o.allowed && o.status === "limited" && o.httpStatus === 429
    ).length;

    assert.equal(allowedCount, 10, "Exactly maxRequests concurrent calls should succeed");
    assert.equal(limitedCount, 20, "All excess concurrent calls must receive 429");
  } finally {
    await mockUpstash.close();
  }
});

test("H1 + M3 Production Fail-Closed Default, Partial Credentials, and Opt-Out Semantics", async () => {
  const bucket = [
    {
      config: RATE_LIMIT_POLICIES.paymentVerify.perIp,
      keySuffix: "client-prod-check",
    },
  ];

  // Production (VERCEL_ENV=production) with missing Upstash creds MUST fail closed (503) by default
  const prodVercelMissing = await checkDistributedRateLimit({
    buckets: bucket,
    env: { VERCEL_ENV: "production", NODE_ENV: "development" },
  });
  assert.equal(prodVercelMissing.allowed, false);
  if (!prodVercelMissing.allowed) {
    assert.equal(prodVercelMissing.status, "unavailable");
    assert.equal(prodVercelMissing.httpStatus, 503);
    assert.ok(Number(buildRateLimitHeaders(prodVercelMissing)["Retry-After"]) >= 1);
  }

  // Production (NODE_ENV=production) with missing Upstash creds MUST fail closed (503) by default
  const prodNodeMissing = await checkDistributedRateLimit({
    buckets: bucket,
    env: { NODE_ENV: "production" },
  });
  assert.equal(prodNodeMissing.allowed, false);
  if (!prodNodeMissing.allowed) {
    assert.equal(prodNodeMissing.httpStatus, 503);
  }

  // Production with deliberate RATE_LIMIT_ALLOW_UNCONFIGURED=true follows documented opt-out
  const prodOptOut = await checkDistributedRateLimit({
    buckets: bucket,
    env: {
      VERCEL_ENV: "production",
      NODE_ENV: "production",
      RATE_LIMIT_ALLOW_UNCONFIGURED: "true",
    },
  });
  assert.equal(prodOptOut.allowed, true);
  assert.equal(prodOptOut.status, "unconfigured");

  // Development without credentials retains local dev pass-through
  const devMissing = await checkDistributedRateLimit({
    buckets: bucket,
    env: { NODE_ENV: "development" },
  });
  assert.equal(devMissing.allowed, true);
  assert.equal(devMissing.status, "unconfigured");

  // Partial credentials (URL without token, token without URL) or malformed URL MUST NOT pass
  // as configured and MUST fail closed (503) even if RATE_LIMIT_ALLOW_UNCONFIGURED=true
  assert.equal(
    resolveConfiguredDistributedStore({
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
    }).status,
    "malformed"
  );
  assert.equal(
    resolveConfiguredDistributedStore({
      UPSTASH_REDIS_REST_TOKEN: "token-only",
    }).status,
    "malformed"
  );
  assert.equal(
    resolveConfiguredDistributedStore({
      UPSTASH_REDIS_REST_URL: "ftp://invalid.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "token",
    }).status,
    "malformed"
  );

  const partialUrlOnly = await checkDistributedRateLimit({
    buckets: bucket,
    env: {
      NODE_ENV: "development",
      RATE_LIMIT_ALLOW_UNCONFIGURED: "true",
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
    },
  });
  assert.equal(partialUrlOnly.allowed, false);
  if (!partialUrlOnly.allowed) {
    assert.equal(partialUrlOnly.httpStatus, 503);
  }

  // Configured Redis failure MUST still fail closed (503) even when RATE_LIMIT_ALLOW_UNCONFIGURED=true
  const failingStore = createUpstashRedisRateLimitStore({
    restUrl: "http://127.0.0.1:1",
    restToken: "unused",
    fetchImpl: async () => new Response("Internal Error", { status: 500 }),
  });
  const configuredFailureWithOptOut = await checkDistributedRateLimit({
    store: failingStore,
    allowUnconfiguredInProduction: true,
    isProduction: true,
    buckets: bucket,
  });
  assert.equal(configuredFailureWithOptOut.allowed, false);
  if (!configuredFailureWithOptOut.allowed) {
    assert.equal(configuredFailureWithOptOut.status, "unavailable");
    assert.equal(configuredFailureWithOptOut.httpStatus, 503);
  }
});

test("M3 Redis Failure Paths: AbortController timeout, malformed JSON, Redis {error}, and invalid result shape all fail closed (503)", async () => {
  const bucket = [
    {
      config: RATE_LIMIT_POLICIES.paymentVerify.perIp,
      keySuffix: "client-failure-paths",
    },
  ];

  // 1. AbortController timeout against a slow local HTTP server
  const slowServer = await startMockUpstashServer({
    customHandler: (_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: [1, 60000] }));
        }
      }, 400);
    },
  });

  try {
    const timeoutStore = createUpstashRedisRateLimitStore({
      restUrl: slowServer.url,
      restToken: "test-upstash-token",
      timeoutMs: 50,
    });
    const timedOut = await checkDistributedRateLimit({
      store: timeoutStore,
      buckets: bucket,
    });
    assert.equal(timedOut.allowed, false);
    if (!timedOut.allowed) {
      assert.equal(timedOut.status, "unavailable");
      assert.equal(timedOut.httpStatus, 503);
    }
  } finally {
    await slowServer.close();
  }

  // 2. Malformed JSON response (HTTP 200 with invalid JSON)
  const badJsonStore = createUpstashRedisRateLimitStore({
    restUrl: "http://127.0.0.1:1",
    restToken: "unused",
    fetchImpl: async () => new Response("{not-json", { status: 200 }),
  });
  const badJsonRes = await checkDistributedRateLimit({
    store: badJsonStore,
    buckets: bucket,
  });
  assert.equal(badJsonRes.allowed, false);
  if (!badJsonRes.allowed) assert.equal(badJsonRes.httpStatus, 503);

  // 3. Redis `{ error: ... }` payload (HTTP 200 with error field)
  const redisErrStore = createUpstashRedisRateLimitStore({
    restUrl: "http://127.0.0.1:1",
    restToken: "unused",
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: "ERR script execution failed" }), {
        status: 200,
      }),
  });
  const redisErrRes = await checkDistributedRateLimit({
    store: redisErrStore,
    buckets: bucket,
  });
  assert.equal(redisErrRes.allowed, false);
  if (!redisErrRes.allowed) assert.equal(redisErrRes.httpStatus, 503);

  // 4. Invalid result-array shapes
  for (const invalidBody of [
    { result: "OK" },
    { result: [1] },
    { result: [0, 60000] },
    { result: ["NaN", 60000] },
  ]) {
    const badShapeStore = createUpstashRedisRateLimitStore({
      restUrl: "http://127.0.0.1:1",
      restToken: "unused",
      fetchImpl: async () =>
        new Response(JSON.stringify(invalidBody), { status: 200 }),
    });
    const res = await checkDistributedRateLimit({
      store: badShapeStore,
      buckets: bucket,
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) assert.equal(res.httpStatus, 503);
  }
});

test("M3 Client IP Identity: rejects spoofed headers, handles malformed x-vercel-forwarded-for with x-real-ip fallback, and gates Cloudflare header", () => {
  // Spoofed x-forwarded-for outside Vercel produces identical hashed fallback identity
  const spoof1 = extractTrustedClientIdentity(
    new Headers({ "x-forwarded-for": "1.2.3.4" }),
    { isVercel: false, trustCloudflare: false }
  );
  const spoof2 = extractTrustedClientIdentity(
    new Headers({ "x-forwarded-for": "5.6.7.8" }),
    { isVercel: false, trustCloudflare: false }
  );
  assert.equal(spoof1, spoof2);

  // Malformed x-vercel-forwarded-for falls back cleanly to valid x-real-ip on Vercel
  const fromRealIp = extractTrustedClientIdentity(
    new Headers({
      "x-vercel-forwarded-for": "invalid-ip!@#;drop",
      "x-real-ip": "198.51.100.42",
    }),
    { isVercel: true }
  );
  const directRealIp = extractTrustedClientIdentity(
    new Headers({ "x-real-ip": "198.51.100.42" }),
    { isVercel: true }
  );
  assert.equal(fromRealIp, directRealIp);
  assert.notEqual(fromRealIp, spoof1);
  assert.doesNotMatch(fromRealIp, /198\.51\.100\.42/);

  // Cloudflare header is ignored unless RATE_LIMIT_TRUST_CLOUDFLARE is explicitly enabled
  const cfUntrusted = extractTrustedClientIdentity(
    new Headers({ "cf-connecting-ip": "203.0.113.77" }),
    { isVercel: false, trustCloudflare: false }
  );
  assert.equal(cfUntrusted, spoof1);

  const cfTrustedA = extractTrustedClientIdentity(
    new Headers({ "cf-connecting-ip": "203.0.113.77" }),
    { isVercel: false, trustCloudflare: true }
  );
  const cfTrustedB = extractTrustedClientIdentity(
    new Headers({ "cf-connecting-ip": "203.0.113.88" }),
    { isVercel: false, trustCloudflare: true }
  );
  assert.notEqual(cfTrustedA, spoof1);
  assert.notEqual(cfTrustedA, cfTrustedB);
});

test("M3 Route-Level Integration: actual POST /api/payments/verify and GET /api/payments/[publicId]/status return HTTP 429 and 503 with Retry-After before DB/RPC", async () => {
  const { POST: verifyPost } = await import(
    "../src/app/api/payments/verify/route.ts"
  );
  const { GET: statusGet } = await import(
    "../src/app/api/payments/[publicId]/status/route.ts"
  );

  const savedEnv = {
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    APP_URL: process.env.APP_URL,
    RATE_LIMIT_ALLOW_UNCONFIGURED: process.env.RATE_LIMIT_ALLOW_UNCONFIGURED,
  };

  // 1. Route-level 503 when production has missing Upstash configuration
  try {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.RATE_LIMIT_ALLOW_UNCONFIGURED;
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "production";
    process.env.APP_URL = "https://tapyeti.example";

    const verifyReq503 = new NextRequest("https://tapyeti.example/api/payments/verify", {
      method: "POST",
      headers: {
        Origin: "https://tapyeti.example",
        "Content-Type": "application/json",
        "x-vercel-forwarded-for": "198.51.100.90",
      },
      body: JSON.stringify({
        publicId: "inv_00000000000000000000000000000000",
        txHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
      }),
    });
    const verifyRes503 = await verifyPost(verifyReq503);
    assert.equal(verifyRes503.status, 503);
    assert.ok(Number(verifyRes503.headers.get("Retry-After")) >= 1);

    const statusReq503 = new NextRequest(
      "https://tapyeti.example/api/payments/inv_00000000000000000000000000000000/status",
      {
        method: "GET",
        headers: { "x-vercel-forwarded-for": "198.51.100.90" },
      }
    );
    const statusRes503 = await statusGet(statusReq503, {
      params: Promise.resolve({ publicId: "inv_00000000000000000000000000000000" }),
    });
    assert.equal(statusRes503.status, 503);
    assert.ok(Number(statusRes503.headers.get("Retry-After")) >= 1);

    // 2. Route-level 429 with Retry-After when distributed Redis counter exceeds limit
    const overLimitServer = await startMockUpstashServer({
      customHandler: (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Always return count=999 > all configured maxRequests
        res.end(JSON.stringify({ result: [999, 42000] }));
      },
    });
    try {
      process.env.UPSTASH_REDIS_REST_URL = overLimitServer.url;
      process.env.UPSTASH_REDIS_REST_TOKEN = "test-upstash-token";

      const verifyReq429 = new NextRequest("https://tapyeti.example/api/payments/verify", {
        method: "POST",
        headers: {
          Origin: "https://tapyeti.example",
          "Content-Type": "application/json",
          "x-vercel-forwarded-for": "198.51.100.91",
        },
        body: JSON.stringify({
          publicId: "inv_00000000000000000000000000000000",
          txHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
        }),
      });
      const verifyRes429 = await verifyPost(verifyReq429);
      assert.equal(verifyRes429.status, 429);
      assert.equal(verifyRes429.headers.get("Retry-After"), "42");
      assert.equal(verifyRes429.headers.get("X-RateLimit-Remaining"), "0");

      const statusReq429 = new NextRequest(
        "https://tapyeti.example/api/payments/inv_00000000000000000000000000000000/status",
        {
          method: "GET",
          headers: { "x-vercel-forwarded-for": "198.51.100.91" },
        }
      );
      const statusRes429 = await statusGet(statusReq429, {
        params: Promise.resolve({ publicId: "inv_00000000000000000000000000000000" }),
      });
      assert.equal(statusRes429.status, 429);
      assert.equal(statusRes429.headers.get("Retry-After"), "42");
      assert.equal(statusRes429.headers.get("X-RateLimit-Remaining"), "0");
    } finally {
      await overLimitServer.close();
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("M2 + P2 Security Headers: executes nextConfig.headers(), preserves report-only CSP & QR/Supabase compatibility, and never leaks CELO_RPC_URL", async () => {
  const savedCeloRpc = process.env.CELO_RPC_URL;
  process.env.CELO_RPC_URL = "https://secret-tenant-xyz.rpc.example.com/v2/api-key-999";

  try {
    const prodHeaders = buildSecurityHeaders({
      isProduction: true,
      supabaseUrl: "https://exampleprojectref1234.supabase.co",
    });
    const byKey = new Map(prodHeaders.map((h) => [h.key, h.value]));

    assert.equal(byKey.get("X-Content-Type-Options"), "nosniff");
    assert.equal(byKey.get("X-Frame-Options"), "DENY");
    assert.equal(byKey.get("Referrer-Policy"), "strict-origin-when-cross-origin");
    assert.ok(byKey.get("Permissions-Policy")?.includes("camera=()"));
    assert.equal(
      byKey.get("Strict-Transport-Security"),
      "max-age=31536000; includeSubDomains"
    );

    // Strictly report-only — never enforcing CSP
    assert.equal(byKey.has("Content-Security-Policy"), false);
    const csp = byKey.get("Content-Security-Policy-Report-Only") ?? "";
    assert.ok(csp.includes("img-src 'self' data: blob:"));
    assert.ok(csp.includes("script-src 'self' 'unsafe-inline'"));
    assert.ok(csp.includes("https://exampleprojectref1234.supabase.co"));
    assert.ok(csp.includes("wss://exampleprojectref1234.supabase.co"));
    assert.ok(csp.includes("https://forno.celo.org"));
    assert.ok(csp.includes("https://celo-rpc.publicnode.com"));
    assert.ok(csp.includes("https://relay.altana.network"));
    assert.ok(csp.includes("frame-ancestors 'none'"));

    // M2: Server-only CELO_RPC_URL hostname MUST NOT appear in browser CSP
    assert.doesNotMatch(csp, /secret-tenant-xyz\.rpc\.example\.com/);
    assert.doesNotMatch(csp, /api-key-999/);

    // Dev build omits HSTS
    const devHeaders = buildSecurityHeaders({ isProduction: false, supabaseUrl: null });
    assert.equal(
      devHeaders.some((h) => h.key === "Strict-Transport-Security"),
      false
    );
    const fallbackCsp = buildReportOnlyCsp({ supabaseUrl: null });
    assert.ok(fallbackCsp.includes("https://*.supabase.co"));

    // M3: Directly execute the actual nextConfig.headers() function
    assert.equal(typeof nextConfig.headers, "function");
    const configuredRules = await nextConfig.headers();
    assert.ok(Array.isArray(configuredRules) && configuredRules.length >= 1);
    const rootRule = configuredRules.find((r) => r.source === "/:path*");
    assert.ok(rootRule, "nextConfig.headers() must configure a /:path* rule");
    const ruleMap = new Map(rootRule.headers.map((h) => [h.key, h.value]));
    assert.equal(ruleMap.get("X-Content-Type-Options"), "nosniff");
    assert.equal(ruleMap.get("X-Frame-Options"), "DENY");
    assert.equal(ruleMap.has("Content-Security-Policy"), false);
    const runtimeCsp = ruleMap.get("Content-Security-Policy-Report-Only") ?? "";
    assert.doesNotMatch(runtimeCsp, /secret-tenant-xyz\.rpc\.example\.com/);
  } finally {
    if (savedCeloRpc === undefined) delete process.env.CELO_RPC_URL;
    else process.env.CELO_RPC_URL = savedCeloRpc;
  }
});

test("M1 + P3 Wallet RPC Fallback & Live Chain Verification: enforces priority, fails over across HTTP/malformed-JSON errors, rejects wrong-chain 0x1 smart-wallet signatures, and preserves EOA verification", async () => {
  assert.deepEqual(resolveCeloRpcUrls("https://custom.celo.rpc.example/"), [
    "https://custom.celo.rpc.example",
    CELO_DEFAULT_PRIMARY_RPC_URL,
    CELO_DEFAULT_SECONDARY_RPC_URL,
  ]);
  assert.deepEqual(resolveCeloRpcUrls(undefined), [
    CELO_DEFAULT_PRIMARY_RPC_URL,
    CELO_DEFAULT_SECONDARY_RPC_URL,
  ]);

  const testAccount = privateKeyToAccount(
    "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  );
  const otherAccount = privateKeyToAccount(
    "0xfedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
  );
  const challengeMsg = "TapYeti Merchant Wallet Verification\nChain ID: 42220\nNonce: test123";
  const validEoaSig = await testAccount.signMessage({ message: challengeMsg });

  const abiTrue =
    "0x0000000000000000000000000000000000000000000000000000000000000001";
  const abiFalse =
    "0x0000000000000000000000000000000000000000000000000000000000000000";
  const smartWalletAddress = getAddress("0x7777777777777777777777777777777777777777");
  const dummySmartSig = "0x1234567890abcdef";

  const failing500 = await startMockJsonRpcServer((_payload, res) => {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Upstream RPC unavailable");
  });
  const failing503 = await startMockJsonRpcServer((_payload, res) => {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("Secondary RPC unavailable");
  });
  const malformedJsonRpc = await startMockJsonRpcServer((_payload, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{not-valid-json");
  });
  const malformedChainIdRpc = await startMockJsonRpcServer((payload, res) => {
    const id = payload?.id ?? 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0xzzzz_not_hex" }));
  });
  // Wrong-chain (Ethereum Mainnet 0x1) RPC that WOULD return abiTrue on eth_call
  const wrongChainRpc = await startMockJsonRpcServer((payload, res) => {
    const id = payload?.id ?? 1;
    if (payload?.method === "eth_chainId") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: abiTrue }));
  });
  const healthyCeloRpc = await startMockJsonRpcServer((payload, res) => {
    const id = payload?.id ?? 1;
    if (payload?.method === "eth_chainId") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0xa4ec" })); // 42220
      return;
    }
    if (payload?.method === "eth_call") {
      const callObj = payload.params?.[0] ?? {};
      const dataHex = String(callObj.data ?? "").toLowerCase();
      const targetAddr = String(callObj.to ?? "").toLowerCase();
      const isSmartWallet =
        targetAddr === smartWalletAddress.toLowerCase() ||
        dataHex.includes(smartWalletAddress.slice(2).toLowerCase());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: isSmartWallet ? abiTrue : abiFalse,
        })
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0xa4ec" }));
  });

  try {
    // 1. Valid EOA signature succeeds cryptographically even if RPCs are down
    const allDownClient = createCeloPublicClient({
      rpcUrls: [failing500.url, failing503.url],
      timeoutMs: 2_000,
    });
    const eoaOk = await verifyCeloWalletSignature({
      address: testAccount.address,
      message: challengeMsg,
      signature: validEoaSig,
      client: allDownClient,
    });
    assert.deepEqual(eoaOk, { ok: true, valid: true });

    // 2. Invalid EOA signature (wrong signer) on healthy Celo RPC (0xa4ec) returns { ok: true, valid: false }
    const healthyClient = createCeloPublicClient({
      rpcUrls: [healthyCeloRpc.url],
      timeoutMs: 2_000,
    });
    const eoaWrongSigner = await verifyCeloWalletSignature({
      address: otherAccount.address,
      message: challengeMsg,
      signature: validEoaSig,
      client: healthyClient,
    });
    assert.deepEqual(eoaWrongSigner, { ok: true, valid: false });

    // 3. M1 CRITICAL: Wrong-chain RPC (0x1) MUST reject smart-wallet signature with chain_mismatch
    //    even though its eth_call would return abiTrue!
    const wrongChainClient = createCeloPublicClient({
      rpcUrls: [wrongChainRpc.url],
      timeoutMs: 2_000,
    });
    const wrongChainRes = await verifyCeloWalletSignature({
      address: smartWalletAddress,
      message: challengeMsg,
      signature: dummySmartSig,
      client: wrongChainClient,
    });
    assert.deepEqual(wrongChainRes, { ok: false, reason: "chain_mismatch" });

    // 4. Malformed eth_chainId hex response MUST fail safely as rpc_error (never valid: true)
    const badChainHexClient = createCeloPublicClient({
      rpcUrls: [malformedChainIdRpc.url],
      timeoutMs: 2_000,
    });
    const badChainHexRes = await verifyCeloWalletSignature({
      address: smartWalletAddress,
      message: challengeMsg,
      signature: dummySmartSig,
      client: badChainHexClient,
    });
    assert.deepEqual(badChainHexRes, { ok: false, reason: "rpc_error" });

    // 5. Primary fails with malformed JSON -> Fallback #1 (healthy 0xa4ec) succeeds
    const malformedFallbackClient = createCeloPublicClient({
      rpcUrls: [malformedJsonRpc.url, healthyCeloRpc.url],
      timeoutMs: 2_000,
    });
    const malformedFbRes = await verifyCeloWalletSignature({
      address: smartWalletAddress,
      message: challengeMsg,
      signature: dummySmartSig,
      client: malformedFallbackClient,
    });
    assert.deepEqual(malformedFbRes, { ok: true, valid: true });
    assert.ok(malformedJsonRpc.getHits() >= 1);

    // 6. Primary (500) + Fallback #1 (503) fail -> Fallback #2 (healthy 0xa4ec) succeeds
    const fallback2Client = createCeloPublicClient({
      rpcUrls: [failing500.url, failing503.url, healthyCeloRpc.url],
      timeoutMs: 2_000,
    });
    const fb2Res = await verifyCeloWalletSignature({
      address: smartWalletAddress,
      message: challengeMsg,
      signature: dummySmartSig,
      client: fallback2Client,
    });
    assert.deepEqual(fb2Res, { ok: true, valid: true });
    assert.ok(failing500.getHits() >= 1);
    assert.ok(failing503.getHits() >= 1);

    // 7. All RPC endpoints failing for smart-wallet signature -> { ok: false, reason: "rpc_error" }
    const allDownSmartRes = await verifyCeloWalletSignature({
      address: smartWalletAddress,
      message: challengeMsg,
      signature: dummySmartSig,
      client: allDownClient,
    });
    assert.deepEqual(allDownSmartRes, { ok: false, reason: "rpc_error" });
  } finally {
    await Promise.all([
      failing500.close(),
      failing503.close(),
      malformedJsonRpc.close(),
      malformedChainIdRpc.close(),
      wrongChainRpc.close(),
      healthyCeloRpc.close(),
    ]);
  }

  // Verify wallet/verify route preserves atomic single-use challenge consumption & uses shared verifier
  const walletVerifyRoute = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/wallet/verify/route.ts"),
    "utf8"
  );
  assert.match(walletVerifyRoute, /verifyCeloWalletSignature\(/);
  assert.match(walletVerifyRoute, /\.is\("consumed_at",\s*null\)/);
  assert.match(walletVerifyRoute, /\.gt\("expires_at",\s*verifiedAt\)/);
  assert.doesNotMatch(walletVerifyRoute, /transport:\s*http\(\)/);
});

test("Supabase Env Sanitization: strips leading UTF-8 BOM (U+FEFF) and whitespace across public and admin clients", async () => {
  assert.equal(sanitizeEnvValue(undefined), "");
  assert.equal(sanitizeEnvValue("\uFEFF  \r\n "), "");
  assert.equal(
    sanitizeEnvValue("\uFEFFhttps://example.supabase.co\r\n"),
    "https://example.supabase.co"
  );
  assert.equal(
    sanitizeEnvValue("\uFEFF\uFEFFsb_publishable_clean_key "),
    "sb_publishable_clean_key"
  );

  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevPub = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const prevSecret = process.env.SUPABASE_SECRET_KEY;

  // Spin up a local HTTP server to prove BOM-prefixed env vars never throw ByteString header errors
  let observedApikey = null;
  const mockSupabase = http.createServer((req, res) => {
    observedApikey = req.headers.apikey ?? null;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([]));
  });
  await new Promise((resolve) => mockSupabase.listen(0, "127.0.0.1", resolve));
  const { port } = mockSupabase.address();

  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = `\uFEFFhttp://127.0.0.1:${port} `;
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "\uFEFFsb_publishable_test_key\n";
    process.env.SUPABASE_SECRET_KEY = "\uFEFFsb_secret_test_key\r\n";

    const pub = getSupabasePublicConfig();
    assert.equal(pub.url, `http://127.0.0.1:${port}`);
    assert.equal(pub.publishableKey, "sb_publishable_test_key");

    const { createAdminClient } = await import("../src/lib/supabase/admin.ts");
    const admin = createAdminClient();
    const { error } = await admin.from("payment_requests").select("id").limit(1);
    assert.equal(error, null);
    assert.equal(observedApikey, "sb_secret_test_key");

    // BOM/whitespace-only values must still fail closed
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "\uFEFF   ";
    assert.throws(
      () => getSupabasePublicConfig(),
      /Supabase public environment variables are missing/
    );

    process.env.SUPABASE_SECRET_KEY = "\uFEFF\n";
    assert.throws(
      () => createAdminClient(),
      /Supabase server environment variables are missing/
    );
  } finally {
    await new Promise((resolve) => mockSupabase.close(resolve));
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevPub === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = prevPub;
    if (prevSecret === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = prevSecret;
  }

  for (const relPath of [
    "src/lib/supabase/client.ts",
    "src/lib/supabase/server.ts",
    "src/lib/supabase/proxy.ts",
    "src/lib/supabase/admin.ts",
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.match(src, /@\/lib\/supabase\/env/);
  }
});
