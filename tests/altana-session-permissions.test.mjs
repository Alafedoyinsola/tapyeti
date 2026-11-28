import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  NATIVE_TOKEN,
  createPrivateKeySigner,
  keyHashForSessionOrKey,
  keyIdForSessionOrKey,
  registrationValueFor,
} from "@altananetwork/sdk";
import { laneForKeyHash as sdkLaneForKeyHash } from "../node_modules/@altananetwork/sdk/dist/internal/appNonceLane.js";
import { decodeFunctionData, encodeEventTopics, encodeAbiParameters, getAddress, parseUnits } from "viem";
import {
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_USDT_ADDRESS,
} from "../src/lib/celo/tokens.ts";
import {
  ERC20_PAYMENT_ABI,
  ZERO_ADDRESS,
  buildCheckoutPaymentPayload,
  verifyOnchainPaymentEvidence,
} from "../src/lib/celo/verify-payment.ts";
import {
  ALTANA_FEE_QUOTE_MAX_AGE_SEC,
  ALTANA_MAX_CELO_FEE_LIMIT,
  ALTANA_MAX_GRANT_CELO_FEE_LIMIT,
  ALTANA_MAX_USDT_FEE_LIMIT,
  ALTANA_SESSION_DEFAULT_TTL_SEC,
  ALTANA_SESSION_MAX_TTL_SEC,
  TAPYETI_ALTANA_SESSION_STORAGE_KEY,
  TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
  buildSafeSessionExport,
  checkPaymentStorageIntegrity,
  classifyBackendVerifyResponse,
  computeAltanaAppNonceLane,
  computeUtcSpendPeriodBoundaryCapSec,
  createTapYetiAltanaClient,
  executeBrowserWalletPayment,
  executeTapYetiSessionPayment,
  fetchBackendInvoiceStatus,
  finalizeBrowserWalletAfterBackendVerification,
  finalizeSessionAfterBackendVerification,
  findAnyUnresolvedBrowserWalletPayments,
  findAnyUnresolvedPendingInvoiceSessions,
  findUnresolvedPendingInvoiceSessions,
  formatAltanaUiError,
  formatMaxFeeCeilingDisplay,
  getEffectiveSessionFeeAllowance,
  getEffectiveTapYetiSessionStatus,
  getSafeSharedSessionStorage,
  getSessionExecutionGuardState,
  grantTapYetiPaymentSession,
  hasAnyUnresolvedInvoiceExecution,
  hasModulePendingInvoiceLock,
  inspectCeloFirstActionRegistration,
  isAssetSupportedForAltanaSession,
  loadSecretFreeSessionMetadata,
  prepareTapYetiSessionGrant,
  quoteTapYetiSessionFees,
  readAllValidatedBrowserWalletPending,
  readAllValidatedStoredSessions,
  readOnchainSessionExecutionEvidence,
  reconcileActiveOnchainSessions,
  reconcilePendingBrowserWalletPayment,
  reconcilePendingSessionExecution,
  reconcileRecoveredPendingMetadata,
  resetSessionExecutionGuardsForTests,
  revokeRecoveredOnchainSession,
  revokeTapYetiPaymentSession,
  saveBrowserWalletPendingPayment,
  saveSecretFreeSessionMetadata,
  validateAndBuildSessionPaymentExecution,
  validateRelayFeeQuote,
  validateTapYetiSessionPermissions,
  withCrossTabInvoiceLock,
} from "../src/lib/altana/session-guard.ts";

const REPO_ROOT = process.cwd();
const MERCHANT = getAddress("0x1111111111111111111111111111111111111111");
const ATTACKER = getAddress("0x9999999999999999999999999999999999999999");
const CUSTOMER_WALLET = getAddress("0x2222222222222222222222222222222222222222");
const SECOND_WALLET = getAddress("0x3333333333333333333333333333333333333333");
const ORCHESTRATOR = getAddress("0x4444444444444444444444444444444444444444");
const SPOOF_TOKEN = getAddress("0x5555555555555555555555555555555555555555");
const GRANT_TX_HASH =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const EXEC_TX_HASH =
  "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const REVERT_TX_HASH =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REVOKE_TX_HASH =
  "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const PENDING_CALLS_ID =
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

const NOW_MS = Date.parse("2026-11-28T12:00:00.000Z");
const NOW_SEC = Math.floor(NOW_MS / 1000);
const INVOICE_CREATED_ISO = "2026-11-28T11:55:00.000Z";
const INVOICE_EXPIRES_ISO = "2026-11-28T12:15:00.000Z";

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function makeInMemoryWebLocks() {
  const held = new Set();
  return {
    held,
    async request(name, options, callback) {
      if (held.has(name)) {
        if (options?.ifAvailable) {
          return await callback(null);
        }
        throw new Error(`Lock ${name} already held`);
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

function makePublicUsdtInvoice(overrides = {}) {
  return {
    public_id: "inv_1234567890abcdef1234567890abcdef",
    merchant_name: "Northstar Coffee",
    recipient_wallet_address: MERCHANT,
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "USDT",
    token_address: CELO_MAINNET_USDT_ADDRESS,
    token_decimals: 6,
    amount_display: "12.5",
    amount_atomic: "12500000",
    memo: "Oat flat white",
    status: "pending",
    expires_at: INVOICE_EXPIRES_ISO,
    paid_at: null,
    tx_hash: null,
    ...overrides,
  };
}

function makePublicCeloInvoice(overrides = {}) {
  return {
    public_id: "inv_abcdef1234567890abcdef1234567890",
    merchant_name: "Northstar Coffee",
    recipient_wallet_address: MERCHANT,
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "CELO",
    token_address: null,
    token_decimals: 18,
    amount_display: "2.500000000000000001",
    amount_atomic: "2500000000000000001",
    memo: "Counter order",
    status: "pending",
    expires_at: INVOICE_EXPIRES_ISO,
    paid_at: null,
    tx_hash: null,
    ...overrides,
  };
}

function makeValidCeloFeeQuote(assetSymbol = "USDT", nowMs = NOW_MS) {
  const res = validateRelayFeeQuote({
    quote: {
      fee: parseUnits("0.002", 18), // 0.002 CELO -> +20% = 0.0024 CELO
      feeToken: NATIVE_TOKEN,
    },
    assetSymbol,
    expectedFeeToken: NATIVE_TOKEN,
    quotedAtMs: nowMs,
    nowMs,
  });
  assert.equal(res.ok, true);
  return res.value;
}

function makeValidUsdtFeeQuote(nowMs = NOW_MS) {
  const res = validateRelayFeeQuote({
    quote: {
      fee: parseUnits("0.01", 6), // 0.01 USD₮ -> +20% = 0.012 USD₮
      feeToken: CELO_MAINNET_USDT_ADDRESS,
    },
    assetSymbol: "USDT",
    expectedFeeToken: CELO_MAINNET_USDT_ADDRESS,
    quotedAtMs: nowMs,
    nowMs,
  });
  assert.equal(res.ok, true);
  return res.value;
}

function makeFakeAltanaClient(overrides = {}) {
  const calls = {
    quoteGrantSession: [],
    quoteExecute: [],
    grantSession: [],
    execute: [],
    revokeSession: [],
  };

  const client = {
    async quoteGrantSession(opts) {
      calls.quoteGrantSession.push(opts);
      const feeToken = opts.feeToken ?? NATIVE_TOKEN;
      const fee =
        feeToken === CELO_MAINNET_USDT_ADDRESS
          ? parseUnits("0.005", 6)
          : parseUnits("0.0015", 18);
      return {
        lines: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            kind: "account",
            payer: opts.wallet.address,
            fee,
            feeToken,
            value: BigInt(0),
            needed: feeToken === NATIVE_TOKEN ? fee : BigInt(0),
            neededFromRelay: false,
          },
        ],
        balances: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            address: opts.wallet.address,
            token: feeToken,
            symbol: feeToken === CELO_MAINNET_USDT_ADDRESS ? "USD₮" : "CELO",
            decimals: feeToken === CELO_MAINNET_USDT_ADDRESS ? 6 : 18,
            balance: parseUnits(
              "10",
              feeToken === CELO_MAINNET_USDT_ADDRESS ? 6 : 18
            ),
            needed: fee,
            sufficient: true,
          },
        ],
        complete: true,
      };
    },
    async quoteExecute(opts) {
      calls.quoteExecute.push(opts);
      const feeToken = opts.feeToken ?? NATIVE_TOKEN;
      return {
        fee:
          feeToken === CELO_MAINNET_USDT_ADDRESS
            ? parseUnits("0.01", 6)
            : parseUnits("0.002", 18),
        feeToken,
        value: opts.calls[0]?.value ?? BigInt(0),
        nativeNeeded: BigInt(0),
        nativeNeededFromRelay: false,
        needs: [],
        charges: [],
        legs: [],
      };
    },
    async grantSession(opts) {
      calls.grantSession.push(opts);
      const sessionSigner = opts.sessionSigner ?? createPrivateKeySigner();
      const baseSession = {
        walletAddress: opts.wallet.address,
        signer: sessionSigner,
        publicKey: sessionSigner.publicKey,
        permissions: opts.permissions,
        expiry: opts.expiry,
      };
      return {
        ...baseSession,
        keyId: keyIdForSessionOrKey(baseSession),
        keyHash: keyHashForSessionOrKey(baseSession),
        status: "granted",
        legs: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            kind: "account",
            status: "CONFIRMED",
            transactionHash: GRANT_TX_HASH,
          },
        ],
        transactionHash: GRANT_TX_HASH,
        cacheSync: Promise.resolve([]),
        registration: Promise.resolve([]),
      };
    },
    async execute(opts) {
      calls.execute.push(opts);
      return {
        callsId: PENDING_CALLS_ID,
        transactionHash: EXEC_TX_HASH,
        status: "CONFIRMED",
      };
    },
    async revokeSession(opts) {
      calls.revokeSession.push(opts);
      return {
        keyId: keyIdForSessionOrKey(opts.session),
        status: "revoked",
        legs: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            kind: "account",
            status: "CONFIRMED",
            transactionHash: REVOKE_TX_HASH,
          },
        ],
        transactionHash: REVOKE_TX_HASH,
        cacheSync: Promise.resolve([]),
      };
    },
    ...overrides,
  };

  return { client, calls };
}

test("createTapYetiAltanaClient binds strictly to Celo Mainnet (42220) with ERC-8004 disabled and lane hash matches SDK", () => {
  const client = createTapYetiAltanaClient();
  assert.equal(client.defaultChainId, CELO_MAINNET_CHAIN_ID);
  assert.equal(client.chains.length, 1);
  assert.equal(client.chains[0].chainId, 42220);

  const signer = createPrivateKeySigner();
  const keyHash = keyHashForSessionOrKey(signer.publicKey);
  assert.equal(computeAltanaAppNonceLane(keyHash), sdkLaneForKeyHash(keyHash));

  const guardSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/lib/altana/session-guard.ts"),
    "utf8"
  );
  assert.match(guardSrc, /agentIdentity:\s*false/);
});

