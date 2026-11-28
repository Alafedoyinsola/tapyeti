import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
} from "viem";
import {
  fromDataSuffix,
  toDataSuffix,
  withAttribution,
} from "@celo/attribution-tags";
import {
  NATIVE_TOKEN,
  attributionTag,
} from "@altananetwork/sdk";
import {
  TAPYETI_ALTANA_APP_CODES,
  TAPYETI_ATTRIBUTION_DATA_SUFFIX,
  TAPYETI_EVENT_ATTRIBUTION_TAG,
  tapYetiWalletAttribution,
} from "../src/lib/celo/attribution.ts";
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
  TAPYETI_ALTANA_APP_CODE,
  TAPYETI_ERC8004_REGISTRY,
  buildTapYetiAgentIdentityRecord,
  buildTapYetiPaymentSessionPermissions,
  encodeTapYetiAgentIdentityUri,
  finalizeTapYetiAgentIdentityUri,
  getAltanaCeloConfigSummary,
  getTapYetiErc8004RegistrationPermissions,
} from "../src/lib/altana/config.ts";

const REPO_ROOT = process.cwd();
const MERCHANT = getAddress("0x1111111111111111111111111111111111111111");
const CUSTOMER = getAddress("0x2222222222222222222222222222222222222222");
const RELAYER = getAddress("0x3333333333333333333333333333333333333333");
const OTHER_ADDRESS = getAddress("0x4444444444444444444444444444444444444444");
const SPOOF_TOKEN = getAddress("0x5555555555555555555555555555555555555555");
const TX_HASH =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const CREATED_AT_ISO = "2026-11-28T10:00:00.000Z";
const EXPIRES_AT_ISO = "2026-11-28T10:15:00.000Z";
const CREATED_AT_MS = Date.parse(CREATED_AT_ISO);
const EXPIRES_AT_MS = Date.parse(EXPIRES_AT_ISO);
const VALID_BLOCK_MS = CREATED_AT_MS + 30_000;
const NOW_MS = CREATED_AT_MS + 60_000;

function makeUsdtTransferLog({
  tokenAddress = CELO_MAINNET_USDT_ADDRESS,
  from = CUSTOMER,
  to = MERCHANT,
  value = BigInt("12500000"),
}) {
  const topics = encodeEventTopics({
    abi: ERC20_PAYMENT_ABI,
    eventName: "Transfer",
    args: { from, to },
  });
  const data = encodeAbiParameters([{ type: "uint256" }], [value]);
  return {
    address: tokenAddress,
    data,
    topics,
  };
}

function makeUsdtInvoice(overrides = {}) {
  return {
    public_id: "inv_1234567890abcdef1234567890abcd",
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "USDT",
    token_address: CELO_MAINNET_USDT_ADDRESS,
    recipient_wallet_address: MERCHANT,
    amount_atomic_text: "12500000", // 12.50 USD₮
    status: "pending",
    created_at: CREATED_AT_ISO,
    expires_at: EXPIRES_AT_ISO,
    ...overrides,
  };
}

function makeCeloInvoice(overrides = {}) {
  return {
    public_id: "inv_abcdef1234567890abcdef1234567890",
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "CELO",
    token_address: null,
    recipient_wallet_address: MERCHANT,
    amount_atomic_text: "2500000000000000001", // > Number.MAX_SAFE_INTEGER
    status: "pending",
    created_at: CREATED_AT_ISO,
    expires_at: EXPIRES_AT_ISO,
    ...overrides,
  };
}

