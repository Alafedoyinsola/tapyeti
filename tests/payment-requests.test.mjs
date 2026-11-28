import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CELO_MAINNET_ASSETS,
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_USDT_ADDRESS,
  isValidAtomicAmountString,
  parseStoredAtomicAmount,
  validateAndParsePaymentAmount,
  validateStoredAtomicAmount,
} from "../src/lib/celo/tokens.ts";

const MIGRATION_PATH = path.resolve(
  process.cwd(),
  "supabase/migrations/001_payment_requests.sql"
);
const TOKENS_PATH = path.resolve(process.cwd(), "src/lib/celo/tokens.ts");

const migrationSql = readFileSync(MIGRATION_PATH, "utf8");
const tokensSource = readFileSync(TOKENS_PATH, "utf8");

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/--.*$/gm, "");
}

const migrationSqlNoComments = stripSqlComments(migrationSql);

function extractFunctionBody(sql, qualifiedName) {
  const escaped = qualifiedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `create or replace function ${escaped}\\([\\s\\S]*?\\n\\$\\$;`,
    "i"
  );
  const match = sql.match(pattern);
  assert.ok(match, `Expected SQL function ${qualifiedName} to exist.`);
  return match[0];
}

// ============================================================================
// PART A: RUNTIME TYPESCRIPT UNIT TESTS (Executes src/lib/celo/tokens.ts)
// ============================================================================

describe("[RUNTIME TS] Exact 18-decimal CELO & 6-decimal USD₮ atomic amount handling", () => {
  it("defines native CELO (18 decimals, null tokenAddress) and official USD₮ (6 decimals, EIP-55)", () => {
    assert.equal(CELO_MAINNET_CHAIN_ID, 42220);
    assert.equal(CELO_MAINNET_ASSETS.CELO.kind, "native");
    assert.equal(CELO_MAINNET_ASSETS.CELO.decimals, 18);
    assert.equal(CELO_MAINNET_ASSETS.CELO.tokenAddress, null);

    assert.equal(CELO_MAINNET_ASSETS.USDT.kind, "erc20");
    assert.equal(CELO_MAINNET_ASSETS.USDT.decimals, 6);
    assert.equal(
      CELO_MAINNET_USDT_ADDRESS,
      "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e"
    );
  });

  it("preserves exact CELO precision beyond Number.MAX_SAFE_INTEGER up to 1,000,000 CELO", () => {
    const cases = [
      ["0.000000000000000001", "1", "0.000000000000000001"],
      ["1.234567890123456789", "1234567890123456789", "1.234567890123456789"],
      [
        "999999.999999999999999999",
        "999999999999999999999999",
        "999999.999999999999999999",
      ],
      ["1000000", "1000000000000000000000000", "1000000"],
      ["1000000.000000000000000000", "1000000000000000000000000", "1000000"],
    ];

    for (const [input, expectedAtomic, expectedDisplay] of cases) {
      const parsed = validateAndParsePaymentAmount(input, "CELO");
      assert.equal(parsed.ok, true, `Expected ${input} CELO to be valid`);
      if (!parsed.ok) continue;

      assert.equal(parsed.value.amountAtomicString, expectedAtomic);
      assert.equal(parsed.value.amountAtomic, BigInt(expectedAtomic));
      assert.equal(parsed.value.amountDisplay, expectedDisplay);

      const roundTrip = parseStoredAtomicAmount(expectedAtomic, "CELO");
      assert.equal(roundTrip.amountAtomicString, expectedAtomic);
      assert.equal(roundTrip.amountDisplay, expectedDisplay);
    }
  });

  it("converts exact 6-decimal USD₮ amounts without floating-point drift", () => {
    const cases = [
      ["0.000001", "1", "0.000001"],
      ["0.1", "100000", "0.1"],
      ["25.50", "25500000", "25.5"],
      ["999999.999999", "999999999999", "999999.999999"],
      ["1000000", "1000000000000", "1000000"],
    ];

    for (const [input, expectedAtomic, expectedDisplay] of cases) {
      const parsed = validateAndParsePaymentAmount(input, "USDT");
      assert.equal(parsed.ok, true, `Expected ${input} USD₮ to be valid`);
      if (!parsed.ok) continue;

      assert.equal(parsed.value.amountAtomicString, expectedAtomic);
      assert.equal(parsed.value.amountAtomic, BigInt(expectedAtomic));
      assert.equal(parsed.value.amountDisplay, expectedDisplay);

      const roundTrip = parseStoredAtomicAmount(expectedAtomic, "USDT");
      assert.equal(roundTrip.amountAtomicString, expectedAtomic);
      assert.equal(roundTrip.amountDisplay, expectedDisplay);
    }
  });

  it("rejects malformed atomic strings, JS numbers, excess decimals, and out-of-range inputs", () => {
    const invalidAtomicValues = [
      "",
      " ",
      "0",
      "00",
      "0123",
      "-100",
      "+100",
      " 100",
      "100 ",
      "10 0",
      "100.0",
      "1.5",
      "1e18",
      "1E6",
      "0x10",
      "1,000",
      "abc",
      "1" + "0".repeat(78), // 79 digits exceeds numeric(78, 0)
      1000000, // JS number must be rejected
      1e18, // JS float must be rejected
      null,
      undefined,
    ];

    for (const bad of invalidAtomicValues) {
      assert.equal(isValidAtomicAmountString(bad), false);
      assert.equal(validateStoredAtomicAmount(bad, "USDT").ok, false);
      assert.equal(validateStoredAtomicAmount(bad, "CELO").ok, false);
      assert.throws(() => parseStoredAtomicAmount(bad, "CELO"));
    }

    for (const input of [
      "",
      "0",
      "0.000000",
      "-1",
      "+1",
      "1e2",
      "1,000",
      "01",
      ".5",
      "5.",
      "1.1234567",
      "1000000.000001",
      "1000001",
    ]) {
      assert.equal(validateAndParsePaymentAmount(input, "USDT").ok, false);
    }

    for (const input of [
      "0",
      "-0.1",
      "1.0000000000000000001",
      "1000000.000000000000000001",
    ]) {
      assert.equal(validateAndParsePaymentAmount(input, "CELO").ok, false);
    }
  });
});