test("Batch 4I #1 (CRITICAL): Native CELO invoices are restricted from Altana Passkey Session while Browser Wallet native CELO checkout remains fully supported", async () => {
  resetSessionExecutionGuardsForTests();
  const adminSigner = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const celoInvoice = makePublicCeloInvoice();
  const celoFeeQuote = makeValidCeloFeeQuote("CELO", NOW_MS);
  const { client, calls } = makeFakeAltanaClient();

  assert.equal(isAssetSupportedForAltanaSession("USDT"), true);
  assert.equal(isAssetSupportedForAltanaSession("CELO"), false);

  // 1. quoteTapYetiSessionFees rejects native CELO fail-closed before calling SDK
  const qCelo = await quoteTapYetiSessionFees({
    client,
    wallet,
    signer: adminSigner,
    invoice: celoInvoice,
    preferredFeeToken: NATIVE_TOKEN,
    nowMs: NOW_MS,
  });
  assert.equal(qCelo.ok, false);
  if (!qCelo.ok) {
    assert.equal(qCelo.code, "ASSET_NOT_SUPPORTED");
    assert.match(qCelo.error, /Browser Wallet/i);
  }
  assert.equal(calls.quoteGrantSession.length, 0);
  assert.equal(calls.quoteExecute.length, 0);

  // 2. prepareTapYetiSessionGrant & grantTapYetiPaymentSession reject native CELO
  const pCelo = prepareTapYetiSessionGrant({
    invoice: celoInvoice,
    feeQuote: celoFeeQuote,
    nowMs: NOW_MS,
  });
  assert.equal(pCelo.ok, false);
  if (!pCelo.ok) assert.equal(pCelo.code, "ASSET_NOT_SUPPORTED");

  const gCelo = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: adminSigner,
    invoice: celoInvoice,
    feeQuote: celoFeeQuote,
    nowMs: NOW_MS,
  });
  assert.equal(gCelo.ok, false);
  if (!gCelo.ok) assert.equal(gCelo.code, "ASSET_NOT_SUPPORTED");
  assert.equal(calls.grantSession.length, 0);

  // 3. validateAndBuildSessionPaymentExecution rejects forged native CELO session record
  const sessionSigner = createPrivateKeySigner();
  const forgedCeloRecord = {
    session: {
      walletAddress: CUSTOMER_WALLET,
      signer: sessionSigner,
      publicKey: sessionSigner.publicKey,
      permissions: {
        calls: [{ to: MERCHANT }],
        spend: [
          {
            token: NATIVE_TOKEN,
            limit: BigInt(celoInvoice.amount_atomic) + celoFeeQuote.maxFeeAllowanceAtomic,
            period: "day",
          },
        ],
      },
      expiry: NOW_SEC + 300,
    },
    walletAddress: CUSTOMER_WALLET,
    keyHash: keyHashForSessionOrKey(sessionSigner.publicKey),
    keyId: keyIdForSessionOrKey(sessionSigner.publicKey),
    chainId: CELO_MAINNET_CHAIN_ID,
    invoicePublicId: celoInvoice.public_id,
    merchantName: celoInvoice.merchant_name,
    recipientAddress: MERCHANT,
    assetSymbol: "CELO",
    tokenAddress: null,
    amountAtomic: BigInt(celoInvoice.amount_atomic),
    amountDisplay: celoInvoice.amount_display,
    feeToken: NATIVE_TOKEN,
    feeTokenSymbol: "CELO",
    feeTokenDecimals: 18,
    maxFeeAllowanceAtomic: celoFeeQuote.maxFeeAllowanceAtomic,
    maxFeeAllowanceDisplay: celoFeeQuote.maxFeeAllowanceDisplay,
    separateFeeToken: false,
    grantedAtSec: NOW_SEC,
    expiresAtSec: NOW_SEC + 300,
    status: "active",
  };
  const vCelo = validateAndBuildSessionPaymentExecution({
    sessionRecord: forgedCeloRecord,
    invoice: celoInvoice,
    nowMs: NOW_MS + 1_000,
  });
  assert.equal(vCelo.ok, false);
  if (!vCelo.ok) assert.equal(vCelo.code, "ASSET_NOT_SUPPORTED");

  // 4. Direct Browser Wallet checkout payload for native CELO STILL works with exact 18-decimal wei!
  const browserPayload = buildCheckoutPaymentPayload(celoInvoice);
  assert.equal(browserPayload.ok, true);
  if (browserPayload.ok) {
    assert.equal(browserPayload.payload.kind, "native");
    assert.equal(browserPayload.payload.recipient, MERCHANT);
    assert.equal(browserPayload.payload.amountAtomic, BigInt("2500000000000000001"));
  }

  // 5. Direct EOA native CELO payment still settles via backend verifyOnchainPaymentEvidence
  const directCeloVerified = verifyOnchainPaymentEvidence({
    invoice: {
      public_id: celoInvoice.public_id,
      chain_id: CELO_MAINNET_CHAIN_ID,
      asset_symbol: "CELO",
      token_address: null,
      recipient_wallet_address: MERCHANT,
      amount_atomic_text: celoInvoice.amount_atomic,
      status: "pending",
      created_at: INVOICE_CREATED_ISO,
      expires_at: INVOICE_EXPIRES_ISO,
    },
    expectedTxHash: EXEC_TX_HASH,
    tx: {
      hash: EXEC_TX_HASH,
      from: CUSTOMER_WALLET,
      to: MERCHANT,
      value: BigInt("2500000000000000001"),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: { status: "success", blockNumber: BigInt(30_000_000), logs: [] },
    blockTimestampMs: NOW_MS + 10_000,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(directCeloVerified.ok, true);
});

test("Batch 4I #2 (HIGH): classifyBackendVerifyResponse matches actual /api/payments/verify HTTP codes, distinguishes USD₮ revert vs CELO mismatch, and keeps generic 400/409/503 ambiguous", () => {
  const usdtInvoiceForVerify = {
    public_id: "inv_1234567890abcdef1234567890abcdef",
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "USDT",
    token_address: CELO_MAINNET_USDT_ADDRESS,
    recipient_wallet_address: MERCHANT,
    amount_atomic_text: "12500000",
    status: "pending",
    created_at: INVOICE_CREATED_ISO,
    expires_at: INVOICE_EXPIRES_ISO,
  };
  const celoInvoiceForVerify = {
    public_id: "inv_abcdef1234567890abcdef1234567890",
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "CELO",
    token_address: null,
    recipient_wallet_address: MERCHANT,
    amount_atomic_text: "2500000000000000001",
    status: "pending",
    created_at: INVOICE_CREATED_ISO,
    expires_at: INVOICE_EXPIRES_ISO,
  };

  // 1. Settled (200 verified: true) & Pending (202 pending: true)
  assert.equal(
    classifyBackendVerifyResponse({
      httpStatus: 200,
      body: { verified: true, invoice: makePublicUsdtInvoice({ status: "paid" }) },
      assetSymbol: "USDT",
    }),
    "settled"
  );
  assert.equal(
    classifyBackendVerifyResponse({
      httpStatus: 202,
      body: { verified: false, pending: true },
      assetSymbol: "USDT",
    }),
    "pending"
  );

  // 2. Actual verifyOnchainPaymentEvidence on USD₮ outer 0x1 Orchestrator tx with NO merchant Transfer log
  //    (inner transfer reverted!) -> HTTP 400 { code: "RECIPIENT_MISMATCH" } -> reverted_no_transfer
  const usdtInnerRevert = verifyOnchainPaymentEvidence({
    invoice: usdtInvoiceForVerify,
    expectedTxHash: REVERT_TX_HASH,
    tx: {
      hash: REVERT_TX_HASH,
      from: ORCHESTRATOR,
      to: ORCHESTRATOR,
      value: BigInt(0),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: { status: "success", blockNumber: BigInt(30_000_000), logs: [] },
    blockTimestampMs: NOW_MS + 10_000,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(usdtInnerRevert.ok, false);
  if (!usdtInnerRevert.ok) {
    assert.equal(usdtInnerRevert.httpStatus, 400);
    assert.equal(usdtInnerRevert.code, "RECIPIENT_MISMATCH");
    // Only authoritative verified Altana bundle tx classifies USD₮ RECIPIENT_MISMATCH as reverted_no_transfer
    assert.equal(
      classifyBackendVerifyResponse({
        httpStatus: usdtInnerRevert.httpStatus,
        body: { error: usdtInnerRevert.error, code: usdtInnerRevert.code },
        assetSymbol: "USDT",
        verifiedAltanaBundleTx: true,
      }),
      "reverted_no_transfer"
    );
    // Without verifiedAltanaBundleTx (default / Browser Wallet / manual), USD₮ RECIPIENT_MISMATCH stays ambiguous!
    assert.equal(
      classifyBackendVerifyResponse({
        httpStatus: usdtInnerRevert.httpStatus,
        body: { error: usdtInnerRevert.error, code: usdtInnerRevert.code },
        assetSymbol: "USDT",
      }),
      "ambiguous"
    );
  }

  // 3. Actual verifyOnchainPaymentEvidence on outer 0x0 revert -> HTTP 400 { code: "TX_REVERTED" } -> reverted_no_transfer
  const outerRevert = verifyOnchainPaymentEvidence({
    invoice: usdtInvoiceForVerify,
    expectedTxHash: REVERT_TX_HASH,
    tx: {
      hash: REVERT_TX_HASH,
      from: ORCHESTRATOR,
      to: ORCHESTRATOR,
      value: BigInt(0),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: { status: "reverted", blockNumber: BigInt(30_000_000), logs: [] },
    blockTimestampMs: NOW_MS + 10_000,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(outerRevert.ok, false);
  if (!outerRevert.ok) {
    assert.equal(outerRevert.httpStatus, 400);
    assert.equal(outerRevert.code, "TX_REVERTED");
    assert.equal(
      classifyBackendVerifyResponse({
        httpStatus: outerRevert.httpStatus,
        body: { error: outerRevert.error, code: outerRevert.code },
        assetSymbol: "USDT",
      }),
      "reverted_no_transfer"
    );
  }

  // 4. Actual verifyOnchainPaymentEvidence on USD₮ with valid Transfer event -> settles!
  const transferTopics = encodeEventTopics({
    abi: ERC20_PAYMENT_ABI,
    eventName: "Transfer",
    args: { from: CUSTOMER_WALLET, to: MERCHANT },
  });
  const transferData = encodeAbiParameters(
    [{ type: "uint256" }],
    [BigInt("12500000")]
  );
  const usdtSettled = verifyOnchainPaymentEvidence({
    invoice: usdtInvoiceForVerify,
    expectedTxHash: EXEC_TX_HASH,
    tx: {
      hash: EXEC_TX_HASH,
      from: ORCHESTRATOR,
      to: ORCHESTRATOR,
      value: BigInt(0),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: {
      status: "success",
      blockNumber: BigInt(30_000_000),
      logs: [
        {
          address: CELO_MAINNET_USDT_ADDRESS,
          topics: transferTopics,
          data: transferData,
        },
      ],
    },
    blockTimestampMs: NOW_MS + 10_000,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(usdtSettled.ok, true);

  // 5. CRITICAL: Relayed native CELO Orchestrator tx produces HTTP 400 RECIPIENT_MISMATCH
  //    from verifyOnchainPaymentEvidence -> MUST classify as `ambiguous`, NEVER `reverted_no_transfer`!
  const celoRelayed = verifyOnchainPaymentEvidence({
    invoice: celoInvoiceForVerify,
    expectedTxHash: EXEC_TX_HASH,
    tx: {
      hash: EXEC_TX_HASH,
      from: ORCHESTRATOR,
      to: ORCHESTRATOR,
      value: BigInt(0),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: { status: "success", blockNumber: BigInt(30_000_000), logs: [] },
    blockTimestampMs: NOW_MS + 10_000,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(celoRelayed.ok, false);
  if (!celoRelayed.ok) {
    assert.equal(celoRelayed.httpStatus, 400);
    assert.equal(celoRelayed.code, "RECIPIENT_MISMATCH");
    assert.equal(
      classifyBackendVerifyResponse({
        httpStatus: celoRelayed.httpStatus,
        body: { error: celoRelayed.error, code: celoRelayed.code },
        assetSymbol: "CELO",
      }),
      "ambiguous"
    );
  }

  // 6. Generic HTTP 400 (no code), 400 BLOCK_AFTER_EXPIRY, 409, 429, 500, 503, null body -> ALL `ambiguous`!
  for (const [httpStatus, body] of [
    [400, { error: "Invalid JSON request body." }],
    [400, { error: "Confirmed after expiry", code: "BLOCK_AFTER_EXPIRY" }],
    [400, { error: "Wrong chain", code: "CHAIN_MISMATCH" }],
    [409, { error: "Already paid by another tx" }],
    [429, { error: "Rate limited" }],
    [500, { error: "Internal server error" }],
    [503, { error: "Celo RPC unavailable" }],
    [503, null],
  ]) {
    assert.equal(
      classifyBackendVerifyResponse({ httpStatus, body, assetSymbol: "USDT" }),
      "ambiguous",
      `Expected HTTP ${httpStatus} to stay ambiguous`
    );
  }
});

test("Batch 4I #3 (HIGH): Global invoice locks block two active sessions across tabs, Wallet B while Wallet A is pending, Web Locks contention, and missing coordination", async () => {
  resetSessionExecutionGuardsForTests();
  const adminA = createPrivateKeySigner();
  const adminB = createPrivateKeySigner();
  const walletA = { address: CUSTOMER_WALLET };
  const walletB = { address: SECOND_WALLET };
  const usdtInvoice = makePublicUsdtInvoice();
  const feeQuote = makeValidCeloFeeQuote("USDT", NOW_MS);
  const sharedStorage = makeMemoryStorage();
  const sharedWebLocks = makeInMemoryWebLocks();

  const { client, calls } = makeFakeAltanaClient({
    async execute(opts) {
      calls.execute.push(opts);
      return { callsId: PENDING_CALLS_ID, status: "PENDING" };
    },
  });

  // 1. Two active sessions granted in Tab 1 (S1) and Tab 2 (S2) BEFORE either submits:
  const s1 = await grantTapYetiPaymentSession({
    client,
    wallet: walletA,
    signer: adminA,
    invoice: usdtInvoice,
    feeQuote,
    storage: sharedStorage,
    nowMs: NOW_MS,
  });
  const s2 = await grantTapYetiPaymentSession({
    client,
    wallet: walletA,
    signer: adminA,
    invoice: usdtInvoice,
    feeQuote,
    storage: sharedStorage,
    nowMs: NOW_MS + 1_000,
  });
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);
  if (!s1.ok || !s2.ok) return;

  // Tab 1 submits S1 -> persists pending_confirmation + global invoice lock
  const exec1 = await executeTapYetiSessionPayment({
    client,
    sessionRecord: s1.value,
    invoice: usdtInvoice,
    storage: sharedStorage,
    webLocks: sharedWebLocks,
    requireStoragePersistence: true,
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(exec1.ok, true);
  assert.equal(calls.execute.length, 1);

  // Tab 2 tries to execute already-granted S2 -> MUST fail closed BEFORE client.execute!
  const exec2SameProcess = await executeTapYetiSessionPayment({
    client,
    sessionRecord: s2.value,
    invoice: usdtInvoice,
    storage: sharedStorage,
    webLocks: sharedWebLocks,
    requireStoragePersistence: true,
    nowMs: NOW_MS + 3_000,
  });
  assert.equal(exec2SameProcess.ok, false);
  if (!exec2SameProcess.ok) {
    assert.equal(exec2SameProcess.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(calls.execute.length, 1);

  // Simulate Tab 2 having a fresh JS module memory (no in-memory module lock — ONLY shared localStorage!)
  resetSessionExecutionGuardsForTests();
  const exec2FreshTab = await executeTapYetiSessionPayment({
    client,
    sessionRecord: s2.value,
    invoice: usdtInvoice,
    storage: sharedStorage,
    webLocks: sharedWebLocks,
    requireStoragePersistence: true,
    nowMs: NOW_MS + 4_000,
  });
  assert.equal(exec2FreshTab.ok, false);
  if (!exec2FreshTab.ok) {
    assert.equal(exec2FreshTab.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(calls.execute.length, 1);

  // 2. Wallet A is pending in shared storage while Wallet B connects & tries to grant -> MUST be blocked!
  const walletBBlockedStorage = await grantTapYetiPaymentSession({
    client,
    wallet: walletB,
    signer: adminB,
    invoice: usdtInvoice,
    feeQuote,
    storage: sharedStorage,
    nowMs: NOW_MS + 5_000,
  });
  assert.equal(walletBBlockedStorage.ok, false);
  if (!walletBBlockedStorage.ok) {
    assert.equal(walletBBlockedStorage.code, "PENDING_EXECUTION_EXISTS");
  }

  // Also verify global module lock blocks Wallet B even when Wallet B's grant check passes storage: null!
  resetSessionExecutionGuardsForTests();
  const isolatedStorage = makeMemoryStorage();
  const sWalletA = await grantTapYetiPaymentSession({
    client,
    wallet: walletA,
    signer: adminA,
    invoice: usdtInvoice,
    feeQuote,
    storage: isolatedStorage,
    nowMs: NOW_MS + 10_000,
  });
  assert.equal(sWalletA.ok, true);
  if (!sWalletA.ok) return;
  await executeTapYetiSessionPayment({
    client,
    sessionRecord: sWalletA.value,
    invoice: usdtInvoice,
    storage: isolatedStorage,
    webLocks: sharedWebLocks,
    nowMs: NOW_MS + 11_000,
  });
  assert.equal(hasModulePendingInvoiceLock(usdtInvoice.public_id), true);
  assert.equal(
    hasModulePendingInvoiceLock(usdtInvoice.public_id, sWalletA.value.keyHash),
    false
  );
  const walletBBlockedModule = await grantTapYetiPaymentSession({
    client,
    wallet: walletB,
    signer: adminB,
    invoice: usdtInvoice,
    feeQuote,
    storage: null,
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(walletBBlockedModule.ok, false);
  if (!walletBBlockedModule.ok) {
    assert.equal(walletBBlockedModule.code, "PENDING_EXECUTION_EXISTS");
  }

  // 3. Web Locks API contention (`ifAvailable: true` yields `null`) fails closed BEFORE `client.execute`!
  resetSessionExecutionGuardsForTests();
  const s3 = await grantTapYetiPaymentSession({
    client,
    wallet: walletA,
    signer: adminA,
    invoice: usdtInvoice,
    feeQuote,
    storage: makeMemoryStorage(),
    nowMs: NOW_MS + 20_000,
  });
  assert.equal(s3.ok, true);
  if (!s3.ok) return;

  const busyWebLocks = {
    async request(_name, _opts, cb) {
      return cb(null); // Another tab holds exclusive Web Lock!
    },
  };
  const beforeCalls = calls.execute.length;
  const blockedByWebLock = await executeTapYetiSessionPayment({
    client,
    sessionRecord: s3.value,
    invoice: usdtInvoice,
    storage: makeMemoryStorage(),
    webLocks: busyWebLocks,
    requireStoragePersistence: true,
    nowMs: NOW_MS + 21_000,
  });
  assert.equal(blockedByWebLock.ok, false);
  if (!blockedByWebLock.ok) {
    assert.equal(blockedByWebLock.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(calls.execute.length, beforeCalls);

  // 4. `withCrossTabInvoiceLock` fails closed when Web Locks OR localStorage is unavailable (no unsafe fallback!)
  const noWebLocks = await withCrossTabInvoiceLock({
    invoicePublicId: usdtInvoice.public_id,
    storage: makeMemoryStorage(),
    webLocks: null,
    run: async () => "should-not-run",
  });
  assert.deepEqual(noWebLocks, { acquired: false, reason: "unavailable" });

  const noCoord = await withCrossTabInvoiceLock({
    invoicePublicId: usdtInvoice.public_id,
    storage: null,
    webLocks: null,
    run: async () => "should-not-run",
  });
  assert.deepEqual(noCoord, { acquired: false, reason: "unavailable" });
});

test("Batch 4I #4 (CRITICAL): Local keyRevoked: true NEVER unlocks while on-chain accountHasKey is still true; RPC errors & uncertain expiry keep invoice locked", async () => {
  resetSessionExecutionGuardsForTests();
  const adminSigner = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const usdtInvoice = makePublicUsdtInvoice();
  const feeQuote = makeValidCeloFeeQuote("USDT", NOW_MS);
  const storage = makeMemoryStorage();
  const { client } = makeFakeAltanaClient({
    async execute() {
      return { callsId: PENDING_CALLS_ID, status: "PENDING" };
    },
  });

  const g = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    feeQuote,
    storage,
    nowMs: NOW_MS,
  });
  assert.equal(g.ok, true);
  if (!g.ok) return;

  const p = await executeTapYetiSessionPayment({
    client,
    sessionRecord: g.value,
    invoice: usdtInvoice,
    storage,
    webLocks: makeInMemoryWebLocks(),
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(p.ok, true);
  if (!p.ok || p.outcome !== "pending_confirmation") return;

  const rev = await revokeTapYetiPaymentSession({
    client,
    wallet,
    signer: adminSigner,
    sessionRecord: p.updatedSession,
    storage,
    nowMs: NOW_MS + 4_000,
  });
  assert.equal(rev.ok, true);
  if (!rev.ok) return;
  assert.equal(rev.updatedSession.keyRevoked, true);

  const droppedRpc = async () =>
    new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { status: 300, receipts: [] } }),
      { status: 200 }
    );

  // 1. Local `keyRevoked: true`, relay reports 300/0 receipts, nonce=0, spent=0,
  //    BUT on-chain `accountHasKey` (`keyStillAuthorized`) STILL returns `true` -> MUST stay LOCKED!
  const staleRpcActive = await reconcilePendingSessionExecution({
    sessionRecord: rev.updatedSession,
    storage,
    fetchImpl: droppedRpc,
    readExecutionEvidence: async () => ({
      keyStillAuthorized: true, // On-chain RPC still shows key authorized!
      laneNonceCounter: BigInt(0),
      totalOnchainSpent: BigInt(0),
    }),
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    nowMs: NOW_MS + 6_000,
  });
  assert.equal(staleRpcActive.status, "ambiguous");
  assert.match(staleRpcActive.error, /still reports the key as authorized on-chain/i);
  assert.equal(hasModulePendingInvoiceLock(usdtInvoice.public_id), true);
  assert.equal(
    findAnyUnresolvedPendingInvoiceSessions(storage, usdtInvoice.public_id).length,
    1
  );

  // 2. Same check via recovered post-refresh metadata (`reconcileRecoveredPendingMetadata`) -> MUST stay LOCKED!
  const storedRec = findAnyUnresolvedPendingInvoiceSessions(
    storage,
    usdtInvoice.public_id
  )[0];
  const recoveredStillAuth = await reconcileRecoveredPendingMetadata({
    metadata: storedRec,
    storage,
    fetchImpl: droppedRpc,
    readExecutionEvidence: async () => ({
      keyStillAuthorized: true,
      laneNonceCounter: BigInt(0),
      totalOnchainSpent: BigInt(0),
    }),
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    nowMs: NOW_MS + 7_000,
  });
  assert.equal(recoveredStillAuth.status, "ambiguous");
  assert.equal(
    findAnyUnresolvedPendingInvoiceSessions(storage, usdtInvoice.public_id).length,
    1
  );

  // 3. RPC failure during on-chain evidence read -> MUST stay LOCKED (`ambiguous`)!
  const rpcOutage = await reconcilePendingSessionExecution({
    sessionRecord: rev.updatedSession,
    storage,
    fetchImpl: droppedRpc,
    readExecutionEvidence: async () => {
      throw new Error("Celo RPC timeout");
    },
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    nowMs: NOW_MS + 8_000,
  });
  assert.equal(rpcOutage.status, "ambiguous");
  assert.equal(hasModulePendingInvoiceLock(usdtInvoice.public_id), true);

  // 4. Uncertain/zero expiry (`expiresAtSec: 0`) while `keyStillAuthorized: true` -> MUST stay LOCKED!
  const zeroExpiryRecord = {
    ...rev.updatedSession,
    keyRevoked: false,
    expiresAtSec: 0,
    session: { ...rev.updatedSession.session, expiry: 0 },
  };
  const uncertainExpiry = await reconcilePendingSessionExecution({
    sessionRecord: zeroExpiryRecord,
    storage: null,
    fetchImpl: droppedRpc,
    readExecutionEvidence: async () => ({
      keyStillAuthorized: true,
      laneNonceCounter: BigInt(0),
      totalOnchainSpent: BigInt(0),
    }),
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    nowMs: NOW_MS + 9_000,
  });
  assert.equal(uncertainExpiry.status, "ambiguous");

  // 5. Genuine on-chain revocation (`keyStillAuthorized: false`, nonce=0, spent=0, backend=pending) -> UNLOCKS!
  const genuineRevoked = await reconcilePendingSessionExecution({
    sessionRecord: rev.updatedSession,
    storage,
    fetchImpl: droppedRpc,
    readExecutionEvidence: async () => ({
      keyStillAuthorized: false,
      laneNonceCounter: BigInt(0),
      totalOnchainSpent: BigInt(0),
    }),
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    nowMs: NOW_MS + 10_000,
  });
  assert.equal(genuineRevoked.status, "failed_dropped");
  if (genuineRevoked.status === "failed_dropped") {
    assert.equal(genuineRevoked.canAuthorizeFreshSession, true);
    assert.equal(genuineRevoked.canRetry, false);
  }
  assert.equal(hasModulePendingInvoiceLock(usdtInvoice.public_id), false);
  assert.equal(
    findAnyUnresolvedPendingInvoiceSessions(storage, usdtInvoice.public_id).length,
    0
  );
});

test("H3 + M3: Grant fee ceilings, insufficient balance short-circuit before quoteExecute, incomplete grant rejection, and new-wallet setup checks", async () => {
  assert.equal(formatMaxFeeCeilingDisplay(BigInt(1), 18), "0.000001");
  assert.equal(formatMaxFeeCeilingDisplay(BigInt("900000000000"), 18), "0.000001");
  assert.equal(formatMaxFeeCeilingDisplay(parseUnits("0.0024", 18), 18), "0.0024");
  assert.equal(
    formatMaxFeeCeilingDisplay(parseUnits("0.0024009", 18), 18),
    "0.002401"
  );
  assert.equal(formatMaxFeeCeilingDisplay(parseUnits("0.05", 18), 18), "0.05");
  assert.equal(formatMaxFeeCeilingDisplay(BigInt(1), 6), "0.000001");
  assert.equal(formatMaxFeeCeilingDisplay(parseUnits("0.012", 6), 6), "0.012");

  const adminSigner = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const usdtInvoice = makePublicUsdtInvoice();

  const { client, calls } = makeFakeAltanaClient();
  const quoted = await quoteTapYetiSessionFees({
    client,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    preferredFeeToken: NATIVE_TOKEN,
    readKeyStoreState: async () => ({
      activeKeyIds: ["0x1111111111111111111111111111111111111111111111111111111111111111"],
      registrationFeeWei: parseUnits("1", 18),
      nativeBalanceAtomic: parseUnits("5", 18),
    }),
    nowMs: NOW_MS,
  });
  assert.equal(quoted.ok, true);
  assert.equal(calls.quoteGrantSession.length, 1);
  assert.equal(calls.quoteGrantSession[0].register, false);
  assert.equal(calls.quoteExecute.length, 1);
  if (quoted.ok) {
    assert.equal(quoted.value.feeToken, NATIVE_TOKEN);
    assert.equal(quoted.value.separateFeeToken, true);
    assert.equal(quoted.value.maxFeeAllowanceAtomic, parseUnits("0.0024", 18));
    assert.equal(quoted.value.grantFeeDisplay, "0.0015");
    assert.equal(quoted.value.requiresFirstActionRegistration, false);
  }

  // Insufficient balance short-circuits BEFORE quoteExecute
  const { client: insuffClient, calls: insuffCalls } = makeFakeAltanaClient({
    async quoteGrantSession(opts) {
      insuffCalls.quoteGrantSession.push(opts);
      return {
        lines: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            kind: "account",
            payer: opts.wallet.address,
            fee: parseUnits("0.003", 18),
            feeToken: NATIVE_TOKEN,
            value: BigInt(0),
            needed: parseUnits("0.003", 18),
            neededFromRelay: false,
          },
        ],
        balances: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            address: opts.wallet.address,
            token: NATIVE_TOKEN,
            symbol: "CELO",
            decimals: 18,
            balance: parseUnits("0.0005", 18),
            needed: parseUnits("0.003", 18),
            sufficient: false,
          },
        ],
        complete: true,
      };
    },
    async quoteExecute(opts) {
      insuffCalls.quoteExecute.push(opts);
      throw new Error("Should not be called");
    },
  });
  const shortCircuit = await quoteTapYetiSessionFees({
    client: insuffClient,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    preferredFeeToken: NATIVE_TOKEN,
    readKeyStoreState: async () => ({
      activeKeyIds: ["0x1111111111111111111111111111111111111111111111111111111111111111"],
      registrationFeeWei: parseUnits("1", 18),
      nativeBalanceAtomic: parseUnits("0.0005", 18),
    }),
    nowMs: NOW_MS,
  });
  assert.equal(shortCircuit.ok, false);
  if (!shortCircuit.ok) assert.equal(shortCircuit.code, "INSUFFICIENT_FUNDS");
  assert.equal(insuffCalls.quoteExecute.length, 0);

  // Excessive grant fee rejected
  const { client: expensiveGrantClient } = makeFakeAltanaClient({
    async quoteGrantSession(opts) {
      return {
        lines: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            kind: "account",
            payer: opts.wallet.address,
            fee: ALTANA_MAX_GRANT_CELO_FEE_LIMIT + BigInt(1),
            feeToken: NATIVE_TOKEN,
            value: BigInt(0),
            needed: ALTANA_MAX_GRANT_CELO_FEE_LIMIT + BigInt(1),
            neededFromRelay: false,
          },
        ],
        balances: [
          {
            chainId: CELO_MAINNET_CHAIN_ID,
            address: opts.wallet.address,
            token: NATIVE_TOKEN,
            symbol: "CELO",
            decimals: 18,
            balance: parseUnits("10", 18),
            needed: ALTANA_MAX_GRANT_CELO_FEE_LIMIT + BigInt(1),
            sufficient: true,
          },
        ],
        complete: true,
      };
    },
  });
  const rejectedGrantFee = await quoteTapYetiSessionFees({
    client: expensiveGrantClient,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    preferredFeeToken: NATIVE_TOKEN,
    readKeyStoreState: async () => ({
      activeKeyIds: ["0x1111111111111111111111111111111111111111111111111111111111111111"],
      registrationFeeWei: parseUnits("1", 18),
      nativeBalanceAtomic: parseUnits("10", 18),
    }),
    nowMs: NOW_MS,
  });
  assert.equal(rejectedGrantFee.ok, false);
  if (!rejectedGrantFee.ok) assert.equal(rejectedGrantFee.code, "FEE_LIMIT_EXCEEDED");

  // Brand-new wallet with 0 CELO rejected upfront with INSUFFICIENT_NATIVE_CELO
  const regFee = parseUnits("1.0", 18);
  const expectedRegVal = registrationValueFor(regFee);
  assert.equal(expectedRegVal, parseUnits("1.1", 18));

  const newWalletShort = await quoteTapYetiSessionFees({
    client,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    preferredFeeToken: CELO_MAINNET_USDT_ADDRESS,
    readKeyStoreState: async () => ({
      activeKeyIds: [],
      registrationFeeWei: regFee,
      nativeBalanceAtomic: BigInt(0),
    }),
    nowMs: NOW_MS,
  });
  assert.equal(newWalletShort.ok, false);
  if (!newWalletShort.ok) {
    assert.equal(newWalletShort.code, "INSUFFICIENT_NATIVE_CELO");
    assert.match(newWalletShort.error, /1\.1 CELO/);
  }

  // Validation rejects missing, stale, excessive, spoofed, and wrong-token quotes
  assert.equal(
    validateRelayFeeQuote({ quote: null, assetSymbol: "USDT", quotedAtMs: NOW_MS, nowMs: NOW_MS }).ok,
    false
  );
  const stale = validateRelayFeeQuote({
    quote: { fee: parseUnits("0.002", 18), feeToken: NATIVE_TOKEN },
    assetSymbol: "USDT",
    quotedAtMs: NOW_MS - (ALTANA_FEE_QUOTE_MAX_AGE_SEC + 1) * 1000,
    nowMs: NOW_MS,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "FEE_QUOTE_STALE");

  const excessiveCelo = validateRelayFeeQuote({
    quote: { fee: ALTANA_MAX_CELO_FEE_LIMIT + BigInt(1), feeToken: NATIVE_TOKEN },
    assetSymbol: "USDT",
    quotedAtMs: NOW_MS,
    nowMs: NOW_MS,
  });
  assert.equal(excessiveCelo.ok, false);

  const excessiveUsdt = validateRelayFeeQuote({
    quote: { fee: ALTANA_MAX_USDT_FEE_LIMIT + BigInt(1), feeToken: CELO_MAINNET_USDT_ADDRESS },
    assetSymbol: "USDT",
    quotedAtMs: NOW_MS,
    nowMs: NOW_MS,
  });
  assert.equal(excessiveUsdt.ok, false);

  const spoofFee = validateRelayFeeQuote({
    quote: { fee: BigInt(1000), feeToken: SPOOF_TOKEN },
    assetSymbol: "USDT",
    quotedAtMs: NOW_MS,
    nowMs: NOW_MS,
  });
  assert.equal(spoofFee.ok, false);

  assert.equal(
    prepareTapYetiSessionGrant({
      invoice: makePublicUsdtInvoice({ recipient_wallet_address: ZERO_ADDRESS }),
      feeQuote: makeValidCeloFeeQuote("USDT", NOW_MS),
      nowMs: NOW_MS,
    }).ok,
    false
  );
});

test("Pre-execution quote uses actual granted session, rejects excess live fees before submission, omits no-op feeSpendLimit, and preserves exact USD₮ transfer amount", async () => {
  resetSessionExecutionGuardsForTests();
  const adminSigner = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const usdtInvoice = makePublicUsdtInvoice();
  const usdtFeeQuote = makeValidUsdtFeeQuote(NOW_MS);

  let liveFee = parseUnits("0.02", 6);
  const { client, calls } = makeFakeAltanaClient({
    async quoteExecute(opts) {
      calls.quoteExecute.push(opts);
      return {
        fee: liveFee,
        feeToken: opts.feeToken ?? CELO_MAINNET_USDT_ADDRESS,
        value: BigInt(0),
        nativeNeeded: BigInt(0),
        nativeNeededFromRelay: false,
        needs: [],
        charges: [],
        legs: [],
      };
    },
  });

  const granted = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    feeQuote: usdtFeeQuote,
    nowMs: NOW_MS,
  });
  assert.equal(granted.ok, true);
  if (!granted.ok) return;

  assert.equal("feeSpendLimit" in calls.grantSession[0], false);
  assert.equal(calls.grantSession[0].agentIdentity, false);
  assert.equal(
    getEffectiveSessionFeeAllowance(granted.value),
    usdtFeeQuote.maxFeeAllowanceAtomic
  );

  // Wrong chain, recipient swap, excess amount, expired all blocked
  assert.equal(
    validateAndBuildSessionPaymentExecution({
      sessionRecord: granted.value,
      invoice: usdtInvoice,
      chainId: 1,
      nowMs: NOW_MS + 1000,
    }).ok,
    false
  );
  assert.equal(
    validateAndBuildSessionPaymentExecution({
      sessionRecord: granted.value,
      invoice: makePublicUsdtInvoice({ recipient_wallet_address: ATTACKER }),
      nowMs: NOW_MS + 1000,
    }).ok,
    false
  );
  assert.equal(
    validateAndBuildSessionPaymentExecution({
      sessionRecord: granted.value,
      invoice: usdtInvoice,
      requestedAmountAtomic: BigInt("12500001"),
      nowMs: NOW_MS + 1000,
    }).ok,
    false
  );
  assert.equal(
    getEffectiveTapYetiSessionStatus(
      granted.value,
      granted.value.expiresAtSec * 1000
    ),
    "expired"
  );

  const rejectedFeeSpike = await executeTapYetiSessionPayment({
    client,
    sessionRecord: granted.value,
    invoice: usdtInvoice,
    storage: makeMemoryStorage(),
    webLocks: makeInMemoryWebLocks(),
    nowMs: NOW_MS + 10_000,
  });
  assert.equal(rejectedFeeSpike.ok, false);
  if (!rejectedFeeSpike.ok) assert.equal(rejectedFeeSpike.code, "FEE_LIMIT_EXCEEDED");
  assert.equal(calls.execute.length, 0);
  assert.equal(getSessionExecutionGuardState(granted.value.keyHash), undefined);

  liveFee = parseUnits("0.011", 6);
  const execOk = await executeTapYetiSessionPayment({
    client,
    sessionRecord: granted.value,
    invoice: usdtInvoice,
    storage: makeMemoryStorage(),
    webLocks: makeInMemoryWebLocks(),
    nowMs: NOW_MS + 20_000,
  });
  assert.equal(execOk.ok, true);
  if (!execOk.ok || execOk.outcome !== "confirmed") return;
  assert.equal(calls.execute.length, 1);
  assert.equal(calls.execute[0].noWait, true);

  const decoded = decodeFunctionData({
    abi: ERC20_PAYMENT_ABI,
    data: calls.execute[0].calls[0].data,
  });
  assert.equal(decoded.functionName, "transfer");
  assert.deepEqual(decoded.args, [MERCHANT, BigInt("12500000")]);
});

test("prepareTapYetiSessionGrant enforces 5-minute max TTL, UTC midnight clamping, and validateTapYetiSessionPermissions rejects unrestricted/approval/wrong-target permissions", () => {
  resetSessionExecutionGuardsForTests();
  assert.equal(ALTANA_SESSION_MAX_TTL_SEC, 300);
  assert.equal(ALTANA_SESSION_DEFAULT_TTL_SEC, 300);

  const preMidnightMs = Date.parse("2026-11-28T23:57:00.000Z");
  const expectedMidnightCap = Math.floor(
    Date.parse("2026-11-28T23:59:59.000Z") / 1000
  );
  assert.equal(
    computeUtcSpendPeriodBoundaryCapSec(Math.floor(preMidnightMs / 1000), "day"),
    expectedMidnightCap
  );

  const midnightPrepared = prepareTapYetiSessionGrant({
    invoice: makePublicUsdtInvoice({ expires_at: "2026-11-29T00:15:00.000Z" }),
    feeQuote: makeValidCeloFeeQuote("USDT", preMidnightMs),
    requestedDurationSec: 300,
    nowMs: preMidnightMs,
  });
  assert.equal(midnightPrepared.ok, true);
  if (midnightPrepared.ok) {
    assert.equal(midnightPrepared.value.expiry, expectedMidnightCap);
    assert.equal(midnightPrepared.value.durationSec, 179);
  }

  const expectedSep = {
    assetSymbol: "USDT",
    recipientAddress: MERCHANT,
    amountAtomic: BigInt("12500000"),
    feeToken: NATIVE_TOKEN,
    maxFeeAllowanceAtomic: parseUnits("0.0024", 18),
  };
  assert.equal(
    validateTapYetiSessionPermissions(
      {
        calls: [{ to: CELO_MAINNET_USDT_ADDRESS, signature: "approve(address,uint256)" }],
        spend: [
          { token: CELO_MAINNET_USDT_ADDRESS, limit: BigInt("12500000"), period: "day" },
          { token: NATIVE_TOKEN, limit: parseUnits("0.0024", 18), period: "day" },
        ],
      },
      expectedSep
    ).ok,
    false
  );
  assert.equal(
    validateTapYetiSessionPermissions(
      {
        calls: [{ to: ATTACKER }],
        spend: [
          { token: NATIVE_TOKEN, limit: BigInt("1000") + parseUnits("0.0024", 18), period: "day" },
        ],
      },
      {
        assetSymbol: "CELO",
        recipientAddress: MERCHANT,
        amountAtomic: BigInt("1000"),
        feeToken: NATIVE_TOKEN,
        maxFeeAllowanceAtomic: parseUnits("0.0024", 18),
      }
    ).ok,
    false
  );
});

test("H1 + Receipt validation + Pre-submit ambiguous marker + Post-refresh recovery + Backend pre-grant + Storage fail-closed + Short-TTL cap", async () => {
  resetSessionExecutionGuardsForTests();
  const adminSigner = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const usdtInvoice = makePublicUsdtInvoice();
  const feeQuote = makeValidCeloFeeQuote("USDT", NOW_MS);

  // 1. Pre-submit ambiguous marker written BEFORE client.execute runs
  const storage = makeMemoryStorage();
  let stateDuringExecute = null;
  const { client: spyClient } = makeFakeAltanaClient({
    async execute() {
      stateDuringExecute =
        findAnyUnresolvedPendingInvoiceSessions(storage, usdtInvoice.public_id)[0]
          ?.executionState ?? null;
      return { callsId: PENDING_CALLS_ID, status: "PENDING" };
    },
  });
  const g1 = await grantTapYetiPaymentSession({
    client: spyClient,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    feeQuote,
    storage,
    nowMs: NOW_MS,
  });
  assert.equal(g1.ok, true);
  if (!g1.ok) return;
  const p1 = await executeTapYetiSessionPayment({
    client: spyClient,
    sessionRecord: g1.value,
    invoice: usdtInvoice,
    storage,
    webLocks: makeInMemoryWebLocks(),
    requireStoragePersistence: true,
    nowMs: NOW_MS + 1_000,
  });
  assert.equal(p1.ok, true);
  assert.equal(stateDuringExecute, "ambiguous");

  // 2. EIP-5792 500 & 600 with outer 0x1 receipt returns needs_backend_verification & keeps storage
  if (p1.ok && p1.outcome === "pending_confirmation") {
    const recon500 = await reconcilePendingSessionExecution({
      sessionRecord: p1.updatedSession,
      storage,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              status: 500,
              receipts: [{ chainId: "0xa4ec", transactionHash: EXEC_TX_HASH, status: "0x1" }],
            },
          }),
          { status: 200 }
        ),
      nowMs: NOW_MS + 3_000,
    });
    assert.equal(recon500.status, "needs_backend_verification");
    assert.equal(
      findUnresolvedPendingInvoiceSessions(storage, CUSTOMER_WALLET, usdtInvoice.public_id).length,
      1
    );

    const finRev = finalizeSessionAfterBackendVerification({
      walletAddress: CUSTOMER_WALLET,
      invoicePublicId: usdtInvoice.public_id,
      keyHash: g1.value.keyHash,
      txHash: EXEC_TX_HASH,
      outcome: "reverted_no_transfer",
      sessionRecord: recon500.status === "needs_backend_verification" ? recon500.updatedSession : null,
      storage,
    });
    assert.ok(finRev);
    assert.equal(finRev.status, "reverted");
    assert.equal(
      findAnyUnresolvedPendingInvoiceSessions(storage, usdtInvoice.public_id).length,
      0
    );
  }

  // 3. Backend pre-grant rejects already-paid invoice
  resetSessionExecutionGuardsForTests();
  const { client: plainClient, calls: plainCalls } = makeFakeAltanaClient();
  const blockedPaid = await grantTapYetiPaymentSession({
    client: plainClient,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    feeQuote,
    verifyBackendBeforeGrant: true,
    checkBackendInvoiceStatus: async () => ({
      ok: true,
      invoice: makePublicUsdtInvoice({ status: "paid", tx_hash: EXEC_TX_HASH }),
    }),
    nowMs: NOW_MS + 5_000,
  });
  assert.equal(blockedPaid.ok, false);
  assert.equal(plainCalls.grantSession.length, 0);

  // 4. Failing storage aborts BEFORE client.execute with STORAGE_UNAVAILABLE
  const brokenStorage = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {},
  };
  const gBroken = await grantTapYetiPaymentSession({
    client: plainClient,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    feeQuote,
    nowMs: NOW_MS + 6_000,
  });
  assert.equal(gBroken.ok, true);
  if (!gBroken.ok) return;
  const failStorage = await executeTapYetiSessionPayment({
    client: plainClient,
    sessionRecord: gBroken.value,
    invoice: usdtInvoice,
    storage: brokenStorage,
    requireStoragePersistence: true,
    nowMs: NOW_MS + 7_000,
  });
  assert.equal(failStorage.ok, false);
  if (!failStorage.ok) assert.equal(failStorage.code, "STORAGE_UNAVAILABLE");
  assert.equal(plainCalls.execute.length, 0);

  // 5. On-chain recovery & bare-publicKey revocation on unused session + secret-free export
  const recStorage = makeMemoryStorage();
  const gRec = await grantTapYetiPaymentSession({
    client: plainClient,
    wallet,
    signer: adminSigner,
    invoice: usdtInvoice,
    feeQuote,
    storage: recStorage,
    nowMs: NOW_MS + 10_000,
  });
  assert.equal(gRec.ok, true);
  if (!gRec.ok) return;
  const rawStored = recStorage.getItem(TAPYETI_ALTANA_SESSION_STORAGE_KEY);
  assert.ok(rawStored);
  assert.doesNotMatch(rawStored, /privateKey|signer/i);

  const recovered = await reconcileActiveOnchainSessions({
    walletAddress: CUSTOMER_WALLET,
    storage: recStorage,
    nowMs: NOW_MS + 12_000,
    readAccountKeys: async () => ({
      keys: [
        {
          expiry: gRec.value.expiresAtSec,
          keyType: 2,
          isSuperAdmin: false,
          publicKey: "0x0000000000000000000000001111111111111111",
        },
      ],
      keyHashes: [gRec.value.keyHash],
    }),
  });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].canRevokeWithSdk, true);
  const revRec = await revokeRecoveredOnchainSession({
    client: plainClient,
    wallet,
    signer: adminSigner,
    publicKey: recovered[0].publicKey,
    keyHash: recovered[0].keyHash,
    storage: recStorage,
  });
  assert.equal(revRec.ok, true);
  assert.equal(loadSecretFreeSessionMetadata(recStorage, CUSTOMER_WALLET).length, 0);

  // 6. Short-TTL pruning & 10-entry cap preserve unresolved entries
  const capStorage = makeMemoryStorage();
  saveSecretFreeSessionMetadata(
    capStorage,
    { ...gRec.value, status: "pending_confirmation", pendingCallsId: PENDING_CALLS_ID },
    NOW_MS
  );
  for (let i = 0; i < 12; i++) {
    const otherInv = makePublicUsdtInvoice({
      public_id: `inv_${String(i).padStart(32, "a")}`,
      expires_at: "2026-11-28T16:00:00.000Z",
    });
    await grantTapYetiPaymentSession({
      client: plainClient,
      wallet,
      signer: adminSigner,
      invoice: otherInv,
      feeQuote: makeValidCeloFeeQuote("USDT", NOW_MS + 7_200_000),
      storage: capStorage,
      nowMs: NOW_MS + 7_200_000,
    });
  }
  assert.equal(loadSecretFreeSessionMetadata(capStorage, CUSTOMER_WALLET).length, 10);
  assert.equal(
    findAnyUnresolvedPendingInvoiceSessions(capStorage, usdtInvoice.public_id).length,
    1
  );

  const safeExport = buildSafeSessionExport(gRec.value, NOW_MS + 12_000);
  assert.equal("signer" in safeExport.serializedSession, false);
});

test("M4: Direct production RPC/fetch paths (readOnchainSessionExecutionEvidence, inspectCeloFirstActionRegistration, fetchBackendInvoiceStatus)", async () => {
  const sessionSigner = createPrivateKeySigner();
  const keyHash = keyHashForSessionOrKey(sessionSigner.publicKey);
  const expectedLane = computeAltanaAppNonceLane(keyHash);

  const mockPublicClient = {
    async readContract(args) {
      if (args.functionName === "getKey") {
        return {
          expiry: NOW_SEC + 300,
          keyType: 2,
          isSuperAdmin: false,
          publicKey: sessionSigner.publicKey,
        };
      }
      if (args.functionName === "getNonce") {
        assert.equal(args.args[0], expectedLane);
        return (expectedLane << BigInt(64)) | BigInt(2);
      }
      if (args.functionName === "spendInfos") {
        assert.equal(args.args[0], keyHash);
        return [
          {
            token: CELO_MAINNET_USDT_ADDRESS,
            period: 1,
            limit: BigInt("12500000"),
            spent: BigInt("12500000"),
            lastUpdated: BigInt(NOW_SEC),
            currentSpent: BigInt("1000"),
            current: BigInt("12501000"),
          },
        ];
      }
      if (args.functionName === "getKeys") return [];
      if (args.functionName === "getRegistrationFeeInWei") return parseUnits("1", 18);
      throw new Error(`Unexpected readContract: ${args.functionName}`);
    },
    async getBalance() {
      return parseUnits("0.5", 18);
    },
  };

  const evidence = await readOnchainSessionExecutionEvidence({
    walletAddress: CUSTOMER_WALLET,
    keyHash,
    publicClient: mockPublicClient,
  });
  assert.equal(evidence.keyStillAuthorized, true);
  assert.equal(evidence.laneNonceCounter, BigInt(2));
  assert.equal(evidence.totalOnchainSpent, BigInt("12501000"));

  const regInfo = await inspectCeloFirstActionRegistration({
    walletAddress: CUSTOMER_WALLET,
    publicClient: mockPublicClient,
  });
  assert.equal(regInfo.requiresFirstActionRegistration, true);
  assert.equal(regInfo.registrationValueAtomic, parseUnits("1.1", 18));
  assert.equal(regInfo.insufficientNativeCeloForRegistration, true);

  const usdtInvoice = makePublicUsdtInvoice();
  const statusOk = await fetchBackendInvoiceStatus({
    invoicePublicId: usdtInvoice.public_id,
    fetchImpl: async () =>
      new Response(JSON.stringify({ invoice: usdtInvoice }), { status: 200 }),
  });
  assert.equal(statusOk.ok, true);
  assert.equal(
    (
      await fetchBackendInvoiceStatus({
        invoicePublicId: usdtInvoice.public_id,
        fetchImpl: async () => new Response("err", { status: 503 }),
      })
    ).ok,
    false
  );
});

test("Checkout UI wires Batch 4K shared Browser Wallet + Altana execution guard, classifyBackendVerifyResponse (no dead 422), and Tap != Pay", () => {
  const uiSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/components/checkout/pay-checkout-client.tsx"),
    "utf8"
  );

  // Batch 4I + 4K fixes verified in UI source
  assert.match(uiSrc, /isAssetSupportedForAltanaSession\(/);
  assert.match(uiSrc, /Altana Passkey Session is currently enabled for USD₮ invoices only/);
  assert.match(uiSrc, /Pay native CELO with Browser Wallet/);
  assert.match(uiSrc, /classifyBackendVerifyResponse\(/);
  assert.doesNotMatch(uiSrc, /response\.status === 422/);
  assert.match(uiSrc, /executeBrowserWalletPayment\(/);
  assert.match(uiSrc, /reconcilePendingBrowserWalletPayment\(/);
  assert.match(uiSrc, /finalizeBrowserWalletAfterBackendVerification\(/);
  assert.match(uiSrc, /TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY/);
  assert.match(uiSrc, /hasModulePendingInvoiceLock\(invoice\.public_id\)/);
  assert.match(uiSrc, /verifyBackendBeforeExecute:\s*true/);
  assert.match(uiSrc, /verifyBackendBeforeGrant:\s*true/);
  assert.match(uiSrc, /requireStoragePersistence:\s*true/);

  // Batch 4G + 4E + 4C disclosures & safety controls preserved
  assert.match(uiSrc, /getSafeSharedSessionStorage\(/);
  assert.match(uiSrc, /window\.addEventListener\("storage"/);
  assert.match(uiSrc, /hasUnresolvedAltanaExecution/);
  assert.match(uiSrc, /Browser Wallet payment locked/);
  assert.match(uiSrc, /Altana session locked/);
  assert.match(uiSrc, /finalizeSessionAfterBackendVerification\(/);
  assert.match(uiSrc, /needs_backend_verification/);
  assert.match(uiSrc, /pendingReconciliationRequired/);
  assert.match(uiSrc, /hasUnmatchedOnchainSessions/);
  assert.match(uiSrc, /lastRevertedTxHash/);
  assert.match(uiSrc, /isMountedRef/);
  assert.doesNotMatch(uiSrc, />Locked recipient</);
  assert.match(uiSrc, /App-enforced recipient/);

  // Tap != Pay preserved
  const useEffectBlocks = uiSrc.match(/useEffect\([\s\S]*?\n\s*\}, \[[^\]]*\]\);/g) ?? [];
  assert.ok(useEffectBlocks.length > 0);
  for (const block of useEffectBlocks) {
    assert.doesNotMatch(
      block,
      /grantTapYetiPaymentSession|executeTapYetiSessionPayment|executeBrowserWalletPayment|confirmAndPay|createPasskeyWallet|recoverFromPasskey/
    );
  }

  assert.match(
    formatAltanaUiError(new Error("NotAllowedError: user cancelled")),
    /cancelled/i
  );
});

// ============================================================================
// Batch 4K: Final Duplicate-Payment Protection — Behavioural Regression Tests
// ============================================================================

test("Batch 4K #1: Browser Wallet persists secret-free marker BEFORE submission, persists txHash immediately, and retains marker on backend verification failure", async () => {
  resetSessionExecutionGuardsForTests();
  const storage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();
  const usdtInvoice = makePublicUsdtInvoice();

  let stateDuringSubmit = null;
  let moduleLockedDuringSubmit = false;
  let txHashDuringSubmit = "unset";

  const execRes = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    verifyBackendBeforeExecute: true,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    nowMs: NOW_MS,
    submitTransaction: async (payload) => {
      assert.equal(payload.kind, "erc20");
      assert.equal(payload.recipient, MERCHANT);
      assert.equal(payload.amountAtomic, BigInt("12500000"));
      const pending = findAnyUnresolvedBrowserWalletPayments(
        storage,
        usdtInvoice.public_id
      );
      assert.equal(pending.length, 1);
      stateDuringSubmit = pending[0].state;
      txHashDuringSubmit = pending[0].txHash;
      moduleLockedDuringSubmit = hasModulePendingInvoiceLock(usdtInvoice.public_id);
      return EXEC_TX_HASH;
    },
  });

  // 1. Marker and shared invoice lock existed BEFORE wallet submission
  assert.equal(stateDuringSubmit, "pending_submission");
  assert.equal(txHashDuringSubmit, undefined);
  assert.equal(moduleLockedDuringSubmit, true);

  // 2. Transaction hash persisted immediately upon wallet return & storage is strictly secret-free
  assert.equal(execRes.ok, true);
  if (!execRes.ok || execRes.outcome !== "submitted") return;
  assert.equal(execRes.txHash, EXEC_TX_HASH);

  const rawStored = storage.getItem(TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY);
  assert.ok(rawStored);
  assert.doesNotMatch(rawStored, /privateKey|signer|mnemonic|seed|credential/i);

  const afterSubmit = findAnyUnresolvedBrowserWalletPayments(
    storage,
    usdtInvoice.public_id
  );
  assert.equal(afterSubmit.length, 1);
  assert.equal(afterSubmit[0].state, "submitted");
  assert.equal(afterSubmit[0].txHash, EXEC_TX_HASH);

  // 3. Backend verification failures (503, network error, 202 pending) MUST retain marker & lock!
  const reconPending = await reconcilePendingBrowserWalletPayment({
    record: afterSubmit[0],
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 202,
      body: { verified: false, pending: true },
    }),
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(reconPending.status, "pending");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);

  const recon503 = await reconcilePendingBrowserWalletPayment({
    record: afterSubmit[0],
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 503,
      body: { error: "Celo RPC unavailable" },
    }),
    nowMs: NOW_MS + 3_000,
  });
  assert.equal(recon503.status, "ambiguous");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);

  const reconNetworkErr = await reconcilePendingBrowserWalletPayment({
    record: afterSubmit[0],
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => {
      throw new Error("ETIMEDOUT");
    },
    nowMs: NOW_MS + 4_000,
  });
  assert.equal(reconNetworkErr.status, "ambiguous");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);

  // 4. Verified settlement clears marker & unlocks
  const settledInvoice = makePublicUsdtInvoice({
    status: "paid",
    tx_hash: EXEC_TX_HASH,
    paid_at: "2026-11-28T12:01:00.000Z",
  });
  const reconSettled = await reconcilePendingBrowserWalletPayment({
    record: afterSubmit[0],
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 200,
      body: { verified: true, invoice: settledInvoice },
    }),
    nowMs: NOW_MS + 5_000,
  });
  assert.equal(reconSettled.status, "settled");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), false);
});