test("buildCheckoutPaymentPayload validates official Celo USD₮ and native CELO payloads", () => {
  const usdt = buildCheckoutPaymentPayload({
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "USDT",
    token_address: CELO_MAINNET_USDT_ADDRESS,
    recipient_wallet_address: MERCHANT,
    amount_atomic: "12500000",
  });
  assert.equal(usdt.ok, true);
  if (usdt.ok) {
    assert.equal(usdt.payload.kind, "erc20");
    assert.equal(usdt.payload.tokenAddress, CELO_MAINNET_USDT_ADDRESS);
    assert.equal(usdt.payload.amountAtomic, BigInt("12500000"));
    assert.equal(usdt.payload.amountDisplay, "12.5");
  }

  const celo = buildCheckoutPaymentPayload({
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "CELO",
    token_address: null,
    recipient_wallet_address: MERCHANT,
    amount_atomic: "2500000000000000001",
  });
  assert.equal(celo.ok, true);
  if (celo.ok) {
    assert.equal(celo.payload.kind, "native");
    assert.equal(celo.payload.tokenAddress, null);
    assert.equal(celo.payload.amountAtomic, BigInt("2500000000000000001"));
    assert.equal(celo.payload.amountDisplay, "2.500000000000000001");
  }

  assert.equal(
    buildCheckoutPaymentPayload({
      chain_id: 44787,
      asset_symbol: "USDT",
      token_address: CELO_MAINNET_USDT_ADDRESS,
      recipient_wallet_address: MERCHANT,
      amount_atomic: "12500000",
    }).ok,
    false
  );

  assert.equal(
    buildCheckoutPaymentPayload({
      chain_id: CELO_MAINNET_CHAIN_ID,
      asset_symbol: "USDT",
      token_address: SPOOF_TOKEN,
      recipient_wallet_address: MERCHANT,
      amount_atomic: "12500000",
    }).ok,
    false
  );

  assert.equal(
    buildCheckoutPaymentPayload({
      chain_id: CELO_MAINNET_CHAIN_ID,
      asset_symbol: "CELO",
      token_address: CELO_MAINNET_USDT_ADDRESS,
      recipient_wallet_address: MERCHANT,
      amount_atomic: "1000000000000000000",
    }).ok,
    false
  );

  assert.equal(
    buildCheckoutPaymentPayload({
      chain_id: CELO_MAINNET_CHAIN_ID,
      asset_symbol: "CELO",
      token_address: null,
      recipient_wallet_address: ZERO_ADDRESS,
      amount_atomic: "1000000000000000000",
    }).ok,
    false
  );
});