// ============================================================================
// PART B: STATIC SOURCE CHECKS (Inspects source text only — NOT PostgreSQL runtime)
// ============================================================================

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 1. Removal of forgeable GUC authorization", () => {
  it("contains zero references to tapyeti.verified_settlement_invoice_id or set_config in SQL", () => {
    assert.equal(
      /verified_settlement_invoice_id/i.test(migrationSql),
      false,
      "Forgeable GUC tapyeti.verified_settlement_invoice_id must be completely removed."
    );
    assert.equal(
      /\bset_config\s*\(/i.test(migrationSqlNoComments),
      false,
      "No set_config() GUC authorization calls may remain in migration SQL."
    );
  });

  it("backs paid transitions with private.verified_payment_settlements written only inside record_verified_payment_settlement", () => {
    const settlementFn = extractFunctionBody(
      migrationSql,
      "public.record_verified_payment_settlement"
    );
    const updateTriggerFn = extractFunctionBody(
      migrationSql,
      "private.enforce_payment_request_update_integrity"
    );

    assert.match(
      migrationSqlNoComments,
      /create table if not exists private\.verified_payment_settlements\b/i
    );
    assert.match(
      settlementFn,
      /insert into private\.verified_payment_settlements\b/i
    );
    assert.match(
      updateTriggerFn,
      /from private\.verified_payment_settlements vs[\s\S]*vs\.payment_request_id = old\.id[\s\S]*vs\.tx_hash = new\.tx_hash/i
    );
    assert.match(
      updateTriggerFn,
      /if not v_has_verified_settlement then[\s\S]*raise exception/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 2. Service-role & authenticated UPDATE privilege restrictions", () => {
  it("removes GRANT ALL, grants zero UPDATE to service_role, and restricts authenticated UPDATE to status only (no direct is_active_counter)", () => {
    assert.equal(
      /grant\s+all\s+on\s+(?:table\s+)?public\.payment_requests\s+to\s+service_role/i.test(
        migrationSqlNoComments
      ),
      false,
      "Broad GRANT ALL on public.payment_requests to service_role must be removed."
    );
    assert.match(
      migrationSqlNoComments,
      /revoke all on table public\.payment_requests from service_role;/i
    );
    assert.equal(
      /grant\s+update\b[^;]*on\s+(?:table\s+)?public\.payment_requests\s+to\s+[^;]*\bservice_role\b/i.test(
        migrationSqlNoComments
      ),
      false,
      "service_role must not receive direct UPDATE privileges on public.payment_requests."
    );
    assert.match(
      migrationSqlNoComments,
      /grant update\s*\(\s*status\s*\)\s*on public\.payment_requests to authenticated;/i
    );
    assert.equal(
      /grant\s+update\s*\([^)]*\bis_active_counter\b[^)]*\)\s*on\s+public\.payment_requests\s+to\s+authenticated/i.test(
        migrationSqlNoComments
      ),
      false,
      "authenticated must not have direct UPDATE privilege on is_active_counter; counter activation must go through activate_counter_payment_request()."
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 3. Service-role DELETE and TRUNCATE restrictions", () => {
  it("revokes DELETE/TRUNCATE on payment_requests and enforces both row DELETE and statement TRUNCATE triggers", () => {
    assert.equal(
      /grant\s+(?:[^;]*\b(?:delete|truncate|references|trigger)\b)[^;]*on\s+(?:table\s+)?public\.payment_requests\s+to\s+[^;]*\b(?:anon|authenticated|service_role|public)\b/i.test(
        migrationSqlNoComments
      ),
      false,
      "No application role may receive DELETE, TRUNCATE, REFERENCES, or TRIGGER grants on public.payment_requests."
    );

    const deleteTriggerFn = extractFunctionBody(
      migrationSql,
      "private.prevent_payment_request_delete"
    );
    assert.match(
      deleteTriggerFn,
      /if old\.status in \('paid', 'cancelled', 'expired'\) then/i
    );

    assert.match(
      migrationSqlNoComments,
      /create trigger trg_payment_requests_before_truncate[\s\S]*before truncate on public\.payment_requests[\s\S]*for each statement[\s\S]*execute function private\.prevent_payment_request_truncate\(\);/i
    );
    assert.match(
      migrationSqlNoComments,
      /create trigger trg_verified_settlements_no_truncate[\s\S]*before truncate on private\.verified_payment_settlements[\s\S]*for each statement/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 4. Settlement function privileges, private schema isolation & search_path", () => {
  it("isolates schema private and revokes all application-role privileges on private tables and internal functions", () => {
    for (const role of ["public", "anon", "authenticated", "service_role"]) {
      assert.match(
        migrationSqlNoComments,
        new RegExp(`revoke all on schema private from ${role};`, "i")
      );
      assert.match(
        migrationSqlNoComments,
        new RegExp(
          `revoke all on table private\\.verified_payment_settlements from ${role};`,
          "i"
        )
      );
    }

    const internalFns = [
      "private.generate_prefixed_token(text)",
      "private.classify_mutation_caller()",
      "private.guard_merchant_profile_mutations()",
      "private.enforce_payment_request_insert_integrity()",
      "private.enforce_payment_request_update_integrity()",
      "private.prevent_payment_request_delete()",
      "private.prevent_payment_request_truncate()",
      "private.prevent_verified_settlement_mutation()",
    ];

    for (const sig of internalFns) {
      const escaped = sig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const role of ["public", "anon", "authenticated", "service_role"]) {
        assert.match(
          migrationSqlNoComments,
          new RegExp(`revoke all on function ${escaped} from ${role};`, "i"),
          `Expected ${sig} to revoke EXECUTE from ${role}`
        );
      }
    }
  });

  it("restricts record_verified_payment_settlement to SECURITY DEFINER with explicit search_path and service_role-only EXECUTE", () => {
    const settlementFn = extractFunctionBody(
      migrationSql,
      "public.record_verified_payment_settlement"
    );

    assert.match(settlementFn, /security definer/i);
    assert.match(settlementFn, /set search_path = public, private, pg_temp/i);
    assert.match(
      migrationSqlNoComments,
      /revoke all on function public\.record_verified_payment_settlement\([\s\S]*?\) from public;/i
    );
    assert.match(
      migrationSqlNoComments,
      /revoke all on function public\.record_verified_payment_settlement\([\s\S]*?\) from anon;/i
    );
    assert.match(
      migrationSqlNoComments,
      /revoke all on function public\.record_verified_payment_settlement\([\s\S]*?\) from authenticated;/i
    );
    assert.match(
      migrationSqlNoComments,
      /grant execute on function public\.record_verified_payment_settlement\([\s\S]*?text, integer, text, text, text, text, text, text, boolean, bigint, timestamptz[\s\S]*?\) to service_role;/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 5. Raw numeric amount_atomic access restrictions", () => {
  it("grants column-level SELECT omitting raw amount_atomic while exposing amount_atomic_text and documenting explicit-column query requirement", () => {
    assert.equal(
      /grant\s+select\s+on\s+(?:table\s+)?public\.payment_requests\b/i.test(
        migrationSqlNoComments
      ),
      false,
      "Table-wide GRANT SELECT on public.payment_requests must not be used."
    );

    const colSelectMatch = migrationSqlNoComments.match(
      /grant\s+select\s*\(([\s\S]*?)\)\s*on\s+public\.payment_requests\s+to\s+authenticated,\s*service_role;/i
    );
    assert.ok(
      colSelectMatch,
      "Expected explicit column-level GRANT SELECT (...) on public.payment_requests."
    );

    const selectedColumns = colSelectMatch[1]
      .split(",")
      .map((c) => c.trim().toLowerCase());
    assert.ok(
      selectedColumns.includes("amount_atomic_text"),
      "amount_atomic_text must be included in column-level SELECT."
    );
    assert.equal(
      selectedColumns.includes("amount_atomic"),
      false,
      "Raw numeric amount_atomic column must NOT be included in application SELECT grant."
    );
    assert.match(
      migrationSql,
      /Do NOT use `select\('\*'\)`,[\s\S]*?`\.select\(\)`, or `\.insert\(\.\.\.\)\.select\(\)` without an explicit safe-column list/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 6. Exact amount text serialization & EIP-55 alignment", () => {
  it("exposes generated amount_atomic_text, returns text in public RPC, uses text settlement param, and matches EIP-55 USD₮", () => {
    assert.match(
      migrationSqlNoComments,
      /amount_atomic_text text not null generated always as \(amount_atomic::text\) stored/i
    );
    assert.match(migrationSqlNoComments, /pr\.amount_atomic_text as amount_atomic/i);
    assert.match(migrationSqlNoComments, /p_verified_amount_atomic text/i);
    assert.match(
      migrationSqlNoComments,
      /p_verified_amount_atomic !~ '\^\[1-9\]\[0-9\]\{0,77\}\$'/
    );
    assert.ok(
      migrationSqlNoComments.includes(`token_address = '${CELO_MAINNET_USDT_ADDRESS}'`),
      "SQL USD₮ contract address must match exact EIP-55 checksum from tokens.ts"
    );

    const tokensCodeOnly = tokensSource
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    assert.equal(/\bNumber\s*\(/.test(tokensCodeOnly), false);
    assert.equal(/\bparseFloat\s*\(/.test(tokensCodeOnly), false);
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 7. Zero-address payer and recipient rejection", () => {
  it("rejects 0x0000...0000 payer and recipient across table checks, private ledger, trigger, and settlement RPC", () => {
    const zeroAddr = "0x0000000000000000000000000000000000000000";
    const settlementFn = extractFunctionBody(
      migrationSql,
      "public.record_verified_payment_settlement"
    );
    const updateTriggerFn = extractFunctionBody(
      migrationSql,
      "private.enforce_payment_request_update_integrity"
    );

    assert.match(
      migrationSqlNoComments,
      new RegExp(
        `constraint payment_requests_payer_wallet_chk[\\s\\S]*?lower\\(payer_wallet_address\\) <> '${zeroAddr}'`,
        "i"
      )
    );
    assert.match(
      migrationSqlNoComments,
      new RegExp(
        `constraint payment_requests_recipient_wallet_chk[\\s\\S]*?lower\\(recipient_wallet_address\\) <> '${zeroAddr}'`,
        "i"
      )
    );
    assert.match(
      migrationSqlNoComments,
      new RegExp(
        `constraint verified_payment_settlements_payer_chk[\\s\\S]*?lower\\(verified_payer\\) <> '${zeroAddr}'`,
        "i"
      )
    );
    assert.ok(settlementFn.includes(zeroAddr));
    assert.ok(updateTriggerFn.includes(zeroAddr));
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 8. Future block timestamp rejection & pre-expiry settlement policy", () => {
  it("enforces future timestamp upper bound (60s skew), post-expiry rejection, and expired -> paid pre-expiry settlement", () => {
    const settlementFn = extractFunctionBody(
      migrationSql,
      "public.record_verified_payment_settlement"
    );
    const updateTriggerFn = extractFunctionBody(
      migrationSql,
      "private.enforce_payment_request_update_integrity"
    );

    // Table CHECK constraints
    assert.match(
      migrationSqlNoComments,
      /and paid_block_timestamp <= expires_at/i
    );
    assert.match(
      migrationSqlNoComments,
      /and paid_block_timestamp >= \(created_at - interval '60 seconds'\)/i
    );
    assert.match(
      migrationSqlNoComments,
      /and paid_block_timestamp <= \(paid_at \+ interval '60 seconds'\)/i
    );

    // Settlement RPC
    assert.match(
      settlementFn,
      /if v_invoice\.status not in \('pending', 'expired'\) then/i
    );
    assert.match(
      settlementFn,
      /if p_block_timestamp > v_invoice\.expires_at then/i
    );
    assert.match(
      settlementFn,
      /if p_block_timestamp > \(v_now \+ interval '60 seconds'\) then/i
    );

    // Update trigger
    assert.match(
      updateTriggerFn,
      /if new\.paid_block_timestamp > old\.expires_at then/i
    );
    assert.match(
      updateTriggerFn,
      /if new\.paid_block_timestamp > \(v_now \+ interval '60 seconds'\) then/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 9. Paid, cancelled & merchant profile integrity protections", () => {
  it("keeps paid and cancelled terminal, enforces lowercase unique tx_hash, and protects merchant_profiles ownership & public_counter_id", () => {
    const updateTriggerFn = extractFunctionBody(
      migrationSql,
      "private.enforce_payment_request_update_integrity"
    );
    const profileTriggerFn = extractFunctionBody(
      migrationSql,
      "private.guard_merchant_profile_mutations"
    );

    assert.match(
      updateTriggerFn,
      /if old\.status in \('paid', 'cancelled'\) then/i
    );
    assert.match(
      migrationSqlNoComments,
      /constraint payment_requests_tx_hash_key\s+unique \(tx_hash\)/i
    );
    assert.match(
      migrationSqlNoComments,
      /constraint payment_requests_tx_hash_format_chk\s+check \(tx_hash is null or tx_hash ~ '\^0x\[0-9a-f\]\{64\}\$'\)/i
    );
    assert.match(
      profileTriggerFn,
      /\(select auth\.uid\(\)\) is distinct from old\.id[\s\S]*\(select auth\.uid\(\)\) is distinct from new\.id/i
    );
    assert.match(
      profileTriggerFn,
      /if old\.public_counter_id is not null[\s\S]*old\.public_counter_id ~ '\^ctr_\[0-9a-f\]\{32\}\$'[\s\S]*new\.public_counter_id := old\.public_counter_id;/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 10. Counter concurrency & scoped expiry maintenance", () => {
  it("preserves FOR NO KEY UPDATE lock ordering, partial unique index, authenticated counter RPC, and scoped service_role expiry RPC", () => {
    const insertTriggerFn = extractFunctionBody(
      migrationSql,
      "private.enforce_payment_request_insert_integrity"
    );
    const activateFn = extractFunctionBody(
      migrationSql,
      "public.activate_counter_payment_request"
    );
    const expireFn = extractFunctionBody(
      migrationSql,
      "public.expire_due_payment_requests"
    );

    assert.match(
      migrationSqlNoComments,
      /create unique index if not exists payment_requests_one_active_pending_counter_idx[\s\S]*where \(is_active_counter = true and status = 'pending'\)/i
    );
    assert.match(
      insertTriggerFn,
      /from public\.merchant_profiles[\s\S]*for no key update;/i
    );
    assert.match(
      activateFn,
      /from public\.merchant_profiles[\s\S]*for no key update;/i
    );
    assert.match(
      migrationSqlNoComments,
      /revoke all on function public\.activate_counter_payment_request\(text\) from service_role;/i
    );
    assert.match(
      migrationSqlNoComments,
      /grant execute on function public\.activate_counter_payment_request\(text\) to authenticated;/i
    );
    assert.match(expireFn, /for update skip locked/i);
    assert.match(
      migrationSqlNoComments,
      /grant execute on function public\.expire_due_payment_requests\(integer\) to service_role;/i
    );
  });
});

describe("[STATIC SOURCE CHECK — NOT PG RUNTIME] 11. pgcrypto catalog discovery & direct service_role caller classification", () => {
  it("discovers pgcrypto schema from pg_catalog, sets empty search_path, schema-qualifies gen_random_bytes(16) and pg_catalog.encode, and stays SECURITY INVOKER", () => {
    const tokenBlockMatch = migrationSqlNoComments.match(
      /do \$\$[\s\S]*?create or replace function private\.generate_prefixed_token\(p_prefix text\)[\s\S]*?end\s*\$\$;/i
    );
    assert.ok(
      tokenBlockMatch,
      "Expected migration-time DO block defining private.generate_prefixed_token(p_prefix text)."
    );
    const tokenBlock = tokenBlockMatch[0];

    // Catalog discovery & missing-extension guard
    assert.match(
      tokenBlock,
      /from pg_catalog\.pg_extension e[\s\S]*join pg_catalog\.pg_namespace n on n\.oid = e\.extnamespace[\s\S]*where e\.extname = 'pgcrypto'/i
    );
    assert.match(
      tokenBlock,
      /if v_pgcrypto_schema is null then[\s\S]*raise exception/i
    );

    // Function definition inside format(...)
    const fnMatch = tokenBlock.match(
      /create or replace function private\.generate_prefixed_token\(p_prefix text\)[\s\S]*?\$body\$;/i
    );
    assert.ok(fnMatch, "Expected inner private.generate_prefixed_token definition.");
    const fnDef = fnMatch[0];

    assert.match(fnDef, /security invoker/i);
    assert.match(fnDef, /set search_path = ''/i);
    assert.equal(
      /set search_path =[^;\n]*\b(?:public|extensions|pg_temp)\b/i.test(fnDef),
      false,
      "private.generate_prefixed_token must not include public, extensions, or pg_temp in search_path."
    );
    assert.match(
      fnDef,
      /pg_catalog\.encode\(%I\.gen_random_bytes\(16\), 'hex'\)/i
    );
    assert.match(tokenBlock, /pg_catalog\.format\(/i);
    assert.match(fnDef, /p_prefix !~ '\^\[a-z\]\{2,8\}_\$'/);
  });

  it("recognizes direct service_role sessions via coalesce(v_pg_role, session_user) without authorizing arbitrary roles or supabase_auth_admin", () => {
    const callerFn = extractFunctionBody(
      migrationSql,
      "private.classify_mutation_caller"
    );
    const callerCodeOnly = stripSqlComments(callerFn);

    assert.match(
      callerCodeOnly,
      /v_effective_role text := coalesce\(v_pg_role, session_user\);/i
    );
    assert.match(
      callerCodeOnly,
      /if coalesce\(v_jwt_role, 'service_role'\) = 'service_role'[\s\S]*and v_effective_role = 'service_role' then[\s\S]*return 'trusted_server';/i
    );
    assert.equal(
      /supabase_auth_admin/i.test(callerCodeOnly),
      false,
      "supabase_auth_admin must not be authorized automatically in classify_mutation_caller code."
    );
    assert.match(callerCodeOnly, /return 'unauthorized';/i);
  });
});
