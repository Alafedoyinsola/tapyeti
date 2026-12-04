import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  parseUnits,
} from "viem";
import {
  CELO_MAINNET_ASSETS,
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_CNGN_ADDRESS,
  CELO_MAINNET_USDT_ADDRESS,
  SUPPORTED_ASSET_SYMBOLS,
  getAssetDisplaySymbol,
  validateAndParsePaymentAmount,
  validateStoredAtomicAmount,
} from "../src/lib/celo/tokens.ts";
import {
  ERC20_PAYMENT_ABI,
  buildCheckoutPaymentPayload,
  verifyOnchainPaymentEvidence,
} from "../src/lib/celo/verify-payment.ts";
import { isAssetSupportedForAltanaSession } from "../src/lib/altana/session-guard.ts";

const MERCHANT = getAddress("0x1111111111111111111111111111111111111111");
const CUSTOMER = getAddress("0x2222222222222222222222222222222222222222");
const OTHER = getAddress("0x4444444444444444444444444444444444444444");
const TX_HASH =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CREATED_AT_ISO = "2026-12-04T10:00:00.000Z";
const EXPIRES_AT_ISO = "2026-12-04T10:15:00.000Z";
const CREATED_AT_MS = Date.parse(CREATED_AT_ISO);
const VALID_BLOCK_MS = CREATED_AT_MS + 30_000;
const NOW_MS = CREATED_AT_MS + 60_000;
const FIVE_THOUSAND_NAIRA = "5000000000"; // 5,000 cNGN (6 decimals)

const MIGRATION_002 = fs.readFileSync(
  path.resolve(process.cwd(), "supabase/migrations/002_cngn_asset.sql"),
  "utf8"
);
const MIGRATION_002_NO_COMMENTS = MIGRATION_002.replace(/--.*$/gm, "");

function transferLog({ token, from = CUSTOMER, to = MERCHANT, value }) {
  return {
    address: token,
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
    topics: encodeEventTopics({
      abi: ERC20_PAYMENT_ABI,
      eventName: "Transfer",
      args: { from, to },
    }),
  };
}

function cngnInvoice(overrides = {}) {
  return {
    public_id: "inv_00112233445566778899aabbccddeeff",
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "CNGN",
    token_address: CELO_MAINNET_CNGN_ADDRESS,
    recipient_wallet_address: MERCHANT,
    amount_atomic_text: FIVE_THOUSAND_NAIRA,
    status: "pending",
    created_at: CREATED_AT_ISO,
    expires_at: EXPIRES_AT_ISO,
    ...overrides,
  };
}

function verify(invoice, logs) {
  return verifyOnchainPaymentEvidence({
    invoice,
    expectedTxHash: TX_HASH,
    tx: {
      hash: TX_HASH,
      from: CUSTOMER,
      to: invoice.token_address,
      value: 0n,
      chainId: CELO_MAINNET_CHAIN_ID,
    },
    receipt: { status: "success", blockNumber: 123n, logs },
    blockTimestampMs: VALID_BLOCK_MS,
    chainId: CELO_MAINNET_CHAIN_ID,
    nowMs: NOW_MS,
  });
}

describe("cNGN asset definition", () => {
  it("is a 6-decimal ERC-20 at the official Celo Mainnet cNGN contract", () => {
    assert.deepEqual([...SUPPORTED_ASSET_SYMBOLS], ["USDT", "CELO", "CNGN"]);
    const asset = CELO_MAINNET_ASSETS.CNGN;
    assert.equal(asset.kind, "erc20");
    assert.equal(asset.decimals, 6);
    assert.equal(asset.tokenAddress, "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f");
    assert.equal(asset.maxAmountAtomic, parseUnits("10000000", 6));
  });

  it("shows the right symbol for every asset", () => {
    assert.equal(getAssetDisplaySymbol("USDT"), "USD₮");
    assert.equal(getAssetDisplaySymbol("CELO"), "CELO");
    assert.equal(getAssetDisplaySymbol("CNGN"), "cNGN");
  });

  it("stays out of the Altana session flow (USD₮ only)", () => {
    assert.equal(isAssetSupportedForAltanaSession("USDT"), true);
    assert.equal(isAssetSupportedForAltanaSession("CNGN"), false);
  });
});