test("Batch 4K #2: Browser Wallet timeout / lost response retains marker and recovers only via verified settlement or authoritative revert", async () => {
  resetSessionExecutionGuardsForTests();
  const storage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();
  const celoInvoice = makePublicCeloInvoice();

  // Simulate wallet response lost / timed out (NEVER a confirmed revert!)
  const timedOut = await executeBrowserWalletPayment({
    invoice: celoInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    verifyBackendBeforeExecute: true,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: celoInvoice }),
    nowMs: NOW_MS,
    submitTransaction: async () => {
      throw new Error("Wallet request timed out");
    },
  });

  assert.equal(timedOut.ok, true);
  if (!timedOut.ok || timedOut.outcome !== "ambiguous") return;
  assert.equal(timedOut.record.state, "ambiguous");
  assert.equal(timedOut.record.txHash, undefined);
  assert.equal(hasModulePendingInvoiceLock(celoInvoice.public_id), true);
  assert.equal(
    findAnyUnresolvedBrowserWalletPayments(storage, celoInvoice.public_id).length,
    1
  );

  // Reconciling without txHash while backend says still pending MUST stay ambiguous & locked
  const reconNoHash = await reconcilePendingBrowserWalletPayment({
    record: timedOut.record,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: celoInvoice }),
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(reconNoHash.status, "ambiguous");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, celoInvoice.public_id), true);

  // Supplying an unlinked manual txHashOverride for a lost-response attempt MUST NOT overwrite
  // record.txHash or unlock on generic 400 OR even TX_REVERTED!
  const reconGeneric400 = await reconcilePendingBrowserWalletPayment({
    record: timedOut.record,
    txHashOverride: REVERT_TX_HASH,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: celoInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 400,
      body: { error: "Invalid request" },
    }),
    nowMs: NOW_MS + 3_000,
  });
  assert.equal(reconGeneric400.status, "ambiguous");
  assert.equal(
    findAnyUnresolvedBrowserWalletPayments(storage, celoInvoice.public_id)[0]?.txHash,
    undefined
  );

  // Even if the unlinked manual hash returns TX_REVERTED, lost-response lock MUST remain intact!
  const reconUnlinkedRevert = await reconcilePendingBrowserWalletPayment({
    record: timedOut.record,
    txHashOverride: REVERT_TX_HASH,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: celoInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 400,
      body: { code: "TX_REVERTED", error: "Transaction reverted on-chain" },
    }),
    nowMs: NOW_MS + 4_000,
  });
  assert.equal(reconUnlinkedRevert.status, "ambiguous");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, celoInvoice.public_id), true);

  // Lost-response recovery succeeds when backend invoice is authoritatively paid!
  const reconAlreadyPaid = await reconcilePendingBrowserWalletPayment({
    record: timedOut.record,
    storage,
    checkBackendInvoiceStatus: async () => ({
      ok: true,
      invoice: makePublicCeloInvoice({ status: "paid", tx_hash: EXEC_TX_HASH }),
    }),
    nowMs: NOW_MS + 12_000,
  });
  assert.equal(reconAlreadyPaid.status, "already_settled");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, celoInvoice.public_id), false);

  // When a Browser Wallet txHash WAS recorded directly from wallet return, authoritative TX_REVERTED unlocks!
  const submittedForRevert = await executeBrowserWalletPayment({
    invoice: celoInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 15_000,
    submitTransaction: async () => REVERT_TX_HASH,
  });
  assert.equal(submittedForRevert.ok, true);
  if (!submittedForRevert.ok || submittedForRevert.outcome !== "submitted") return;

  const reconAuthoritativeRevert = await reconcilePendingBrowserWalletPayment({
    record: submittedForRevert.record,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: celoInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 400,
      body: { code: "TX_REVERTED", error: "Transaction reverted on-chain" },
    }),
    nowMs: NOW_MS + 16_000,
  });
  assert.equal(reconAuthoritativeRevert.status, "reverted_no_transfer");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, celoInvoice.public_id), false);

  // Explicit EIP-1193 user rejection (code 4001) before broadcast clears marker cleanly
  const userRejected = await executeBrowserWalletPayment({
    invoice: celoInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 20_000,
    submitTransaction: async () => {
      const err = new Error("User rejected the request.");
      err.code = 4001;
      throw err;
    },
  });
  assert.equal(userRejected.ok, false);
  if (!userRejected.ok) assert.equal(userRejected.code, "USER_REJECTED");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, celoInvoice.public_id), false);
});