test("verifyOnchainPaymentEvidence accepts valid native CELO payment above MAX_SAFE_INTEGER", () => {
  const invoice = makeCeloInvoice();
  const res = verifyOnchainPaymentEvidence({
    invoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: {
      hash: TX_HASH,
      from: CUSTOMER,
      to: MERCHANT,
      value: BigInt("2500000000000000001"),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: {
      status: "success",
      blockNumber: BigInt(32_000_123),
      logs: [],
    },
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.settlement.verifiedChainId, 42220);
    assert.equal(res.settlement.verifiedRecipient, MERCHANT);
    assert.equal(res.settlement.verifiedPayer, CUSTOMER);
    assert.equal(res.settlement.verifiedAssetSymbol, "CELO");
    assert.equal(res.settlement.verifiedTokenAddress, null);
    assert.equal(res.settlement.verifiedAmountAtomic, "2500000000000000001");
    assert.equal(res.settlement.blockNumber, "32000123");
  }
});

test("verifyOnchainPaymentEvidence verifies ERC-20 USD₮ Transfer log including smart-wallet/Altana relayed transactions", () => {
  const invoice = makeUsdtInvoice();
  const res = verifyOnchainPaymentEvidence({
    invoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: {
      hash: TX_HASH,
      from: RELAYER, // Smart-wallet / Altana relayer submitted outer tx
      to: OTHER_ADDRESS, // EntryPoint / Smart Account
      value: BigInt(0),
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: {
      status: "success",
      blockNumber: BigInt(32_000_456),
      logs: [
        // Decoy spoof token log
        makeUsdtTransferLog({
          tokenAddress: SPOOF_TOKEN,
          from: CUSTOMER,
          to: MERCHANT,
          value: BigInt("12500000"),
        }),
        // Real official Celo USD₮ Transfer event from customer smart account
        makeUsdtTransferLog({
          tokenAddress: CELO_MAINNET_USDT_ADDRESS,
          from: CUSTOMER,
          to: MERCHANT,
          value: BigInt("12500000"),
        }),
      ],
    },
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.settlement.verifiedTokenAddress, CELO_MAINNET_USDT_ADDRESS);
    assert.equal(res.settlement.verifiedPayer, CUSTOMER);
    assert.equal(res.settlement.verifiedRecipient, MERCHANT);
    assert.equal(res.settlement.verifiedAmountAtomic, "12500000");
  }
});

test("verifyOnchainPaymentEvidence rejects reverted, wrong-chain, spoofed-token, wrong-recipient, and off-by-1 amount transactions", () => {
  const usdtInvoice = makeUsdtInvoice();
  const celoInvoice = makeCeloInvoice();

  const reverted = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: { hash: TX_HASH, from: CUSTOMER, to: CELO_MAINNET_USDT_ADDRESS, value: BigInt(0) },
    receipt: { status: "reverted", blockNumber: BigInt(100), logs: [makeUsdtTransferLog({})] },
  });
  assert.equal(reverted.ok, false);
  if (!reverted.ok) assert.equal(reverted.code, "TX_REVERTED");

  const wrongChain = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: 44787,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: { hash: TX_HASH, from: CUSTOMER, to: CELO_MAINNET_USDT_ADDRESS, value: BigInt(0) },
    receipt: { status: "success", blockNumber: BigInt(100), logs: [makeUsdtTransferLog({})] },
  });
  assert.equal(wrongChain.ok, false);
  if (!wrongChain.ok) assert.equal(wrongChain.code, "CHAIN_MISMATCH");

  const spoofedToken = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: { hash: TX_HASH, from: CUSTOMER, to: SPOOF_TOKEN, value: BigInt(0) },
    receipt: {
      status: "success",
      blockNumber: BigInt(100),
      logs: [makeUsdtTransferLog({ tokenAddress: SPOOF_TOKEN })],
    },
  });
  assert.equal(spoofedToken.ok, false);
  if (!spoofedToken.ok) assert.equal(spoofedToken.code, "RECIPIENT_MISMATCH");

  const usdtUnderpay = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: { hash: TX_HASH, from: CUSTOMER, to: CELO_MAINNET_USDT_ADDRESS, value: BigInt(0) },
    receipt: {
      status: "success",
      blockNumber: BigInt(100),
      logs: [makeUsdtTransferLog({ value: BigInt("12499999") })],
    },
  });
  assert.equal(usdtUnderpay.ok, false);
  if (!usdtUnderpay.ok) assert.equal(usdtUnderpay.code, "AMOUNT_MISMATCH");

  const celoOffByOneWei = verifyOnchainPaymentEvidence({
    invoice: celoInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: {
      hash: TX_HASH,
      from: CUSTOMER,
      to: MERCHANT,
      value: BigInt("2500000000000000000"), // 1 wei short
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: { status: "success", blockNumber: BigInt(100), logs: [] },
  });
  assert.equal(celoOffByOneWei.ok, false);
  if (!celoOffByOneWei.ok) assert.equal(celoOffByOneWei.code, "AMOUNT_MISMATCH");

  const zeroPayerMint = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: { hash: TX_HASH, from: CUSTOMER, to: CELO_MAINNET_USDT_ADDRESS, value: BigInt(0) },
    receipt: {
      status: "success",
      blockNumber: BigInt(100),
      logs: [makeUsdtTransferLog({ from: ZERO_ADDRESS })],
    },
  });
  assert.equal(zeroPayerMint.ok, false);
  if (!zeroPayerMint.ok) assert.equal(zeroPayerMint.code, "RECIPIENT_MISMATCH");
});