describe("cNGN amounts", () => {
  it("parses naira amounts exactly", () => {
    const r = validateAndParsePaymentAmount("5000", "CNGN");
    assert.equal(r.ok, true);
    assert.equal(r.value.amountAtomicString, FIVE_THOUSAND_NAIRA);
    assert.equal(r.value.amountDisplay, "5000");

    const kobo = validateAndParsePaymentAmount("1500.50", "CNGN");
    assert.equal(kobo.ok, true);
    assert.equal(kobo.value.amountAtomicString, "1500500000");
  });

  it("allows up to 10,000,000 cNGN and rejects anything above", () => {
    assert.equal(validateAndParsePaymentAmount("10000000", "CNGN").ok, true);
    assert.equal(validateAndParsePaymentAmount("10000000.000001", "CNGN").ok, false);
    assert.equal(validateAndParsePaymentAmount("99999999", "CNGN").ok, false);
    assert.equal(validateAndParsePaymentAmount("100000000", "CNGN").ok, false);
  });

  it("rejects more than 6 decimal places", () => {
    assert.equal(validateAndParsePaymentAmount("1.0000001", "CNGN").ok, false);
  });

  it("keeps the USD₮ and CELO limits unchanged at 1,000,000", () => {
    assert.equal(validateAndParsePaymentAmount("1000000", "USDT").ok, true);
    assert.equal(validateAndParsePaymentAmount("1000001", "USDT").ok, false);
    assert.equal(validateAndParsePaymentAmount("10000000", "USDT").ok, false);
    assert.equal(validateAndParsePaymentAmount("10000000", "CELO").ok, false);
  });

  it("validates stored atomic amounts against the cNGN bounds", () => {
    assert.equal(validateStoredAtomicAmount("10000000000000", "CNGN").ok, true);
    assert.equal(validateStoredAtomicAmount("10000000000001", "CNGN").ok, false);
  });
});

describe("cNGN checkout payload", () => {
  const base = {
    chain_id: CELO_MAINNET_CHAIN_ID,
    asset_symbol: "CNGN",
    token_address: CELO_MAINNET_CNGN_ADDRESS,
    recipient_wallet_address: MERCHANT,
    amount_atomic: FIVE_THOUSAND_NAIRA,
  };

  it("builds an ERC-20 transfer on the cNGN contract", () => {
    const r = buildCheckoutPaymentPayload(base);
    assert.equal(r.ok, true);
    assert.equal(r.payload.kind, "erc20");
    assert.equal(r.payload.assetSymbol, "CNGN");
    assert.equal(r.payload.tokenAddress, CELO_MAINNET_CNGN_ADDRESS);
    assert.equal(r.payload.recipient, MERCHANT);
    assert.equal(r.payload.amountAtomic, 5_000_000_000n);
  });

  it("refuses a cNGN invoice pointing at another token contract", () => {
    for (const token_address of [CELO_MAINNET_USDT_ADDRESS, OTHER, null]) {
      assert.equal(buildCheckoutPaymentPayload({ ...base, token_address }).ok, false);
    }
  });

  it("still builds USD₮ payloads on the USD₮ contract", () => {
    const r = buildCheckoutPaymentPayload({
      ...base,
      asset_symbol: "USDT",
      token_address: CELO_MAINNET_USDT_ADDRESS,
      amount_atomic: "12500000",
    });
    assert.equal(r.ok, true);
    assert.equal(r.payload.tokenAddress, CELO_MAINNET_USDT_ADDRESS);
    assert.equal(r.payload.assetSymbol, "USDT");
  });
});