test("Batch 4K #3: Cross-method & cross-wallet blocking — Browser Wallet pending blocks Altana, Altana pending blocks Browser Wallet, different wallets & tabs share one invoice lock", async () => {
  resetSessionExecutionGuardsForTests();
  const storage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();
  const adminA = createPrivateKeySigner();
  const adminB = createPrivateKeySigner();
  const walletA = { address: CUSTOMER_WALLET };
  const walletB = { address: SECOND_WALLET };
  const usdtInvoice = makePublicUsdtInvoice();
  const feeQuote = makeValidCeloFeeQuote("USDT", NOW_MS);
  const { client, calls } = makeFakeAltanaClient({
    async execute(opts) {
      calls.execute.push(opts);
      return { callsId: PENDING_CALLS_ID, status: "PENDING" };
    },
  });

  // Pre-grant an Altana session BEFORE Browser Wallet submits (simulates Tab 1 having an active session)
  const preGranted = await grantTapYetiPaymentSession({
    client,
    wallet: walletA,
    signer: adminA,
    invoice: usdtInvoice,
    feeQuote,
    storage,
    nowMs: NOW_MS,
  });
  assert.equal(preGranted.ok, true);
  if (!preGranted.ok) return;

  // A. Browser Wallet submits from Wallet A -> blocks Altana grant (Wallet B), Altana execute (Wallet A, fresh tab), AND Browser Wallet (Wallet B, fresh tab)!
  const bwSubmitted = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 1_000,
    submitTransaction: async () => EXEC_TX_HASH,
  });
  assert.equal(bwSubmitted.ok, true);
  if (!bwSubmitted.ok || bwSubmitted.outcome !== "submitted") return;

  // Altana prepareTapYetiSessionGrant blocked
  const prepBlocked = prepareTapYetiSessionGrant({
    invoice: usdtInvoice,
    feeQuote,
    blockingBrowserWalletPayments: findAnyUnresolvedBrowserWalletPayments(
      storage,
      usdtInvoice.public_id
    ),
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(prepBlocked.ok, false);
  if (!prepBlocked.ok) assert.equal(prepBlocked.code, "PENDING_EXECUTION_EXISTS");

  // Altana grantTapYetiPaymentSession blocked from Wallet B in fresh tab
  resetSessionExecutionGuardsForTests();
  const altanaGrantBlocked = await grantTapYetiPaymentSession({
    client,
    wallet: walletB,
    signer: adminB,
    invoice: usdtInvoice,
    feeQuote,
    storage,
    nowMs: NOW_MS + 3_000,
  });
  assert.equal(altanaGrantBlocked.ok, false);
  if (!altanaGrantBlocked.ok) {
    assert.equal(altanaGrantBlocked.code, "PENDING_EXECUTION_EXISTS");
  }

  // Altana executeTapYetiSessionPayment blocked for already-granted session in fresh tab
  const altanaExecBlocked = await executeTapYetiSessionPayment({
    client,
    sessionRecord: preGranted.value,
    invoice: usdtInvoice,
    storage,
    webLocks,
    nowMs: NOW_MS + 4_000,
  });
  assert.equal(altanaExecBlocked.ok, false);
  if (!altanaExecBlocked.ok) {
    assert.equal(altanaExecBlocked.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(calls.execute.length, 0);

  // Second Browser Wallet (Wallet B) in fresh tab blocked BEFORE submitTransaction
  let walletBSubmitCalled = false;
  const bwWalletBBlocked = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: SECOND_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 5_000,
    submitTransaction: async () => {
      walletBSubmitCalled = true;
      return EXEC_TX_HASH;
    },
  });
  assert.equal(bwWalletBBlocked.ok, false);
  if (!bwWalletBBlocked.ok) {
    assert.equal(bwWalletBBlocked.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(walletBSubmitCalled, false);

  // Clean up Browser Wallet marker via verified revert so we can test reverse direction
  finalizeBrowserWalletAfterBackendVerification({
    walletAddress: CUSTOMER_WALLET,
    invoicePublicId: usdtInvoice.public_id,
    attemptId: bwSubmitted.record.attemptId,
    outcome: "reverted_no_transfer",
    storage,
  });

  // B. Altana pending blocks Browser Wallet (same tab AND fresh tab AND different wallet)
  const altanaExec = await executeTapYetiSessionPayment({
    client,
    sessionRecord: preGranted.value,
    invoice: usdtInvoice,
    storage,
    webLocks,
    nowMs: NOW_MS + 6_000,
  });
  assert.equal(altanaExec.ok, true);
  assert.equal(calls.execute.length, 1);

  let bwAfterAltanaCalled = false;
  const bwBlockedSameTab = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: SECOND_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 7_000,
    submitTransaction: async () => {
      bwAfterAltanaCalled = true;
      return EXEC_TX_HASH;
    },
  });
  assert.equal(bwBlockedSameTab.ok, false);
  if (!bwBlockedSameTab.ok) {
    assert.equal(bwBlockedSameTab.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(bwAfterAltanaCalled, false);

  // Fresh tab (cleared module memory, only shared localStorage) still blocks Browser Wallet
  resetSessionExecutionGuardsForTests();
  const bwBlockedFreshTab = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 8_000,
    submitTransaction: async () => {
      bwAfterAltanaCalled = true;
      return EXEC_TX_HASH;
    },
  });
  assert.equal(bwBlockedFreshTab.ok, false);
  if (!bwBlockedFreshTab.ok) {
    assert.equal(bwBlockedFreshTab.code, "PENDING_EXECUTION_EXISTS");
  }
  assert.equal(bwAfterAltanaCalled, false);
});