test("verifyOnchainPaymentEvidence enforces anti-replay block-timestamp windows and terminal states", () => {
  const usdtInvoice = makeUsdtInvoice();
  const baseReceipt = {
    status: "success",
    blockNumber: BigInt(200),
    logs: [makeUsdtTransferLog({})],
  };
  const baseTx = {
    hash: TX_HASH,
    from: CUSTOMER,
    to: CELO_MAINNET_USDT_ADDRESS,
    value: BigInt(0),
    chainId: CELO_MAINNET_CHAIN_ID,
  };

  // Pre-invoice replay (> 60s before created_at) must fail
  const preInvoice = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: CREATED_AT_MS - 61_000,
    nowMs: NOW_MS,
    tx: baseTx,
    receipt: baseReceipt,
  });
  assert.equal(preInvoice.ok, false);
  if (!preInvoice.ok) assert.equal(preInvoice.code, "BLOCK_BEFORE_INVOICE");

  // Small clock skew (30s before created_at) is permitted
  const minorSkew = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: CREATED_AT_MS - 30_000,
    nowMs: NOW_MS,
    tx: baseTx,
    receipt: baseReceipt,
  });
  assert.equal(minorSkew.ok, true);

  // Post-expiry confirmation must fail
  const afterExpiry = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: EXPIRES_AT_MS + 1000,
    nowMs: EXPIRES_AT_MS + 10_000,
    tx: baseTx,
    receipt: baseReceipt,
  });
  assert.equal(afterExpiry.ok, false);
  if (!afterExpiry.ok) assert.equal(afterExpiry.code, "BLOCK_AFTER_EXPIRY");

  // Exact on-time confirmation on an already-expired invoice row is permitted (late verification)
  const lateVerifyOnTimeBlock = verifyOnchainPaymentEvidence({
    invoice: makeUsdtInvoice({ status: "expired" }),
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: EXPIRES_AT_MS,
    nowMs: EXPIRES_AT_MS + 60_000,
    tx: baseTx,
    receipt: baseReceipt,
  });
  assert.equal(lateVerifyOnTimeBlock.ok, true);

  // Implausibly future block timestamp must fail
  const futureBlock = verifyOnchainPaymentEvidence({
    invoice: usdtInvoice,
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: NOW_MS + 61_000,
    nowMs: NOW_MS,
    tx: baseTx,
    receipt: baseReceipt,
  });
  assert.equal(futureBlock.ok, false);
  if (!futureBlock.ok) assert.equal(futureBlock.code, "BLOCK_IN_FUTURE");

  // Terminal cancelled / paid states fail with 409
  const cancelled = verifyOnchainPaymentEvidence({
    invoice: makeUsdtInvoice({ status: "cancelled" }),
    expectedTxHash: TX_HASH,
    chainId: CELO_MAINNET_CHAIN_ID,
    blockTimestampMs: VALID_BLOCK_MS,
    nowMs: NOW_MS,
    tx: baseTx,
    receipt: baseReceipt,
  });
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) {
    assert.equal(cancelled.httpStatus, 409);
    assert.equal(cancelled.code, "INVOICE_TERMINAL");
  }
});

test("Altana SDK Celo Mainnet integration enforces least-privilege session permissions and ERC-8004 identity encoding", () => {
  const summary = getAltanaCeloConfigSummary();
  assert.equal(summary.chainId, 42220);
  assert.equal(
    summary.keyStore.toLowerCase(),
    "0x83b30935f36d6ccf9b1ec3b5e47f2866b97cd27c"
  );
  assert.equal(summary.relayUrl, "https://relay.altana.network");
  assert.equal(
    summary.erc8004Registry.toLowerCase(),
    "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432"
  );
  assert.equal(TAPYETI_ERC8004_REGISTRY, summary.erc8004Registry);
  assert.deepEqual(summary.attributionCodes, [
    "altana",
    TAPYETI_ALTANA_APP_CODE,
    TAPYETI_EVENT_ATTRIBUTION_TAG,
  ]);

  // USD₮ session permissions: selector-locked to transfer(address,uint256) with exact amount cap
  const usdtPerms = buildTapYetiPaymentSessionPermissions({
    assetSymbol: "USDT",
    recipientAddress: MERCHANT,
    amountAtomic: BigInt("12500000"),
  });
  assert.deepEqual(usdtPerms.calls, [
    {
      to: CELO_MAINNET_USDT_ADDRESS,
      signature: "transfer(address,uint256)",
    },
  ]);
  assert.deepEqual(usdtPerms.spend, [
    {
      token: CELO_MAINNET_USDT_ADDRESS,
      limit: BigInt("12500000"),
      period: "day",
    },
  ]);

  // Native CELO session permissions: locked to merchant address + NATIVE_TOKEN cap
  const celoPerms = buildTapYetiPaymentSessionPermissions({
    assetSymbol: "CELO",
    recipientAddress: MERCHANT,
    amountAtomic: BigInt("2500000000000000000"),
  });
  assert.deepEqual(celoPerms.calls, [{ to: MERCHANT }]);
  assert.deepEqual(celoPerms.spend, [
    {
      token: NATIVE_TOKEN,
      limit: BigInt("2500000000000000000"),
      period: "day",
    },
  ]);

  assert.throws(() =>
    buildTapYetiPaymentSessionPermissions({
      assetSymbol: "USDT",
      recipientAddress: ZERO_ADDRESS,
      amountAtomic: BigInt(100),
    })
  );
  assert.throws(() =>
    buildTapYetiPaymentSessionPermissions({
      assetSymbol: "USDT",
      recipientAddress: MERCHANT,
      amountAtomic: BigInt(0),
    })
  );

  // ERC-8004 registration permissions must strictly allow only register + setAgentURI
  const regPerms = getTapYetiErc8004RegistrationPermissions();
  assert.equal(regPerms.length, 2);
  for (const perm of regPerms) {
    assert.equal(perm.to.toLowerCase(), TAPYETI_ERC8004_REGISTRY.toLowerCase());
    assert.ok(
      perm.signature === "register(string,(string,bytes)[])" ||
        perm.signature === "setAgentURI(uint256,string)",
      `Unexpected ERC-8004 permission signature: ${perm.signature}`
    );
  }

  // ERC-8004 Phase 1 & Phase 2 data URI round-trip
  const record = buildTapYetiAgentIdentityRecord({
    appUrl: "https://tapyeti.app/",
    merchantName: "Northstar Coffee",
  });
  const phase1Uri = encodeTapYetiAgentIdentityUri(record);
  assert.ok(phase1Uri.startsWith("data:application/json;base64,"));

  const phase2Uri = finalizeTapYetiAgentIdentityUri(record, BigInt(77));
  const decodedJson = JSON.parse(
    Buffer.from(phase2Uri.replace("data:application/json;base64,", ""), "base64").toString("utf8")
  );
  assert.equal(decodedJson.name, "TapYeti Counter — Northstar Coffee");
  assert.deepEqual(decodedJson.registrations, [
    {
      agentId: 77,
      agentRegistry: `eip155:42220:${TAPYETI_ERC8004_REGISTRY}`,
    },
  ]);
});