describe("cNGN onchain settlement verification", () => {
  it("settles an exact cNGN Transfer to the merchant", () => {
    const r = verify(cngnInvoice(), [
      transferLog({ token: CELO_MAINNET_CNGN_ADDRESS, value: 5_000_000_000n }),
    ]);
    assert.equal(r.ok, true);
    assert.equal(r.settlement.verifiedAssetSymbol, "CNGN");
    assert.equal(r.settlement.verifiedTokenAddress, CELO_MAINNET_CNGN_ADDRESS);
    assert.equal(r.settlement.verifiedAmountAtomic, FIVE_THOUSAND_NAIRA);
    assert.equal(r.settlement.verifiedPayer, CUSTOMER);
  });

  it("rejects USD₮ sent for a cNGN invoice, even for the same number", () => {
    const r = verify(cngnInvoice(), [
      transferLog({ token: CELO_MAINNET_USDT_ADDRESS, value: 5_000_000_000n }),
    ]);
    assert.equal(r.ok, false);
    assert.equal(r.code, "RECIPIENT_MISMATCH");
  });

  it("rejects cNGN sent for a USD₮ invoice", () => {
    const r = verify(
      cngnInvoice({
        asset_symbol: "USDT",
        token_address: CELO_MAINNET_USDT_ADDRESS,
        amount_atomic_text: "12500000",
      }),
      [transferLog({ token: CELO_MAINNET_CNGN_ADDRESS, value: 12_500_000n })]
    );
    assert.equal(r.ok, false);
    assert.equal(r.code, "RECIPIENT_MISMATCH");
  });

  it("rejects a spoofed token emitting a cNGN-looking Transfer", () => {
    const r = verify(cngnInvoice(), [
      transferLog({ token: OTHER, value: 5_000_000_000n }),
    ]);
    assert.equal(r.ok, false);
    assert.equal(r.code, "RECIPIENT_MISMATCH");
  });

  it("rejects underpayment and payment to the wrong wallet", () => {
    const under = verify(cngnInvoice(), [
      transferLog({ token: CELO_MAINNET_CNGN_ADDRESS, value: 4_999_999_999n }),
    ]);
    assert.equal(under.ok, false);
    assert.equal(under.code, "AMOUNT_MISMATCH");

    const wrongTo = verify(cngnInvoice(), [
      transferLog({ token: CELO_MAINNET_CNGN_ADDRESS, to: OTHER, value: 5_000_000_000n }),
    ]);
    assert.equal(wrongTo.ok, false);
    assert.equal(wrongTo.code, "RECIPIENT_MISMATCH");
  });

  it("rejects a cNGN invoice whose stored token address was tampered with", () => {
    const r = verify(cngnInvoice({ token_address: CELO_MAINNET_USDT_ADDRESS }), [
      transferLog({ token: CELO_MAINNET_USDT_ADDRESS, value: 5_000_000_000n }),
    ]);
    assert.equal(r.ok, false);
    assert.equal(r.code, "TOKEN_MISMATCH");
  });

  it("rejects a reverted cNGN transfer (e.g. paused or blacklisted)", () => {
    const r = verifyOnchainPaymentEvidence({
      invoice: cngnInvoice(),
      expectedTxHash: TX_HASH,
      tx: { hash: TX_HASH, from: CUSTOMER, to: CELO_MAINNET_CNGN_ADDRESS, value: 0n },
      receipt: { status: "reverted", blockNumber: 123n, logs: [] },
      blockTimestampMs: VALID_BLOCK_MS,
      chainId: CELO_MAINNET_CHAIN_ID,
      nowMs: NOW_MS,
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, "TX_REVERTED");
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 002_cngn_asset.sql", () => {
  it("uses the exact cNGN contract, decimals and bounds from tokens.ts", () => {
    assert.ok(
      MIGRATION_002_NO_COMMENTS.includes(`token_address = '${CELO_MAINNET_CNGN_ADDRESS}'`)
    );
    assert.ok(
      MIGRATION_002_NO_COMMENTS.includes(
        `verified_token_address = '${CELO_MAINNET_CNGN_ADDRESS}'`
      )
    );
    assert.match(
      MIGRATION_002_NO_COMMENTS,
      /asset_symbol = 'CNGN'\s+and token_decimals = 6/
    );
    assert.ok(
      MIGRATION_002_NO_COMMENTS.includes(
        `asset_symbol = 'CNGN' and amount_atomic <= ${CELO_MAINNET_ASSETS.CNGN.maxAmountAtomic}::numeric(78, 0)`
      )
    );
    assert.match(
      MIGRATION_002_NO_COMMENTS,
      /asset_symbol in \('USDT', 'CELO', 'CNGN'\)/
    );
  });

  it("keeps the existing USD₮ and CELO rules", () => {
    assert.ok(
      MIGRATION_002_NO_COMMENTS.includes(`token_address = '${CELO_MAINNET_USDT_ADDRESS}'`)
    );
    assert.ok(
      MIGRATION_002_NO_COMMENTS.includes(
        "(asset_symbol = 'USDT' and amount_atomic <= 1000000000000::numeric(78, 0))"
      )
    );
    assert.ok(
      MIGRATION_002_NO_COMMENTS.includes(
        "(asset_symbol = 'CELO' and amount_atomic <= 1000000000000000000000000::numeric(78, 0))"
      )
    );
  });

  it("runs in one transaction and changes no functions, grants or policies", () => {
    assert.match(MIGRATION_002_NO_COMMENTS, /^\s*begin;/m);
    assert.match(MIGRATION_002_NO_COMMENTS, /^\s*commit;/m);
    assert.doesNotMatch(
      MIGRATION_002_NO_COMMENTS,
      /create\s+(or\s+replace\s+)?function|\bgrant\b|\brevoke\b|create\s+policy|drop\s+table/i
    );
  });
});