test("Batch 4K #4: Web Locks granted, busy, unavailable, thrown callback, lock release, and localStorage / sessionStorage-only fail-closed", async () => {
  resetSessionExecutionGuardsForTests();
  const usdtInvoice = makePublicUsdtInvoice();
  const storage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();

  // 1. Web Locks granted + automatic release after callback completion
  const first = await withCrossTabInvoiceLock({
    invoicePublicId: usdtInvoice.public_id,
    storage,
    webLocks,
    run: async () => "ok-1",
  });
  assert.deepEqual(first, { acquired: true, value: "ok-1" });
  assert.equal(webLocks.held.size, 0);

  const secondAfterRelease = await withCrossTabInvoiceLock({
    invoicePublicId: usdtInvoice.public_id,
    storage,
    webLocks,
    run: async () => "ok-2",
  });
  assert.deepEqual(secondAfterRelease, { acquired: true, value: "ok-2" });

  // 2. Web Locks busy (concurrent second caller while first holds lock)
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let notifyEntered;
  const entered = new Promise((resolve) => {
    notifyEntered = resolve;
  });
  const holdingPromise = withCrossTabInvoiceLock({
    invoicePublicId: usdtInvoice.public_id,
    storage,
    webLocks,
    run: async () => {
      notifyEntered();
      await firstStarted;
      return "held-done";
    },
  });
  await entered;

  let busyCallbackRan = false;
  const busyRes = await withCrossTabInvoiceLock({
    invoicePublicId: usdtInvoice.public_id,
    storage,
    webLocks,
    run: async () => {
      busyCallbackRan = true;
      return "should-not-run";
    },
  });
  assert.deepEqual(busyRes, { acquired: false, reason: "busy" });
  assert.equal(busyCallbackRan, false);

  releaseFirst();
  assert.deepEqual(await holdingPromise, { acquired: true, value: "held-done" });
  assert.equal(webLocks.held.size, 0);

  // 3. Web Locks unavailable (null OR SecurityError before callback) -> fails closed
  let ranWhenNull = false;
  assert.deepEqual(
    await withCrossTabInvoiceLock({
      invoicePublicId: usdtInvoice.public_id,
      storage,
      webLocks: null,
      run: async () => {
        ranWhenNull = true;
        return "x";
      },
    }),
    { acquired: false, reason: "unavailable" }
  );
  assert.equal(ranWhenNull, false);

  const throwingWebLocks = {
    async request() {
      throw new Error("SecurityError: Locks unavailable in opaque origin");
    },
  };
  assert.deepEqual(
    await withCrossTabInvoiceLock({
      invoicePublicId: usdtInvoice.public_id,
      storage,
      webLocks: throwingWebLocks,
      run: async () => "x",
    }),
    { acquired: false, reason: "unavailable" }
  );

  // 4. Thrown callback propagates error AND releases Web Lock!
  await assert.rejects(
    withCrossTabInvoiceLock({
      invoicePublicId: usdtInvoice.public_id,
      storage,
      webLocks,
      run: async () => {
        throw new Error("boom inside callback");
      },
    }),
    /boom inside callback/
  );
  assert.equal(webLocks.held.size, 0);
  assert.deepEqual(
    await withCrossTabInvoiceLock({
      invoicePublicId: usdtInvoice.public_id,
      storage,
      webLocks,
      run: async () => "reacquired-after-throw",
    }),
    { acquired: true, value: "reacquired-after-throw" }
  );

  // 5. localStorage unavailable & sessionStorage-only environments MUST fail closed!
  const sessionOnlyWindow = {
    localStorage: null,
    sessionStorage: makeMemoryStorage(),
  };
  assert.equal(getSafeSharedSessionStorage(sessionOnlyWindow), null);

  const throwingLocalWindow = {
    get localStorage() {
      throw new Error("SecurityError");
    },
    sessionStorage: makeMemoryStorage(),
  };
  assert.equal(getSafeSharedSessionStorage(throwingLocalWindow), null);

  const workingLocalWindow = {
    localStorage: storage,
    sessionStorage: makeMemoryStorage(),
  };
  assert.equal(getSafeSharedSessionStorage(workingLocalWindow), storage);

  // Browser Wallet & Altana both fail closed BEFORE submission when localStorage OR Web Locks is unavailable
  let bwCalled = false;
  const bwNoLocalStorage = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage: getSafeSharedSessionStorage(sessionOnlyWindow),
    webLocks,
    nowMs: NOW_MS,
    submitTransaction: async () => {
      bwCalled = true;
      return EXEC_TX_HASH;
    },
  });
  assert.equal(bwNoLocalStorage.ok, false);
  if (!bwNoLocalStorage.ok) assert.equal(bwNoLocalStorage.code, "STORAGE_UNAVAILABLE");
  assert.equal(bwCalled, false);

  const bwNoWebLocks = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks: null,
    nowMs: NOW_MS,
    submitTransaction: async () => {
      bwCalled = true;
      return EXEC_TX_HASH;
    },
  });
  assert.equal(bwNoWebLocks.ok, false);
  if (!bwNoWebLocks.ok) assert.equal(bwNoWebLocks.code, "STORAGE_UNAVAILABLE");
  assert.equal(bwCalled, false);

  const { client, calls } = makeFakeAltanaClient();
  const admin = createPrivateKeySigner();
  const granted = await grantTapYetiPaymentSession({
    client,
    wallet: { address: CUSTOMER_WALLET },
    signer: admin,
    invoice: usdtInvoice,
    feeQuote: makeValidCeloFeeQuote("USDT", NOW_MS),
    storage,
    nowMs: NOW_MS,
  });
  assert.equal(granted.ok, true);
  if (!granted.ok) return;

  const altanaNoWebLocks = await executeTapYetiSessionPayment({
    client,
    sessionRecord: granted.value,
    invoice: usdtInvoice,
    storage,
    webLocks: null,
    nowMs: NOW_MS + 1_000,
  });
  assert.equal(altanaNoWebLocks.ok, false);
  if (!altanaNoWebLocks.ok) assert.equal(altanaNoWebLocks.code, "STORAGE_UNAVAILABLE");
  assert.equal(calls.execute.length, 0);

  const altanaNoStorage = await executeTapYetiSessionPayment({
    client,
    sessionRecord: granted.value,
    invoice: usdtInvoice,
    storage: getSafeSharedSessionStorage(sessionOnlyWindow),
    webLocks,
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(altanaNoStorage.ok, false);
  if (!altanaNoStorage.ok) assert.equal(altanaNoStorage.code, "STORAGE_UNAVAILABLE");
  assert.equal(calls.execute.length, 0);
});