test("API routes and dashboard preserve PostgREST safety, RPC settlement authority, and secret hygiene", () => {
  const apiFiles = [
    "src/app/api/payment-requests/route.ts",
    "src/app/api/payment-requests/[publicId]/activate/route.ts",
    "src/app/api/payment-requests/[publicId]/cancel/route.ts",
    "src/app/api/payments/verify/route.ts",
    "src/app/api/payments/[publicId]/status/route.ts",
    "src/app/dashboard/page.tsx",
  ];

  for (const relPath of apiFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
    assert.doesNotMatch(
      content,
      /\.from\(\s*["']payment_requests["']\s*\)[\s\S]{0,120}\.select\(\s*(?:\)|["']\*["']\s*\))/,
      `${relPath} must never use select('*') or bare select() on payment_requests`
    );
    assert.doesNotMatch(
      content,
      /admin\.from\(\s*["']payment_requests["']\s*\)\s*\.update\(/,
      `${relPath} must never directly UPDATE payment_requests with service_role`
    );
  }

  const verifyRoute = fs.readFileSync(
    path.join(REPO_ROOT, "src/app/api/payments/verify/route.ts"),
    "utf8"
  );
  assert.match(verifyRoute, /fetchCeloTransactionEvidence\(/);
  assert.match(verifyRoute, /verifyOnchainPaymentEvidence\(/);
  assert.match(verifyRoute, /admin\.rpc\(\s*["']record_verified_payment_settlement["']/);

  const envExamplePath = path.join(REPO_ROOT, ".env.example");
  assert.equal(fs.existsSync(envExamplePath), true, ".env.example must exist");
  const envExample = fs.readFileSync(envExamplePath, "utf8");
  assert.match(envExample, /NEXT_PUBLIC_SUPABASE_URL=/);
  assert.match(envExample, /NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=/);
  assert.match(envExample, /SUPABASE_SECRET_KEY=/);
  assert.match(envExample, /APP_URL=/);
  assert.doesNotMatch(
    envExample,
    /sb_secret_|sb_publishable_|eyJhbGci|https:\/\/[a-z0-9]{20}\.supabase\.co/i,
    ".env.example must not contain real keys or live Supabase project URLs"
  );
});

test("ERC-8021 attribution tags cover Browser Wallet (USD₮ + native CELO) and Altana SDK without weakening guards", async () => {
  // 1. Assigned event suffix round-trips cleanly via @celo/attribution-tags
  assert.equal(TAPYETI_EVENT_ATTRIBUTION_TAG, "celo_43f4a9848a4b");
  assert.equal(
    TAPYETI_ATTRIBUTION_DATA_SUFFIX,
    toDataSuffix("celo_43f4a9848a4b")
  );
  const decodedEventSuffix = fromDataSuffix(TAPYETI_ATTRIBUTION_DATA_SUFFIX);
  assert.ok(decodedEventSuffix);
  assert.equal(decodedEventSuffix.schemaId, 0);
  assert.deepEqual(decodedEventSuffix.codes, ["celo_43f4a9848a4b"]);

  // 2. Browser Wallet extension tags BOTH USD₮ writeContract AND native CELO sendTransaction
  const captured = { writeContract: null, sendTransaction: null };
  const mockWalletClient = {
    async writeContract(args) {
      captured.writeContract = args;
      return TX_HASH;
    },
    async sendTransaction(args) {
      captured.sendTransaction = args;
      return TX_HASH;
    },
  };
  const attributedClient = {
    ...mockWalletClient,
    ...withAttribution(TAPYETI_EVENT_ATTRIBUTION_TAG)(mockWalletClient),
  };
  const helperClient = {
    ...mockWalletClient,
    ...tapYetiWalletAttribution(mockWalletClient),
  };

  await attributedClient.writeContract({
    account: CUSTOMER,
    address: CELO_MAINNET_USDT_ADDRESS,
    abi: ERC20_PAYMENT_ABI,
    functionName: "transfer",
    args: [MERCHANT, BigInt("12500000")],
  });
  assert.ok(captured.writeContract?.dataSuffix);
  assert.deepEqual(
    fromDataSuffix(captured.writeContract.dataSuffix)?.codes,
    ["celo_43f4a9848a4b"]
  );

  await helperClient.sendTransaction({
    account: CUSTOMER,
    to: MERCHANT,
    value: BigInt("2500000000000000001"),
  });
  assert.ok(captured.sendTransaction?.data);
  assert.deepEqual(
    fromDataSuffix(captured.sendTransaction.data)?.codes,
    ["celo_43f4a9848a4b"]
  );

  // 3. Checkout client wires withAttribution(TAPYETI_EVENT_ATTRIBUTION_TAG) onto Browser Wallet client
  const checkoutSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/components/checkout/pay-checkout-client.tsx"),
    "utf8"
  );
  assert.match(
    checkoutSrc,
    /\.extend\(withAttribution\(TAPYETI_EVENT_ATTRIBUTION_TAG\)\)/
  );

  // 4. Altana configuration preserves BOTH "tapyeti" and "celo_43f4a9848a4b" alongside "altana"
  assert.deepEqual(TAPYETI_ALTANA_APP_CODES, ["tapyeti", "celo_43f4a9848a4b"]);
  const summary = getAltanaCeloConfigSummary();
  assert.deepEqual(summary.attributionCodes, [
    "altana",
    "tapyeti",
    "celo_43f4a9848a4b",
  ]);
  const altanaSuffix = attributionTag(summary.attributionCodes);
  assert.deepEqual(fromDataSuffix(altanaSuffix)?.codes, [
    "altana",
    "tapyeti",
    "celo_43f4a9848a4b",
  ]);

  // 5. Altana client keeps agentIdentity: false and passes TAPYETI_ALTANA_APP_CODES
  const guardSrc = fs.readFileSync(
    path.join(REPO_ROOT, "src/lib/altana/session-guard.ts"),
    "utf8"
  );
  assert.match(guardSrc, /appCode:\s*TAPYETI_ALTANA_APP_CODES/);
  assert.match(guardSrc, /agentIdentity:\s*false/);
});

test("TapYeti ERC-8004 public/agent-registration.json is valid, accurate, and excludes ProcureYeti agentId 10156", () => {
  const regPath = path.join(REPO_ROOT, "public/agent-registration.json");
  assert.equal(fs.existsSync(regPath), true, "public/agent-registration.json must exist");
  const raw = fs.readFileSync(regPath, "utf8");
  const json = JSON.parse(raw);

  assert.equal(json.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.match(json.name, /TapYeti/i);
  assert.match(json.description, /NFC/i);
  assert.match(json.description, /QR/i);
  assert.match(json.description, /USD₮/);
  assert.match(json.description, /CELO/);
  assert.equal(
    json.agentRegistry,
    "eip155:42220:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
  );
  assert.equal(Array.isArray(json.services), true);
  assert.ok(json.services.length >= 1);
  assert.deepEqual(json.registrations, [
    {
      agentId: 10177,
      agentRegistry: "eip155:42220:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    },
  ]);
  assert.doesNotMatch(raw, /\b10156\b/, "Must not reuse ProcureYeti agentId 10156");
});