test("Batch 4K #5: USD₮ AMOUNT_MISMATCH stays ambiguous and preserves invoice locks while genuine TX_REVERTED still unlocks", async () => {
  resetSessionExecutionGuardsForTests();
  const usdtInvoiceForVerify = {
    public_id: "inv_1234567890abcdef1234567890abcdef",
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "USDT",
    token_address: CELO_MAINNET_USDT_ADDRESS,
    recipient_wallet_address: MERCHANT,
    amount_atomic_text: "12500000",
    status: "pending",
    created_at: INVOICE_CREATED_ISO,
    expires_at: INVOICE_EXPIRES_ISO,
  };

  // Real verifyOnchainPaymentEvidence with a USD₮ Transfer to MERCHANT for wrong amount (12.49 USD₮ instead of 12.50 USD₮)
  const wrongAmountTopics = encodeEventTopics({
    abi: ERC20_PAYMENT_ABI,
    eventName: "Transfer",
    args: { from: CUSTOMER_WALLET, to: MERCHANT },
  });
  const wrongAmountData = encodeAbiParameters(
    [{ type: "uint256" }],
    [BigInt("12490000")]
  );
  const amountMismatch = verifyOnchainPaymentEvidence({
    invoice: usdtInvoiceForVerify,
    expectedTxHash: EXEC_TX_HASH,
    tx: {
      hash: EXEC_TX_HASH,
      from: CUSTOMER_WALLET,
      to: CELO_MAINNET_USDT_ADDRESS,
      value: BigInt(0),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: {
      status: "success",
      blockNumber: BigInt(30_000_000),
      logs: [
        {
          address: CELO_MAINNET_USDT_ADDRESS,
          topics: wrongAmountTopics,
          data: wrongAmountData,
        },
      ],
    },
    blockTimestampMs: NOW_MS + 10_000,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS + 12_000,
  });

  assert.equal(amountMismatch.ok, false);
  if (!amountMismatch.ok) {
    assert.equal(amountMismatch.httpStatus, 400);
    assert.equal(amountMismatch.code, "AMOUNT_MISMATCH");
    // MUST classify as `ambiguous`, NEVER `reverted_no_transfer`!
    assert.equal(
      classifyBackendVerifyResponse({
        httpStatus: amountMismatch.httpStatus,
        body: { error: amountMismatch.error, code: amountMismatch.code },
        assetSymbol: "USDT",
      }),
      "ambiguous"
    );
  }

  // Verify Browser Wallet reconciliation preserves lock on USD₮ AMOUNT_MISMATCH!
  const storage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();
  const usdtInvoice = makePublicUsdtInvoice();
  const submitted = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS,
    submitTransaction: async () => EXEC_TX_HASH,
  });
  assert.equal(submitted.ok, true);
  if (!submitted.ok || submitted.outcome !== "submitted") return;

  const reconMismatch = await reconcilePendingBrowserWalletPayment({
    record: submitted.record,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 400,
      body: {
        code: "AMOUNT_MISMATCH",
        error: "The verified USD₮ transfer amount to the merchant does not match the exact invoice amount.",
      },
    }),
    nowMs: NOW_MS + 3_000,
  });
  assert.equal(reconMismatch.status, "ambiguous");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);
  assert.equal(hasModulePendingInvoiceLock(usdtInvoice.public_id), true);
});

// ============================================================================
// Batch 4L: Independent Audit Remediation — Behavioural Regression Tests
// ============================================================================

test("Batch 4L HIGH-1: Corrupt JSON, non-array payloads, invalid records, and storage read failures fail closed across BOTH Altana and Browser Wallet without overwriting corrupt data", async () => {
  resetSessionExecutionGuardsForTests();
  const usdtInvoice = makePublicUsdtInvoice();
  const feeQuote = makeValidCeloFeeQuote("USDT", NOW_MS);
  const admin = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const webLocks = makeInMemoryWebLocks();
  const { client, calls } = makeFakeAltanaClient();

  // Pre-grant a valid Altana session in a clean store so we can test executeTapYetiSessionPayment against corrupt storage
  const cleanStorage = makeMemoryStorage();
  const granted = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: admin,
    invoice: usdtInvoice,
    feeQuote,
    storage: cleanStorage,
    nowMs: NOW_MS,
  });
  assert.equal(granted.ok, true);
  if (!granted.ok) return;

  const corruptCases = [
    {
      label: "corrupt JSON in Altana key",
      key: TAPYETI_ALTANA_SESSION_STORAGE_KEY,
      raw: "{not-valid-json",
    },
    {
      label: "non-array JSON in Altana key",
      key: TAPYETI_ALTANA_SESSION_STORAGE_KEY,
      raw: JSON.stringify({ unexpected: true }),
    },
    {
      label: "invalid record inside Altana array",
      key: TAPYETI_ALTANA_SESSION_STORAGE_KEY,
      raw: JSON.stringify([{ version: 1, invoicePublicId: usdtInvoice.public_id, corrupted: true }]),
    },
    {
      label: "corrupt JSON in Browser Wallet key",
      key: TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
      raw: "[{\"broken\":",
    },
    {
      label: "non-array JSON in Browser Wallet key",
      key: TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
      raw: JSON.stringify("corrupted-string"),
    },
    {
      label: "invalid record inside Browser Wallet array",
      key: TAPYETI_BROWSER_WALLET_PENDING_STORAGE_KEY,
      raw: JSON.stringify([{ version: 1, attemptId: "bw_bad", privateKey: "0x123" }]),
    },
  ];

  for (const tc of corruptCases) {
    resetSessionExecutionGuardsForTests();
    const s = makeMemoryStorage();
    s.setItem(tc.key, tc.raw);

    // 1. Direct integrity check and hasAnyUnresolvedInvoiceExecution MUST fail closed!
    assert.equal(checkPaymentStorageIntegrity(s).ok, false, tc.label);
    assert.equal(
      hasAnyUnresolvedInvoiceExecution(s, usdtInvoice.public_id),
      true,
      `hasAnyUnresolvedInvoiceExecution must fail closed for: ${tc.label}`
    );

    // 2. Browser Wallet execution MUST fail closed BEFORE submitTransaction and preserve corrupt raw value!
    let bwSubmitted = false;
    const bwRes = await executeBrowserWalletPayment({
      invoice: usdtInvoice,
      walletAddress: CUSTOMER_WALLET,
      storage: s,
      webLocks,
      nowMs: NOW_MS + 1_000,
      submitTransaction: async () => {
        bwSubmitted = true;
        return EXEC_TX_HASH;
      },
    });
    assert.equal(bwRes.ok, false, tc.label);
    if (!bwRes.ok) assert.equal(bwRes.code, "STORAGE_UNAVAILABLE", tc.label);
    assert.equal(bwSubmitted, false, tc.label);
    assert.equal(s.getItem(tc.key), tc.raw, `Corrupt storage must not be overwritten: ${tc.label}`);

    // 3. Altana grant MUST fail closed BEFORE client.grantSession!
    const grantsBefore = calls.grantSession.length;
    const grantRes = await grantTapYetiPaymentSession({
      client,
      wallet,
      signer: admin,
      invoice: usdtInvoice,
      feeQuote,
      storage: s,
      nowMs: NOW_MS + 2_000,
    });
    assert.equal(grantRes.ok, false, tc.label);
    if (!grantRes.ok) assert.equal(grantRes.code, "STORAGE_UNAVAILABLE", tc.label);
    assert.equal(calls.grantSession.length, grantsBefore, tc.label);

    // 4. Altana execute MUST fail closed BEFORE client.execute and preserve corrupt raw value!
    const execsBefore = calls.execute.length;
    const execRes = await executeTapYetiSessionPayment({
      client,
      sessionRecord: granted.value,
      invoice: usdtInvoice,
      storage: s,
      webLocks,
      nowMs: NOW_MS + 3_000,
    });
    assert.equal(execRes.ok, false, tc.label);
    if (!execRes.ok) assert.equal(execRes.code, "STORAGE_UNAVAILABLE", tc.label);
    assert.equal(calls.execute.length, execsBefore, tc.label);
    assert.equal(s.getItem(tc.key), tc.raw, `Corrupt storage must not be overwritten on Altana exec: ${tc.label}`);
  }

  // 5. Storage read failure (getItem throws for payment keys while probe succeeds) fails closed!
  const readThrowingStorage = {
    getItem(k) {
      if (k === "__tapyeti_storage_probe__") return "1";
      throw new Error("DOMException: Storage read denied");
    },
    setItem() {},
    removeItem() {},
  };
  assert.equal(readAllValidatedStoredSessions(readThrowingStorage).ok, false);
  assert.equal(readAllValidatedBrowserWalletPending(readThrowingStorage).ok, false);
  assert.equal(hasAnyUnresolvedInvoiceExecution(readThrowingStorage, usdtInvoice.public_id), true);
  const bwReadErr = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage: readThrowingStorage,
    webLocks,
    nowMs: NOW_MS + 4_000,
    submitTransaction: async () => EXEC_TX_HASH,
  });
  assert.equal(bwReadErr.ok, false);
  if (!bwReadErr.ok) assert.equal(bwReadErr.code, "STORAGE_UNAVAILABLE");

  // 6. Inaccessible (`null`) storage fails closed across hasAnyUnresolvedInvoiceExecution and Altana grant!
  resetSessionExecutionGuardsForTests();
  assert.equal(checkPaymentStorageIntegrity(null).ok, false);
  assert.equal(hasAnyUnresolvedInvoiceExecution(null, usdtInvoice.public_id), true);
  const grantsBeforeNull = calls.grantSession.length;
  const grantNullStorage = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: admin,
    invoice: usdtInvoice,
    feeQuote,
    storage: null,
    nowMs: NOW_MS + 5_000,
  });
  assert.equal(grantNullStorage.ok, false);
  if (!grantNullStorage.ok) assert.equal(grantNullStorage.code, "STORAGE_UNAVAILABLE");
  assert.equal(calls.grantSession.length, grantsBeforeNull);
});

test("Batch 4L HIGH-2 + MEDIUM-1: Mismatched manual txHash never unlocks known pending tx, lost-response attempt never unlocks from unlinked hash, and RECIPIENT_MISMATCH is restricted to verified Altana bundles", async () => {
  resetSessionExecutionGuardsForTests();
  const storage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();
  const usdtInvoice = makePublicUsdtInvoice();

  // 1. Known submitted Browser Wallet txHash (EXEC_TX_HASH) -> mismatched txHashOverride (REVERT_TX_HASH) MUST NOT unlock!
  const submitted = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS,
    submitTransaction: async () => EXEC_TX_HASH,
  });
  assert.equal(submitted.ok, true);
  if (!submitted.ok || submitted.outcome !== "submitted") return;

  let verifyCalled = false;
  const mismatchedRecon = await reconcilePendingBrowserWalletPayment({
    record: submitted.record,
    txHashOverride: REVERT_TX_HASH,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => {
      verifyCalled = true;
      return { httpStatus: 400, body: { code: "TX_REVERTED", error: "Reverted" } };
    },
    nowMs: NOW_MS + 2_000,
  });
  assert.equal(mismatchedRecon.status, "ambiguous");
  assert.equal(verifyCalled, false);
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);
  assert.equal(
    findAnyUnresolvedBrowserWalletPayments(storage, usdtInvoice.public_id)[0]?.txHash,
    EXEC_TX_HASH
  );

  // 2. Browser Wallet USD₮ RECIPIENT_MISMATCH on exact recorded txHash MUST stay ambiguous (MEDIUM-1)!
  const bwRecipientMismatch = await reconcilePendingBrowserWalletPayment({
    record: submitted.record,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 400,
      body: {
        code: "RECIPIENT_MISMATCH",
        error: "No verified Celo Mainnet USD₮ Transfer event to the merchant's address was found in this transaction.",
      },
    }),
    nowMs: NOW_MS + 3_000,
  });
  assert.equal(bwRecipientMismatch.status, "ambiguous");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);

  // 3. Authoritative TX_REVERTED on exact recorded Browser Wallet txHash DOES unlock!
  const bwExactRevert = await reconcilePendingBrowserWalletPayment({
    record: submitted.record,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 400,
      body: { code: "TX_REVERTED", error: "Transaction reverted on-chain" },
    }),
    nowMs: NOW_MS + 4_000,
  });
  assert.equal(bwExactRevert.status, "reverted_no_transfer");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), false);

  // 4. Lost-response Browser Wallet attempt (no txHash) MUST NOT unlock from an unrelated reverted OR RECIPIENT_MISMATCH hash!
  const lost = await executeBrowserWalletPayment({
    invoice: usdtInvoice,
    walletAddress: CUSTOMER_WALLET,
    storage,
    webLocks,
    nowMs: NOW_MS + 5_000,
    submitTransaction: async () => {
      throw new Error("Wallet closed before responding");
    },
  });
  assert.equal(lost.ok, true);
  if (!lost.ok || lost.outcome !== "ambiguous") return;

  for (const code of ["TX_REVERTED", "RECIPIENT_MISMATCH", "AMOUNT_MISMATCH"]) {
    const res = await reconcilePendingBrowserWalletPayment({
      record: lost.record,
      txHashOverride: REVERT_TX_HASH,
      storage,
      checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
      verifyBackendTx: async () => ({
        httpStatus: 400,
        body: { code, error: `Backend returned ${code}` },
      }),
      nowMs: NOW_MS + 6_000,
    });
    assert.equal(res.status, "ambiguous", `Lost-response attempt must stay locked on unlinked ${code}`);
    assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), true);
  }

  // 5. Lost-response attempt DOES unlock when backend authoritatively settles via verified tx!
  const settledLost = await reconcilePendingBrowserWalletPayment({
    record: lost.record,
    txHashOverride: EXEC_TX_HASH,
    storage,
    checkBackendInvoiceStatus: async () => ({ ok: true, invoice: usdtInvoice }),
    verifyBackendTx: async () => ({
      httpStatus: 200,
      body: {
        verified: true,
        invoice: makePublicUsdtInvoice({ status: "paid", tx_hash: EXEC_TX_HASH }),
      },
    }),
    nowMs: NOW_MS + 7_000,
  });
  assert.equal(settledLost.status, "settled");
  assert.equal(hasAnyUnresolvedInvoiceExecution(storage, usdtInvoice.public_id), false);

  // 6. UI handleManualVerify does NOT fall back to pendingBrowserWalletPayments[0] or !item.txHash
  const uiSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/components/checkout/pay-checkout-client.tsx"),
    "utf8"
  );
  assert.doesNotMatch(uiSrc, /\?\?\s*pendingBrowserWalletPayments\[0\]/);
  assert.match(uiSrc, /verifiedAltanaBundleTx:\s*Boolean\(altanaCtx\)/);
});

test("Batch 4L MEDIUM-2: More than 10 unresolved records NEVER cause silent eviction; capacity exhaustion refuses new submissions and preserves all existing markers", async () => {
  resetSessionExecutionGuardsForTests();
  const bwStorage = makeMemoryStorage();
  const webLocks = makeInMemoryWebLocks();

  // 1. Fill Browser Wallet storage with 10 distinct unresolved invoices
  const invoiceIds = [];
  for (let i = 0; i < 10; i++) {
    const inv = makePublicUsdtInvoice({
      public_id: `inv_${String(i).padStart(32, "b")}`,
    });
    invoiceIds.push(inv.public_id);
    const res = await executeBrowserWalletPayment({
      invoice: inv,
      walletAddress: CUSTOMER_WALLET,
      storage: bwStorage,
      webLocks,
      nowMs: NOW_MS + i * 1_000,
      submitTransaction: async () => EXEC_TX_HASH,
    });
    assert.equal(res.ok, true);
  }

  const before11th = readAllValidatedBrowserWalletPending(bwStorage);
  assert.equal(before11th.ok, true);
  if (before11th.ok) assert.equal(before11th.records.length, 10);

  // 2. 11th Browser Wallet submission MUST be refused with STORAGE_UNAVAILABLE BEFORE submitTransaction,
  //    and ALL 10 existing unresolved markers MUST remain intact!
  let eleventhSubmitted = false;
  const inv11 = makePublicUsdtInvoice({
    public_id: `inv_${"10".padStart(32, "b")}`,
  });
  const bw11 = await executeBrowserWalletPayment({
    invoice: inv11,
    walletAddress: CUSTOMER_WALLET,
    storage: bwStorage,
    webLocks,
    nowMs: NOW_MS + 20_000,
    submitTransaction: async () => {
      eleventhSubmitted = true;
      return EXEC_TX_HASH;
    },
  });
  assert.equal(bw11.ok, false);
  if (!bw11.ok) assert.equal(bw11.code, "STORAGE_UNAVAILABLE");
  assert.equal(eleventhSubmitted, false);

  const after11th = readAllValidatedBrowserWalletPending(bwStorage);
  assert.equal(after11th.ok, true);
  if (after11th.ok) {
    assert.equal(after11th.records.length, 10);
    for (const id of invoiceIds) {
      assert.equal(
        after11th.records.some((r) => r.invoicePublicId === id),
        true,
        `Existing unresolved Browser Wallet marker ${id} must never be evicted`
      );
    }
  }

  // Direct saveBrowserWalletPendingPayment also reports capacity_exceeded without evicting
  const directBwOverflow = saveBrowserWalletPendingPayment(bwStorage, {
    version: 1,
    attemptId: "bw_overflow_test",
    walletAddress: CUSTOMER_WALLET,
    chainId: CELO_MAINNET_CHAIN_ID,
    invoicePublicId: inv11.public_id,
    merchantName: inv11.merchant_name,
    recipientAddress: MERCHANT,
    assetSymbol: "USDT",
    tokenAddress: CELO_MAINNET_USDT_ADDRESS,
    amountAtomic: inv11.amount_atomic,
    amountDisplay: inv11.amount_display,
    state: "pending_submission",
    startedAtSec: NOW_SEC,
    updatedAtSec: NOW_SEC,
  });
  assert.equal(directBwOverflow.persisted, false);
  assert.equal(directBwOverflow.reason, "capacity_exceeded");

  // 3. Fill Altana storage with 10 unresolved sessions -> 11th grant & execute MUST fail closed and evict ZERO records!
  resetSessionExecutionGuardsForTests();
  const altanaStorage = makeMemoryStorage();
  const admin = createPrivateKeySigner();
  const wallet = { address: CUSTOMER_WALLET };
  const { client, calls } = makeFakeAltanaClient({
    async execute(opts) {
      calls.execute.push(opts);
      return { callsId: PENDING_CALLS_ID, status: "PENDING" };
    },
  });

  const altanaInvoiceIds = [];
  for (let i = 0; i < 10; i++) {
    const inv = makePublicUsdtInvoice({
      public_id: `inv_${String(i).padStart(32, "c")}`,
    });
    altanaInvoiceIds.push(inv.public_id);
    const g = await grantTapYetiPaymentSession({
      client,
      wallet,
      signer: admin,
      invoice: inv,
      feeQuote: makeValidCeloFeeQuote("USDT", NOW_MS + i * 1_000),
      storage: altanaStorage,
      nowMs: NOW_MS + i * 1_000,
    });
    assert.equal(g.ok, true);
    if (!g.ok) return;
    const e = await executeTapYetiSessionPayment({
      client,
      sessionRecord: g.value,
      invoice: inv,
      storage: altanaStorage,
      webLocks,
      nowMs: NOW_MS + i * 1_000 + 500,
    });
    assert.equal(e.ok, true);
  }

  // 11th Altana grant refused before calling client.grantSession
  const invAltana11 = makePublicUsdtInvoice({
    public_id: `inv_${"10".padStart(32, "c")}`,
  });
  const grantsBefore = calls.grantSession.length;
  const g11 = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: admin,
    invoice: invAltana11,
    feeQuote: makeValidCeloFeeQuote("USDT", NOW_MS + 30_000),
    storage: altanaStorage,
    nowMs: NOW_MS + 30_000,
  });
  assert.equal(g11.ok, false);
  if (!g11.ok) assert.equal(g11.code, "STORAGE_UNAVAILABLE");
  assert.equal(calls.grantSession.length, grantsBefore);

  // Even a pre-granted 11th session cannot execute when Altana unresolved capacity is full!
  const g11Isolated = await grantTapYetiPaymentSession({
    client,
    wallet,
    signer: admin,
    invoice: invAltana11,
    feeQuote: makeValidCeloFeeQuote("USDT", NOW_MS + 31_000),
    storage: makeMemoryStorage(),
    nowMs: NOW_MS + 31_000,
  });
  assert.equal(g11Isolated.ok, true);
  if (!g11Isolated.ok) return;

  const execsBefore = calls.execute.length;
  const e11 = await executeTapYetiSessionPayment({
    client,
    sessionRecord: g11Isolated.value,
    invoice: invAltana11,
    storage: altanaStorage,
    webLocks,
    nowMs: NOW_MS + 32_000,
  });
  assert.equal(e11.ok, false);
  if (!e11.ok) assert.equal(e11.code, "STORAGE_UNAVAILABLE");
  assert.equal(calls.execute.length, execsBefore);

  // Direct saveSecretFreeSessionMetadata also reports capacity_exceeded for both active & unresolved 11th records
  const directAltanaActiveOverflow = saveSecretFreeSessionMetadata(
    altanaStorage,
    g11Isolated.value,
    NOW_MS + 33_000
  );
  assert.equal(directAltanaActiveOverflow.persisted, false);
  assert.equal(directAltanaActiveOverflow.reason, "capacity_exceeded");
  const directAltanaPendingOverflow = saveSecretFreeSessionMetadata(
    altanaStorage,
    { ...g11Isolated.value, status: "pending_confirmation", pendingCallsId: PENDING_CALLS_ID },
    NOW_MS + 34_000
  );
  assert.equal(directAltanaPendingOverflow.persisted, false);
  assert.equal(directAltanaPendingOverflow.reason, "capacity_exceeded");

  // Verify ALL 10 unresolved Altana records are still present!
  const altanaAfter = readAllValidatedStoredSessions(altanaStorage);
  assert.equal(altanaAfter.ok, true);
  if (altanaAfter.ok) {
    assert.equal(altanaAfter.records.length, 10);
    for (const id of altanaInvoiceIds) {
      assert.equal(
        altanaAfter.records.some((r) => r.invoicePublicId === id),
        true,
        `Existing unresolved Altana marker ${id} must never be evicted`
      );
    }
  }
});
