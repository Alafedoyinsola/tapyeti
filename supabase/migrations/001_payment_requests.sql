-- TapYeti Milestone 2 (Checkpoint 1 — Second Security Correction Pass):
-- Merchant Payment Requests, NFC Counter Foundation & Verified Settlement Policy
-- Target network: Celo Mainnet (Chain ID 42220)
-- Supported assets: USD₮ (ERC-20, 6 decimals) and native CELO (18 decimals, no token contract)
--
-- EXECUTION & OWNERSHIP ASSUMPTIONS:
--   - Execute manually in the Supabase SQL Editor or via Supabase CLI as the schema/table
--     owner role (typically `postgres`).
--   - All SECURITY DEFINER functions below inherit the migration owner's privileges on
--     `public.merchant_profiles`, `public.payment_requests`, and `private.verified_payment_settlements`.
--   - Application roles (`anon`, `authenticated`, `service_role`) have NO privileges on schema
--     `private`, NO `UPDATE`/`DELETE`/`TRUNCATE` privileges on `public.payment_requests` for
--     `service_role`, and NO `SELECT` privilege on the raw `amount_atomic numeric(78, 0)` column.
--
-- MANDATORY PRE-DEPLOYMENT LIVE DATABASE CHECKS (for `public.merchant_profiles`):
--   Because the original migration that created `public.merchant_profiles` is not in this
--   repository, verify these live database facts BEFORE running this migration:
--     1. Columns exist: `id uuid`, `business_name`, `created_at`, `updated_at`,
--        `wallet_address`, `wallet_verified_at`, `wallet_chain_id`.
--     2. This migration explicitly resets all table- and column-level grants on
--        `public.merchant_profiles` for `PUBLIC`, `anon`, `authenticated`, and `service_role`,
--        re-grants least-privilege access to `authenticated` and `service_role`, and drops
--        the `"Merchants can delete their own profile"` DELETE policy while preserving the
--        existing `merchant_profiles_updated_at` trigger.
--     3. Existing RLS policies on `public.merchant_profiles` permit `authenticated` merchants
--        to `SELECT`, `INSERT`, and `UPDATE` their own row (`id = auth.uid()`), as required
--        by `/dashboard` reads and `saveMerchantProfile` UPSERTs.
--     4. If any `auth.users` signup trigger inserts into `public.merchant_profiles` under
--        `supabase_auth_admin`, update `private.classify_mutation_caller()` before deployment
--        or ensure the trigger runs through an explicitly authorized path.

begin;

create extension if not exists pgcrypto;

-- ============================================================================
-- 0. Private Internal Schema & Security Helpers (Never Exposed via PostgREST)
-- ============================================================================

create schema if not exists private;
revoke all on schema private from public;
revoke all on schema private from anon;
revoke all on schema private from authenticated;
revoke all on schema private from service_role;

-- Generates a cryptographically random prefixed lowercase hex token (128 bits of CSPRNG entropy).
-- Lives in `private` with EXECUTE revoked from all application roles; invoked only by
-- SECURITY DEFINER triggers/functions running as the migration owner.
-- Resolves the installed `pgcrypto` schema from `pg_catalog.pg_extension` at migration time so
-- the function runs with `SET search_path = ''` and calls a schema-qualified `gen_random_bytes(16)`
-- without placing `public`, `extensions`, or `pg_temp` in its `search_path`.
do $$
declare
  v_pgcrypto_schema text;
begin
  select n.nspname
  into v_pgcrypto_schema
  from pg_catalog.pg_extension e
  join pg_catalog.pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto';

  if v_pgcrypto_schema is null then
    raise exception 'Required extension pgcrypto is not installed.'
      using errcode = '0A000';
  end if;

  execute pg_catalog.format(
    $fn$
      create or replace function private.generate_prefixed_token(p_prefix text)
      returns text
      language plpgsql
      volatile
      security invoker
      set search_path = ''
      as $body$
      begin
        if p_prefix is null or p_prefix !~ '^[a-z]{2,8}_$' then
          raise exception 'Invalid token prefix.'
            using errcode = '22023';
        end if;

        return p_prefix || pg_catalog.encode(%I.gen_random_bytes(16), 'hex');
      end;
      $body$;
    $fn$,
    v_pgcrypto_schema
  );
end
$$;

revoke all on function private.generate_prefixed_token(text) from public;
revoke all on function private.generate_prefixed_token(text) from anon;
revoke all on function private.generate_prefixed_token(text) from authenticated;
revoke all on function private.generate_prefixed_token(text) from service_role;

-- Explicitly classifies the caller of a table mutation so non-authenticated roles
-- (such as `anon` or custom database roles) can NEVER fall through into a trusted branch.
-- Inside PostgreSQL SECURITY DEFINER functions/triggers, `current_user` switches to the
-- function owner, whereas `auth.role()`, `current_setting('role', true)`, and `session_user`
-- reflect the actual invoking request/session context.
-- Note: Non-`postgres`/`supabase_admin` migration owners and `supabase_auth_admin` are
-- intentionally NOT authorized automatically; keep any future role additions explicit.
create or replace function private.classify_mutation_caller()
returns text
language plpgsql
stable
security invoker
set search_path = private, public, pg_temp
as $$
declare
  v_jwt_role text := nullif((select auth.role()), '');
  v_pg_role text := nullif(nullif(current_setting('role', true), 'none'), '');
  v_effective_role text := coalesce(v_pg_role, session_user);
begin
  -- 1. Authenticated merchant request via Supabase PostgREST with valid user subject
  if v_jwt_role = 'authenticated'
     and v_pg_role = 'authenticated'
     and (select auth.uid()) is not null then
    return 'authenticated';
  end if;

  -- 2. Trusted backend request via Supabase PostgREST (`SET LOCAL ROLE service_role`)
  --    OR direct PostgreSQL session authenticated as `service_role` (where `role` GUC is `none`),
  --    provided the session is not impersonating an untrusted role.
  if coalesce(v_jwt_role, 'service_role') = 'service_role'
     and v_effective_role = 'service_role' then
    return 'trusted_server';
  end if;

  -- 3. Direct database owner / migration / SQL Editor session (not impersonating untrusted roles)
  if v_jwt_role is null
     and session_user in ('postgres', 'supabase_admin')
     and v_effective_role in ('postgres', 'supabase_admin', 'service_role') then
    return 'trusted_server';
  end if;

  return 'unauthorized';
end;
$$;

revoke all on function private.classify_mutation_caller() from public;
revoke all on function private.classify_mutation_caller() from anon;
revoke all on function private.classify_mutation_caller() from authenticated;
revoke all on function private.classify_mutation_caller() from service_role;

-- ============================================================================
-- 1. Merchant Profile Integrity & Public NFC Counter Identifier
--    Never expose the internal Supabase auth/merchant UUID in public NFC URLs.
-- ============================================================================

-- Verify baseline `public.merchant_profiles` schema preconditions before altering.
do $$
declare
  v_id_type text;
begin
  select format_type(a.atttypid, a.atttypmod)
  into v_id_type
  from pg_attribute a
  where a.attrelid = 'public.merchant_profiles'::regclass
    and a.attname = 'id'
    and not a.attisdropped;

  if v_id_type is distinct from 'uuid' then
    raise exception 'Expected public.merchant_profiles.id to be uuid, found %.', coalesce(v_id_type, 'missing')
      using errcode = '42804';
  end if;
exception
  when undefined_table then
    raise exception 'Required base table public.merchant_profiles does not exist.'
      using errcode = '42P01';
end
$$;

alter table public.merchant_profiles
  add column if not exists public_counter_id text;

update public.merchant_profiles
set public_counter_id = private.generate_prefixed_token('ctr_')
where public_counter_id is null
   or public_counter_id !~ '^ctr_[0-9a-f]{32}$';

-- Default is '' so `authenticated` INSERTs never invoke `private.generate_prefixed_token`
-- directly during column-default evaluation; `trg_guard_merchant_profile_mutations`
-- (SECURITY DEFINER) populates a fresh 128-bit `ctr_` token before NOT NULL and regex
-- CHECK constraints run.
alter table public.merchant_profiles
  alter column public_counter_id set default '',
  alter column public_counter_id set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'merchant_profiles_public_counter_id_format_chk'
      and conrelid = 'public.merchant_profiles'::regclass
  ) then
    alter table public.merchant_profiles
      add constraint merchant_profiles_public_counter_id_format_chk
      check (public_counter_id ~ '^ctr_[0-9a-f]{32}$');
  end if;
end
$$;

create unique index if not exists merchant_profiles_public_counter_id_key
  on public.merchant_profiles (public_counter_id);

-- Enforce least-privilege ACLs on `public.merchant_profiles` after `public_counter_id` exists:
-- 1. Enable RLS and revoke all table-level privileges from `PUBLIC`, `anon`, `authenticated`,
--    and `service_role`.
-- 2. Explicitly revoke all column-level privileges across all eight columns (do not assume
--    table-level revokes clear column-level ACLs such as live `UPDATE (updated_at)`).
-- 3. Grant only the minimum required privileges to `authenticated` (SELECT + INSERT/UPDATE on
--    `id, business_name` to preserve `saveMerchantProfile` UPSERTs) and `service_role`
--    (SELECT + UPDATE on verified wallet columns only), with zero direct access for `anon`
--    or `PUBLIC`. The existing `merchant_profiles_updated_at` trigger continues to populate
--    `updated_at` automatically without caller UPDATE grants on `updated_at`.
-- 4. Remove the legacy DELETE RLS policy while preserving existing SELECT, INSERT, and UPDATE
--    policies.
alter table public.merchant_profiles enable row level security;

revoke all on table public.merchant_profiles from public;
revoke all on table public.merchant_profiles from anon;
revoke all on table public.merchant_profiles from authenticated;
revoke all on table public.merchant_profiles from service_role;

revoke all (
  id,
  business_name,
  created_at,
  updated_at,
  wallet_address,
  wallet_verified_at,
  wallet_chain_id,
  public_counter_id
) on table public.merchant_profiles from public;
revoke all (
  id,
  business_name,
  created_at,
  updated_at,
  wallet_address,
  wallet_verified_at,
  wallet_chain_id,
  public_counter_id
) on table public.merchant_profiles from anon;
revoke all (
  id,
  business_name,
  created_at,
  updated_at,
  wallet_address,
  wallet_verified_at,
  wallet_chain_id,
  public_counter_id
) on table public.merchant_profiles from authenticated;
revoke all (
  id,
  business_name,
  created_at,
  updated_at,
  wallet_address,
  wallet_verified_at,
  wallet_chain_id,
  public_counter_id
) on table public.merchant_profiles from service_role;

grant select on table public.merchant_profiles to authenticated;
grant insert (id, business_name) on public.merchant_profiles to authenticated;
grant update (id, business_name) on public.merchant_profiles to authenticated;

grant select on table public.merchant_profiles to service_role;
grant update (wallet_address, wallet_verified_at, wallet_chain_id)
  on public.merchant_profiles to service_role;

drop policy if exists "Merchants can delete their own profile"
  on public.merchant_profiles;

-- Enforce role, ownership, and counter-ID immutability on merchant_profiles mutations:
-- - `authenticated`: verifies `auth.uid() = new.id` on INSERT and BOTH `auth.uid() = old.id`
--   and `auth.uid() = new.id` on UPDATE; generates fresh `public_counter_id` on INSERT;
--   preserves `id`, `public_counter_id`, and verified wallet columns on UPDATE.
-- - `trusted_server` (service_role / admin): preserves `id` and any existing valid
--   `public_counter_id` unconditionally on UPDATE while permitting verified wallet updates
--   from `/api/wallet/verify`.
-- - Any other role (`anon`, unknown roles): rejected with 42501.
create or replace function private.guard_merchant_profile_mutations()
returns trigger
language plpgsql
security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
begin
  if v_caller = 'authenticated' then
    if tg_op = 'INSERT' then
      if (select auth.uid()) is distinct from new.id then
        raise exception 'Authenticated users may only create their own merchant profile.'
          using errcode = '42501';
      end if;

      new.public_counter_id := private.generate_prefixed_token('ctr_');
      new.wallet_address := null;
      new.wallet_verified_at := null;
      new.wallet_chain_id := null;
    elsif tg_op = 'UPDATE' then
      if (select auth.uid()) is distinct from old.id
         or (select auth.uid()) is distinct from new.id then
        raise exception 'Authenticated users may only update their own merchant profile.'
          using errcode = '42501';
      end if;

      new.id := old.id;
      new.public_counter_id := old.public_counter_id;
      new.wallet_address := old.wallet_address;
      new.wallet_verified_at := old.wallet_verified_at;
      new.wallet_chain_id := old.wallet_chain_id;
    end if;
  elsif v_caller = 'trusted_server' then
    if tg_op = 'INSERT' then
      if new.public_counter_id is null or new.public_counter_id = '' then
        new.public_counter_id := private.generate_prefixed_token('ctr_');
      end if;
    elsif tg_op = 'UPDATE' then
      new.id := old.id;
      -- Never allow overwriting an already-assigned valid public_counter_id (protects
      -- physical NFC stickers already encoded with this merchant's counter URL).
      if old.public_counter_id is not null
         and old.public_counter_id ~ '^ctr_[0-9a-f]{32}$' then
        new.public_counter_id := old.public_counter_id;
      elsif new.public_counter_id is null or new.public_counter_id = '' then
        new.public_counter_id := private.generate_prefixed_token('ctr_');
      end if;
    end if;
  else
    raise exception 'Unauthorized role for merchant profile mutation.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke all on function private.guard_merchant_profile_mutations() from public;
revoke all on function private.guard_merchant_profile_mutations() from anon;
revoke all on function private.guard_merchant_profile_mutations() from authenticated;
revoke all on function private.guard_merchant_profile_mutations() from service_role;

drop trigger if exists trg_guard_merchant_profile_mutations on public.merchant_profiles;
create trigger trg_guard_merchant_profile_mutations
  before insert or update on public.merchant_profiles
  for each row
  execute function private.guard_merchant_profile_mutations();

-- ============================================================================
-- 2. Merchant Payment Requests (Invoices) Table
-- ============================================================================

create table if not exists public.payment_requests (
  id uuid primary key default gen_random_uuid(),
  public_id text not null default '',
  merchant_id uuid not null references public.merchant_profiles(id) on delete restrict,
  -- Trigger-derived snapshots default to '' so callers never pass dummy values; CHECK constraints
  -- ensure '' can never be stored if the BEFORE INSERT trigger were ever bypassed.
  merchant_name_snapshot text not null default '',
  recipient_wallet_address text not null default '',
  chain_id integer not null default 42220,
  asset_symbol text not null,
  token_address text null,
  token_decimals smallint not null,
  amount_display text not null,
  -- Exact uint256-safe numeric column for SQL arithmetic; direct SELECT is NOT granted to
  -- application roles (`authenticated`, `service_role`). Application readers MUST select
  -- `amount_atomic_text` (or call `get_public_payment_request`) to avoid IEEE-754 truncation.
  amount_atomic numeric(78, 0) not null,
  amount_atomic_text text not null generated always as (amount_atomic::text) stored,
  memo text null,
  status text not null default 'pending',
  is_active_counter boolean not null default false,
  expires_at timestamptz not null,
  paid_at timestamptz null,
  paid_block_number bigint null,
  paid_block_timestamp timestamptz null,
  cancelled_at timestamptz null,
  tx_hash text null,
  payer_wallet_address text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint payment_requests_public_id_key
    unique (public_id),

  constraint payment_requests_public_id_format_chk
    check (public_id ~ '^inv_[0-9a-f]{32}$'),

  constraint payment_requests_merchant_name_chk
    check (char_length(btrim(merchant_name_snapshot)) between 2 and 100),

  constraint payment_requests_recipient_wallet_chk
    check (
      recipient_wallet_address ~ '^0x[0-9a-fA-F]{40}$'
      and lower(recipient_wallet_address) <> '0x0000000000000000000000000000000000000000'
    ),

  constraint payment_requests_chain_id_chk
    check (chain_id = 42220),

  constraint payment_requests_asset_symbol_chk
    check (asset_symbol in ('USDT', 'CELO')),

  -- Official Celo Mainnet USD₮ ERC-20 (6 decimals, exact EIP-55 checksum) vs Native CELO (18 decimals, no ERC-20 address)
  constraint payment_requests_asset_config_chk
    check (
      (
        asset_symbol = 'USDT'
        and token_decimals = 6
        and token_address = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e'
      )
      or (
        asset_symbol = 'CELO'
        and token_decimals = 18
        and token_address is null
      )
    ),

  -- Exact uint256-safe base-unit bounds (0 < amount <= 1,000,000 USD₮ or 1,000,000 CELO)
  constraint payment_requests_amount_bounds_chk
    check (
      amount_atomic > 0
      and (
        (asset_symbol = 'USDT' and amount_atomic <= 1000000000000::numeric(78, 0))
        or (asset_symbol = 'CELO' and amount_atomic <= 1000000000000000000000000::numeric(78, 0))
      )
    ),

  -- Self-contained format + exact base-10 arithmetic match (short-circuits regex BEFORE numeric cast,
  -- removing any dependency on PostgreSQL alphabetical CHECK constraint evaluation order).
  constraint payment_requests_amount_consistency_chk
    check (
      case
        when asset_symbol = 'USDT'
             and amount_display ~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,6})?$'
          then (amount_display::numeric * 1000000::numeric) = amount_atomic
        when asset_symbol = 'CELO'
             and amount_display ~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,18})?$'
          then (amount_display::numeric * 1000000000000000000::numeric) = amount_atomic
        else false
      end
    ),

  constraint payment_requests_memo_chk
    check (
      memo is null
      or (char_length(btrim(memo)) >= 1 and char_length(memo) <= 140)
    ),

  constraint payment_requests_status_chk
    check (status in ('pending', 'paid', 'expired', 'cancelled')),

  constraint payment_requests_expiry_chk
    check (expires_at > created_at),

  -- Strict canonical lowercase EVM transaction hash + unique constraint guarantees case-insensitive uniqueness
  constraint payment_requests_tx_hash_key
    unique (tx_hash),

  constraint payment_requests_tx_hash_format_chk
    check (tx_hash is null or tx_hash ~ '^0x[0-9a-f]{64}$'),

  -- Payer must be a valid non-zero EVM wallet address when present
  constraint payment_requests_payer_wallet_chk
    check (
      payer_wallet_address is null
      or (
        payer_wallet_address ~ '^0x[0-9a-fA-F]{40}$'
        and lower(payer_wallet_address) <> '0x0000000000000000000000000000000000000000'
      )
    ),

  constraint payment_requests_paid_block_number_chk
    check (paid_block_number is null or paid_block_number > 0),

  -- Settlement & Block-Time Consistency:
  -- A paid invoice MUST carry verified block metadata where:
  --   1. `paid_block_timestamp <= expires_at` (rejects post-expiry payments)
  --   2. `paid_block_timestamp >= created_at - interval '60 seconds'` (rejects historical replay)
  --   3. `paid_block_timestamp <= paid_at + interval '60 seconds'` (rejects implausible future timestamps)
  constraint payment_requests_settlement_consistency_chk
    check (
      (
        status = 'paid'
        and tx_hash is not null
        and payer_wallet_address is not null
        and paid_at is not null
        and paid_block_number is not null
        and paid_block_timestamp is not null
        and paid_block_timestamp <= expires_at
        and paid_block_timestamp >= (created_at - interval '60 seconds')
        and paid_block_timestamp <= (paid_at + interval '60 seconds')
        and cancelled_at is null
        and is_active_counter = false
      )
      or (
        status = 'cancelled'
        and tx_hash is null
        and payer_wallet_address is null
        and paid_at is null
        and paid_block_number is null
        and paid_block_timestamp is null
        and cancelled_at is not null
        and is_active_counter = false
      )
      or (
        status = 'expired'
        and tx_hash is null
        and payer_wallet_address is null
        and paid_at is null
        and paid_block_number is null
        and paid_block_timestamp is null
        and cancelled_at is null
        and is_active_counter = false
      )
      or (
        status = 'pending'
        and tx_hash is null
        and payer_wallet_address is null
        and paid_at is null
        and paid_block_number is null
        and paid_block_timestamp is null
        and cancelled_at is null
      )
    )
);

-- ============================================================================
-- 2B. Private Append-Only Verified Settlement Ledger (Non-Forgeable DB Gate)
--     Replaces caller-settable GUC authorization with PostgreSQL privilege
--     separation: NO application role (`anon`, `authenticated`, `service_role`)
--     has any privilege on `private` or `private.verified_payment_settlements`.
--     Only `public.record_verified_payment_settlement(...)` (SECURITY DEFINER,
--     owned by the migration owner) can insert records here.
-- ============================================================================

create table if not exists private.verified_payment_settlements (
  id uuid primary key default gen_random_uuid(),
  payment_request_id uuid not null unique references public.payment_requests(id) on delete restrict,
  tx_hash text not null unique,
  verified_chain_id integer not null,
  verified_asset_symbol text not null,
  verified_token_address text null,
  verified_recipient text not null,
  verified_amount_atomic numeric(78, 0) not null,
  verified_payer text not null,
  paid_block_number bigint not null,
  paid_block_timestamp timestamptz not null,
  recorded_at timestamptz not null default now(),

  constraint verified_payment_settlements_tx_hash_chk
    check (tx_hash ~ '^0x[0-9a-f]{64}$'),

  constraint verified_payment_settlements_chain_id_chk
    check (verified_chain_id = 42220),

  constraint verified_payment_settlements_asset_config_chk
    check (
      (
        verified_asset_symbol = 'USDT'
        and verified_token_address = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e'
      )
      or (
        verified_asset_symbol = 'CELO'
        and verified_token_address is null
      )
    ),

  constraint verified_payment_settlements_recipient_chk
    check (
      verified_recipient ~ '^0x[0-9a-fA-F]{40}$'
      and lower(verified_recipient) <> '0x0000000000000000000000000000000000000000'
    ),

  constraint verified_payment_settlements_payer_chk
    check (
      verified_payer ~ '^0x[0-9a-fA-F]{40}$'
      and lower(verified_payer) <> '0x0000000000000000000000000000000000000000'
    ),

  constraint verified_payment_settlements_amount_chk
    check (verified_amount_atomic > 0),

  constraint verified_payment_settlements_block_num_chk
    check (paid_block_number > 0)
);

alter table private.verified_payment_settlements enable row level security;
revoke all on table private.verified_payment_settlements from public;
revoke all on table private.verified_payment_settlements from anon;
revoke all on table private.verified_payment_settlements from authenticated;
revoke all on table private.verified_payment_settlements from service_role;

create or replace function private.prevent_verified_settlement_mutation()
returns trigger
language plpgsql
security definer
set search_path = private, pg_temp
as $$
begin
  raise exception 'Verified payment settlement records are strictly append-only and cannot be modified, deleted, or truncated.'
    using errcode = '42501';
end;
$$;

revoke all on function private.prevent_verified_settlement_mutation() from public;
revoke all on function private.prevent_verified_settlement_mutation() from anon;
revoke all on function private.prevent_verified_settlement_mutation() from authenticated;
revoke all on function private.prevent_verified_settlement_mutation() from service_role;

drop trigger if exists trg_verified_settlements_immutable on private.verified_payment_settlements;
create trigger trg_verified_settlements_immutable
  before update or delete on private.verified_payment_settlements
  for each row
  execute function private.prevent_verified_settlement_mutation();

drop trigger if exists trg_verified_settlements_no_truncate on private.verified_payment_settlements;
create trigger trg_verified_settlements_no_truncate
  before truncate on private.verified_payment_settlements
  for each statement
  execute function private.prevent_verified_settlement_mutation();

-- ============================================================================
-- 3. Indexes & Active Counter Partial Unique Constraint
-- ============================================================================

-- Enforce at most ONE active pending counter payment request per merchant.
create unique index if not exists payment_requests_one_active_pending_counter_idx
  on public.payment_requests (merchant_id)
  where (is_active_counter = true and status = 'pending');

-- Remove redundant lower(tx_hash) index if present (tx_hash is strictly lowercase + UNIQUE).
drop index if exists public.payment_requests_tx_hash_lower_uidx;

create index if not exists payment_requests_merchant_created_idx
  on public.payment_requests (merchant_id, created_at desc);

create index if not exists payment_requests_merchant_status_idx
  on public.payment_requests (merchant_id, status, expires_at);

create index if not exists payment_requests_pending_expiry_idx
  on public.payment_requests (expires_at)
  where (status = 'pending');

-- ============================================================================
-- 4. Server/Database Integrity Triggers (Counter Expiry, Snapshots & Finality)
-- ============================================================================

-- BEFORE INSERT trigger on `payment_requests`:
-- 1. Explicitly authorizes `authenticated` vs `trusted_server` callers (rejecting any other role).
-- 2. Acquires a per-merchant `FOR NO KEY UPDATE` row lock on `merchant_profiles` to serialize
--    concurrent invoice/counter operations for the same merchant without cross-merchant contention.
-- 3. Transitions past-due pending invoices (`expires_at <= now()`) for this merchant to `expired`
--    (`is_active_counter = false`), freeing the active counter slot while still permitting valid
--    pre-expiry onchain payments to settle via `record_verified_payment_settlement(...)`.
-- 4. Snapshots `merchant_name_snapshot` and `recipient_wallet_address` from verified `merchant_profiles`.
create or replace function private.enforce_payment_request_insert_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, private, extensions, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
  v_now timestamptz := now();
  v_business_name text;
  v_wallet_address text;
  v_wallet_verified_at timestamptz;
  v_wallet_chain_id integer;
begin
  if v_caller = 'authenticated' then
    if (select auth.uid()) is distinct from new.merchant_id then
      raise exception 'Authenticated merchants may only create payment requests for their own account.'
        using errcode = '42501';
    end if;

    -- Always generate a fresh server-side non-guessable public invoice ID for browser callers
    new.public_id := private.generate_prefixed_token('inv_');
  elsif v_caller = 'trusted_server' then
    if new.public_id is null or new.public_id = '' then
      new.public_id := private.generate_prefixed_token('inv_');
    end if;
  else
    raise exception 'Unauthorized role for payment request creation.'
      using errcode = '42501';
  end if;

  -- Lock the merchant profile row (`FOR NO KEY UPDATE`) to serialize concurrent counter
  -- invoice creations for this merchant while reading authoritative verified profile state.
  select
    business_name,
    wallet_address,
    wallet_verified_at,
    wallet_chain_id
  into
    v_business_name,
    v_wallet_address,
    v_wallet_verified_at,
    v_wallet_chain_id
  from public.merchant_profiles
  where id = new.merchant_id
  for no key update;

  if not found then
    raise exception 'Merchant profile does not exist.'
      using errcode = 'P0001';
  end if;

  if v_business_name is null or char_length(btrim(v_business_name)) < 2 then
    raise exception 'Merchant business name must be saved before creating payment requests.'
      using errcode = 'P0001';
  end if;

  if v_wallet_address is null
     or v_wallet_verified_at is null
     or v_wallet_chain_id is distinct from 42220
     or lower(btrim(v_wallet_address)) = '0x0000000000000000000000000000000000000000' then
    raise exception 'Merchant must have a verified non-zero Celo Mainnet receiving wallet before creating payment requests.'
      using errcode = 'P0001';
  end if;

  new.created_at := v_now;
  new.updated_at := v_now;

  if new.expires_at is null or new.expires_at <= v_now then
    raise exception 'Payment request expiry must be in the future.'
      using errcode = '22023';
  end if;

  -- Materialize `expired` state on any past-due pending invoices for this merchant so an
  -- expired counter invoice never blocks `payment_requests_one_active_pending_counter_idx`
  -- and is never misrepresented as `cancelled`.
  update public.payment_requests
  set
    status = 'expired',
    is_active_counter = false
  where merchant_id = new.merchant_id
    and status = 'pending'
    and expires_at <= v_now;

  -- Authoritatively snapshot verified profile fields; never trust caller-provided recipient/name.
  new.merchant_name_snapshot := btrim(v_business_name);
  new.recipient_wallet_address := btrim(v_wallet_address);
  new.chain_id := 42220;
  new.status := 'pending';
  new.tx_hash := null;
  new.payer_wallet_address := null;
  new.paid_at := null;
  new.paid_block_number := null;
  new.paid_block_timestamp := null;
  new.cancelled_at := null;

  if new.memo is not null then
    new.memo := nullif(btrim(new.memo), '');
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_payment_request_insert_integrity() from public;
revoke all on function private.enforce_payment_request_insert_integrity() from anon;
revoke all on function private.enforce_payment_request_insert_integrity() from authenticated;
revoke all on function private.enforce_payment_request_insert_integrity() from service_role;

drop trigger if exists trg_payment_requests_before_insert on public.payment_requests;
create trigger trg_payment_requests_before_insert
  before insert on public.payment_requests
  for each row
  execute function private.enforce_payment_request_insert_integrity();

-- BEFORE UPDATE trigger on `payment_requests`:
-- 1. Enforces explicit role classification and immutable payment terms/snapshots.
-- 2. Keeps `paid` and `cancelled` strictly terminal for ALL callers.
-- 3. Does NOT use any caller-settable GUC. Requires a matching immutable record in
--    `private.verified_payment_settlements` (writable ONLY by `record_verified_payment_settlement`)
--    for ANY transition into `status = 'paid'`.
-- 4. Permits the exceptional `expired -> paid` transition ONLY when backed by a matching
--    `private.verified_payment_settlements` record whose block timestamp is <= `old.expires_at`.
-- 5. Enforces zero-address payer rejection and plausible block-timestamp bounds (created_at - 60s
--    <= paid_block_timestamp <= min(expires_at, now() + 60s)).
create or replace function private.enforce_payment_request_update_integrity()
returns trigger
language plpgsql
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
  v_now timestamptz := now();
  v_has_verified_settlement boolean := false;
begin
  if v_caller not in ('authenticated', 'trusted_server') then
    raise exception 'Unauthorized role for payment request update.'
      using errcode = '42501';
  end if;

  -- Core payment terms and snapshots are permanently immutable once created.
  if new.id is distinct from old.id
     or new.public_id is distinct from old.public_id
     or new.merchant_id is distinct from old.merchant_id
     or new.merchant_name_snapshot is distinct from old.merchant_name_snapshot
     or new.recipient_wallet_address is distinct from old.recipient_wallet_address
     or new.chain_id is distinct from old.chain_id
     or new.asset_symbol is distinct from old.asset_symbol
     or new.token_address is distinct from old.token_address
     or new.token_decimals is distinct from old.token_decimals
     or new.amount_display is distinct from old.amount_display
     or new.amount_atomic is distinct from old.amount_atomic
     or new.memo is distinct from old.memo
     or new.expires_at is distinct from old.expires_at
     or new.created_at is distinct from old.created_at then
    raise exception 'Core payment request terms and recipient snapshots are immutable.'
      using errcode = '42501';
  end if;

  -- `paid` and `cancelled` are permanently terminal for every caller, including settlement RPC.
  if old.status in ('paid', 'cancelled') then
    raise exception 'Payment request in terminal status (%) cannot be modified.', old.status
      using errcode = '42501';
  end if;

  if v_caller = 'authenticated' then
    if (select auth.uid()) is distinct from old.merchant_id then
      raise exception 'Not authorized to update this payment request.'
        using errcode = '42501';
    end if;

    if old.status = 'expired' then
      raise exception 'Expired payment requests cannot be modified by merchants.'
        using errcode = '42501';
    end if;

    if new.status = 'cancelled' then
      -- Never misrepresent an already-expired invoice as cancelled.
      if old.expires_at <= v_now then
        raise exception 'Payment request has already expired and cannot be marked cancelled.'
          using errcode = 'P0001';
      end if;

      new.cancelled_at := v_now;
      new.is_active_counter := false;
      new.tx_hash := null;
      new.payer_wallet_address := null;
      new.paid_at := null;
      new.paid_block_number := null;
      new.paid_block_timestamp := null;
    elsif new.status = 'expired' then
      -- Allow materializing `expired` status (releasing the active counter slot) strictly after `expires_at`.
      if old.expires_at > v_now then
        raise exception 'Unexpired payment requests cannot be marked expired; cancel instead.'
          using errcode = 'P0001';
      end if;

      new.is_active_counter := false;
      new.cancelled_at := null;
      new.tx_hash := null;
      new.payer_wallet_address := null;
      new.paid_at := null;
      new.paid_block_number := null;
      new.paid_block_timestamp := null;
    elsif new.status = 'pending' then
      if old.expires_at <= v_now then
        raise exception 'Expired payment requests cannot remain pending; transition to expired instead.'
          using errcode = 'P0001';
      end if;

      new.cancelled_at := null;
      new.tx_hash := null;
      new.payer_wallet_address := null;
      new.paid_at := null;
      new.paid_block_number := null;
      new.paid_block_timestamp := null;
    else
      raise exception 'Merchants cannot mark payment requests as (%) directly.', new.status
        using errcode = '42501';
    end if;
  elsif v_caller = 'trusted_server' then
    if new.status = 'paid' then
      if new.tx_hash is null
         or new.payer_wallet_address is null
         or new.paid_block_number is null
         or new.paid_block_timestamp is null then
        raise exception 'Marking a payment request paid requires verified tx_hash, payer_wallet_address, paid_block_number, and paid_block_timestamp.'
          using errcode = '22023';
      end if;

      -- Canonicalize transaction hash to lowercase and trim payer before structural verification
      new.tx_hash := lower(btrim(new.tx_hash));
      new.payer_wallet_address := btrim(new.payer_wallet_address);

      if lower(new.payer_wallet_address) = '0x0000000000000000000000000000000000000000' then
        raise exception 'Zero address is not a valid payer wallet address.'
          using errcode = '22023';
      end if;

      -- Verify that an immutable settlement authorization record matching every payment term
      -- was written to `private.verified_payment_settlements` by `record_verified_payment_settlement`.
      select exists (
        select 1
        from private.verified_payment_settlements vs
        where vs.payment_request_id = old.id
          and vs.tx_hash = new.tx_hash
          and vs.verified_chain_id = old.chain_id
          and vs.verified_asset_symbol = old.asset_symbol
          and vs.verified_token_address is not distinct from old.token_address
          and lower(vs.verified_recipient) = lower(old.recipient_wallet_address)
          and vs.verified_amount_atomic = old.amount_atomic
          and vs.verified_payer = new.payer_wallet_address
          and vs.paid_block_number = new.paid_block_number
          and vs.paid_block_timestamp = new.paid_block_timestamp
      )
      into v_has_verified_settlement;

      if not v_has_verified_settlement then
        raise exception 'Payment requests may only transition to paid via public.record_verified_payment_settlement(...).'
          using errcode = '42501';
      end if;

      -- Block-Time Settlement Policy enforcement:
      --   1. Confirmed block timestamp <= invoice `expires_at` (allows pre-expiry settlement even if row expired)
      --   2. Confirmed block timestamp >= invoice `created_at - 60s` (blocks pre-invoice tx replay)
      --   3. Confirmed block timestamp <= `now() + 60s` (blocks implausible future timestamps)
      if new.paid_block_timestamp > old.expires_at then
        raise exception 'Confirmed transaction block timestamp (%) exceeds invoice expiry (%).',
          new.paid_block_timestamp, old.expires_at
          using errcode = 'P0001';
      end if;

      if new.paid_block_timestamp < (old.created_at - interval '60 seconds') then
        raise exception 'Confirmed transaction block timestamp (%) predates invoice creation (%).',
          new.paid_block_timestamp, old.created_at
          using errcode = 'P0001';
      end if;

      if new.paid_block_timestamp > (v_now + interval '60 seconds') then
        raise exception 'Confirmed transaction block timestamp (%) is implausibly in the future.',
          new.paid_block_timestamp
          using errcode = 'P0001';
      end if;

      new.paid_at := coalesce(new.paid_at, v_now);
      new.cancelled_at := null;
      new.is_active_counter := false;
    elsif old.status = 'expired' then
      raise exception 'Expired payment requests can only transition to paid through verified pre-expiry settlement.'
        using errcode = '42501';
    elsif new.status = 'expired' then
      if old.expires_at > v_now then
        raise exception 'Cannot mark an unexpired payment request as expired.'
          using errcode = 'P0001';
      end if;

      new.is_active_counter := false;
      new.cancelled_at := null;
      new.tx_hash := null;
      new.payer_wallet_address := null;
      new.paid_at := null;
      new.paid_block_number := null;
      new.paid_block_timestamp := null;
    elsif new.status = 'cancelled' then
      if old.expires_at <= v_now then
        raise exception 'Payment request has already expired and cannot be marked cancelled.'
          using errcode = 'P0001';
      end if;

      new.cancelled_at := coalesce(new.cancelled_at, v_now);
      new.is_active_counter := false;
      new.tx_hash := null;
      new.payer_wallet_address := null;
      new.paid_at := null;
      new.paid_block_number := null;
      new.paid_block_timestamp := null;
    elsif new.status = 'pending' then
      if old.expires_at <= v_now then
        raise exception 'Expired payment requests cannot remain pending.'
          using errcode = 'P0001';
      end if;

      new.cancelled_at := null;
      new.tx_hash := null;
      new.payer_wallet_address := null;
      new.paid_at := null;
      new.paid_block_number := null;
      new.paid_block_timestamp := null;
    else
      raise exception 'Invalid payment request status (%).', new.status
        using errcode = '22023';
    end if;
  end if;

  new.updated_at := v_now;
  return new;
end;
$$;

revoke all on function private.enforce_payment_request_update_integrity() from public;
revoke all on function private.enforce_payment_request_update_integrity() from anon;
revoke all on function private.enforce_payment_request_update_integrity() from authenticated;
revoke all on function private.enforce_payment_request_update_integrity() from service_role;

drop trigger if exists trg_payment_requests_before_update on public.payment_requests;
create trigger trg_payment_requests_before_update
  before update on public.payment_requests
  for each row
  execute function private.enforce_payment_request_update_integrity();

-- Protect invoice history against DELETE (row-level) AND TRUNCATE (statement-level).
-- `DELETE` and `TRUNCATE` are also revoked from all application roles (`anon`, `authenticated`, `service_role`).
create or replace function private.prevent_payment_request_delete()
returns trigger
language plpgsql
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
begin
  if v_caller <> 'trusted_server' then
    raise exception 'Application roles cannot delete payment requests.'
      using errcode = '42501';
  end if;

  if old.status in ('paid', 'cancelled', 'expired') then
    raise exception 'Historical payment requests in status (%) cannot be deleted.', old.status
      using errcode = '42501';
  end if;

  return old;
end;
$$;

revoke all on function private.prevent_payment_request_delete() from public;
revoke all on function private.prevent_payment_request_delete() from anon;
revoke all on function private.prevent_payment_request_delete() from authenticated;
revoke all on function private.prevent_payment_request_delete() from service_role;

drop trigger if exists trg_payment_requests_before_delete on public.payment_requests;
create trigger trg_payment_requests_before_delete
  before delete on public.payment_requests
  for each row
  execute function private.prevent_payment_request_delete();

create or replace function private.prevent_payment_request_truncate()
returns trigger
language plpgsql
security definer
set search_path = private, pg_temp
as $$
begin
  raise exception 'Payment request history cannot be truncated.'
    using errcode = '42501';
end;
$$;

revoke all on function private.prevent_payment_request_truncate() from public;
revoke all on function private.prevent_payment_request_truncate() from anon;
revoke all on function private.prevent_payment_request_truncate() from authenticated;
revoke all on function private.prevent_payment_request_truncate() from service_role;

drop trigger if exists trg_payment_requests_before_truncate on public.payment_requests;
create trigger trg_payment_requests_before_truncate
  before truncate on public.payment_requests
  for each statement
  execute function private.prevent_payment_request_truncate();

-- ============================================================================
-- 5. Concurrency-Safe Counter Slot Management & Scoped Expiry Maintenance
-- ============================================================================

-- Allows an authenticated merchant to atomically expire any past-due counter invoices,
-- unpin any prior active counter invoice, and pin a chosen unexpired pending invoice
-- using the exact same lock order (`merchant_profiles` -> `payment_requests`) as INSERT.
create or replace function public.activate_counter_payment_request(p_public_id text)
returns void
language plpgsql
volatile
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
  v_merchant_id uuid;
  v_now timestamptz := now();
  v_updated_id uuid;
begin
  if v_caller <> 'authenticated' then
    raise exception 'Merchant authentication required.'
      using errcode = '42501';
  end if;

  v_merchant_id := (select auth.uid());

  if p_public_id is null or p_public_id !~ '^inv_[0-9a-f]{32}$' then
    raise exception 'Invalid payment request identifier.'
      using errcode = '22023';
  end if;

  -- Lock merchant profile first (matches INSERT lock ordering, preventing deadlocks)
  perform 1
  from public.merchant_profiles
  where id = v_merchant_id
  for no key update;

  if not found then
    raise exception 'Merchant profile not found.'
      using errcode = 'P0001';
  end if;

  -- 1. Materialize `expired` on any past-due pending invoices for this merchant
  update public.payment_requests
  set
    status = 'expired',
    is_active_counter = false
  where merchant_id = v_merchant_id
    and status = 'pending'
    and expires_at <= v_now;

  -- 2. Unpin any other currently active unexpired counter invoice
  update public.payment_requests
  set is_active_counter = false
  where merchant_id = v_merchant_id
    and status = 'pending'
    and is_active_counter = true
    and public_id <> p_public_id;

  -- 3. Activate the requested unexpired pending invoice
  update public.payment_requests
  set is_active_counter = true
  where merchant_id = v_merchant_id
    and public_id = p_public_id
    and status = 'pending'
    and expires_at > v_now
  returning id into v_updated_id;

  if v_updated_id is null then
    raise exception 'Payment request not found, not pending, or already expired.'
      using errcode = 'P0001';
  end if;
end;
$$;

revoke all on function public.activate_counter_payment_request(text) from public;
revoke all on function public.activate_counter_payment_request(text) from anon;
revoke all on function public.activate_counter_payment_request(text) from service_role;
grant execute on function public.activate_counter_payment_request(text) to authenticated;

-- Narrowly scoped server maintenance RPC so `service_role` can materialize `expired` status
-- on past-due pending invoices without needing direct table-level UPDATE or DELETE privileges.
-- Never modifies `paid`, `cancelled`, or unexpired `pending` invoices, and never deletes rows.
create or replace function public.expire_due_payment_requests(p_limit integer default 500)
returns integer
language plpgsql
volatile
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
  v_now timestamptz := now();
  v_expired_count integer := 0;
begin
  if v_caller <> 'trusted_server' then
    raise exception 'Only trusted server maintenance jobs may expire due payment requests.'
      using errcode = '42501';
  end if;

  if p_limit is null or p_limit < 1 or p_limit > 5000 then
    raise exception 'Expiry batch limit must be between 1 and 5000.'
      using errcode = '22023';
  end if;

  with due_invoices as (
    select id
    from public.payment_requests
    where status = 'pending'
      and expires_at <= v_now
    order by expires_at asc
    limit p_limit
    for update skip locked
  )
  update public.payment_requests pr
  set
    status = 'expired',
    is_active_counter = false
  from due_invoices d
  where pr.id = d.id;

  get diagnostics v_expired_count = row_count;
  return v_expired_count;
end;
$$;

revoke all on function public.expire_due_payment_requests(integer) from public;
revoke all on function public.expire_due_payment_requests(integer) from anon;
revoke all on function public.expire_due_payment_requests(integer) from authenticated;
grant execute on function public.expire_due_payment_requests(integer) to service_role;

-- ============================================================================
-- 6. Authoritative Onchain Settlement Policy & Verification Gate (Future Milestone)
-- ============================================================================
-- ONCHAIN VERIFICATION TRUST BOUNDARY:
--   PostgreSQL CANNOT query Celo Mainnet RPCs natively. Therefore:
--     - `public.record_verified_payment_settlement(...)` is a strict database consistency and
--       privilege-separation gate: it is the ONLY path capable of writing to
--       `private.verified_payment_settlements` and transitioning an invoice to `paid`.
--     - It TRUSTS its `service_role` caller to supply independently verified onchain data.
--     - Browser/customer clients MUST NEVER be allowed to supply trusted settlement metadata
--       (such as `txSucceeded`, `recipient`, `tokenAddress`, `amountAtomic`, `payer`,
--       `blockNumber`, or `blockTimestamp`). The client may submit at most `publicId` and
--       `txHash`; the future server-side verifier MUST fetch the transaction, receipt, and
--       block directly from a trusted Celo Mainnet RPC (`chainId = 42220`) and independently
--       verify ALL 9 fields before invoking this function:
--         1. Chain ID (`42220`, Celo Mainnet)
--         2. Transaction execution success (`receipt.status === 'success'` / `'0x1'`)
--         3. Token contract (`null` for native CELO; `'0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e'` for USD₮)
--         4. Transfer recipient (matches snapshotted `recipient_wallet_address`)
--         5. Exact atomic amount (base-10 integer string matching `amount_atomic`)
--         6. Payer wallet address (actual non-zero onchain sender / smart-wallet account)
--         7. Transaction hash (canonical lowercase `^0x[0-9a-f]{64}$`, globally unique)
--         8. Confirmed block number (`> 0`)
--         9. Actual confirmed block header timestamp (`created_at - 60s <= ts <= min(expires_at, now() + 60s)`)
--
-- Drop any prior numeric-parameter overload if present so only the text-parameter gate exists.
drop function if exists public.record_verified_payment_settlement(
  text, integer, text, text, text, numeric, text, text, boolean, bigint, timestamptz
);

create or replace function public.record_verified_payment_settlement(
  p_public_id text,
  p_verified_chain_id integer,
  p_verified_recipient text,
  p_verified_asset_symbol text,
  p_verified_token_address text,
  p_verified_amount_atomic text,
  p_verified_payer text,
  p_tx_hash text,
  p_tx_succeeded boolean,
  p_block_number bigint,
  p_block_timestamp timestamptz
)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, private, pg_temp
as $$
declare
  v_caller text := private.classify_mutation_caller();
  v_now timestamptz := now();
  v_invoice public.payment_requests%rowtype;
  v_normalized_tx_hash text;
  v_normalized_payer text;
  v_verified_amount_atomic numeric(78, 0);
begin
  if v_caller <> 'trusted_server' then
    raise exception 'Only trusted server verifiers may record payment settlements.'
      using errcode = '42501';
  end if;

  if p_tx_succeeded is distinct from true then
    raise exception 'Cannot settle payment request from an unsuccessful onchain transaction.'
      using errcode = 'P0001';
  end if;

  if p_public_id is null or p_public_id !~ '^inv_[0-9a-f]{32}$' then
    raise exception 'Invalid payment request public_id.'
      using errcode = '22023';
  end if;

  -- Strictly validate base-10 positive integer string (no whitespace, signs, decimals, exponent, or >78 digits)
  if p_verified_amount_atomic is null
     or p_verified_amount_atomic !~ '^[1-9][0-9]{0,77}$' then
    raise exception 'Verified atomic amount must be a positive base-10 integer string without whitespace, signs, decimals, or exponent notation (max 78 digits).'
      using errcode = '22023';
  end if;

  v_verified_amount_atomic := p_verified_amount_atomic::numeric(78, 0);

  v_normalized_tx_hash := lower(btrim(coalesce(p_tx_hash, '')));
  if v_normalized_tx_hash !~ '^0x[0-9a-f]{64}$' then
    raise exception 'Invalid transaction hash format.'
      using errcode = '22023';
  end if;

  v_normalized_payer := btrim(coalesce(p_verified_payer, ''));
  if v_normalized_payer !~ '^0x[0-9a-fA-F]{40}$'
     or lower(v_normalized_payer) = '0x0000000000000000000000000000000000000000' then
    raise exception 'Invalid or zero verified payer wallet address.'
      using errcode = '22023';
  end if;

  if p_block_number is null or p_block_number <= 0 or p_block_timestamp is null then
    raise exception 'Verified block number and block timestamp are required.'
      using errcode = '22023';
  end if;

  select *
  into v_invoice
  from public.payment_requests
  where public_id = p_public_id
  for update;

  if not found then
    raise exception 'Payment request not found.'
      using errcode = 'P0002';
  end if;

  -- Permit settling `pending` or `expired` (when mined on or before `expires_at`),
  -- while keeping `paid` and `cancelled` strictly terminal.
  if v_invoice.status not in ('pending', 'expired') then
    raise exception 'Payment request cannot be settled from terminal status (%).', v_invoice.status
      using errcode = 'P0001';
  end if;

  if p_verified_chain_id is distinct from v_invoice.chain_id then
    raise exception 'Verified chain ID (%) does not match invoice chain ID (%).',
      p_verified_chain_id, v_invoice.chain_id
      using errcode = 'P0001';
  end if;

  if p_verified_recipient is null
     or lower(btrim(p_verified_recipient)) <> lower(v_invoice.recipient_wallet_address) then
    raise exception 'Verified onchain recipient does not match invoice recipient snapshot.'
      using errcode = 'P0001';
  end if;

  if p_verified_asset_symbol is distinct from v_invoice.asset_symbol then
    raise exception 'Verified asset symbol (%) does not match invoice asset (%).',
      p_verified_asset_symbol, v_invoice.asset_symbol
      using errcode = 'P0001';
  end if;

  if v_invoice.token_address is null then
    if p_verified_token_address is not null then
      raise exception 'Native CELO payment request cannot be settled by an ERC-20 token transfer.'
        using errcode = 'P0001';
    end if;
  else
    if p_verified_token_address is null
       or lower(btrim(p_verified_token_address)) <> lower(v_invoice.token_address) then
      raise exception 'Verified token contract does not match invoice token contract.'
        using errcode = 'P0001';
    end if;
  end if;

  if v_verified_amount_atomic <> v_invoice.amount_atomic then
    raise exception 'Verified atomic amount (%) does not match exact invoice atomic amount (%).',
      p_verified_amount_atomic, v_invoice.amount_atomic_text
      using errcode = 'P0001';
  end if;

  if p_block_timestamp > v_invoice.expires_at then
    raise exception 'Transaction block timestamp (%) is after invoice expiry (%).',
      p_block_timestamp, v_invoice.expires_at
      using errcode = 'P0001';
  end if;

  if p_block_timestamp < (v_invoice.created_at - interval '60 seconds') then
    raise exception 'Transaction block timestamp (%) predates invoice creation (%).',
      p_block_timestamp, v_invoice.created_at
      using errcode = 'P0001';
  end if;

  if p_block_timestamp > (v_now + interval '60 seconds') then
    raise exception 'Transaction block timestamp (%) is implausibly in the future.',
      p_block_timestamp
      using errcode = 'P0001';
  end if;

  -- Record the immutable settlement authorization row in `private.verified_payment_settlements`
  -- (accessible ONLY via SECURITY DEFINER owner privileges) before updating `payment_requests`.
  insert into private.verified_payment_settlements (
    payment_request_id,
    tx_hash,
    verified_chain_id,
    verified_asset_symbol,
    verified_token_address,
    verified_recipient,
    verified_amount_atomic,
    verified_payer,
    paid_block_number,
    paid_block_timestamp,
    recorded_at
  )
  values (
    v_invoice.id,
    v_normalized_tx_hash,
    p_verified_chain_id,
    p_verified_asset_symbol,
    v_invoice.token_address,
    v_invoice.recipient_wallet_address,
    v_verified_amount_atomic,
    v_normalized_payer,
    p_block_number,
    p_block_timestamp,
    v_now
  );

  update public.payment_requests
  set
    status = 'paid',
    tx_hash = v_normalized_tx_hash,
    payer_wallet_address = v_normalized_payer,
    paid_block_number = p_block_number,
    paid_block_timestamp = p_block_timestamp,
    paid_at = v_now,
    is_active_counter = false
  where id = v_invoice.id;

  return v_invoice.id;
end;
$$;

revoke all on function public.record_verified_payment_settlement(
  text, integer, text, text, text, text, text, text, boolean, bigint, timestamptz
) from public;
revoke all on function public.record_verified_payment_settlement(
  text, integer, text, text, text, text, text, text, boolean, bigint, timestamptz
) from anon;
revoke all on function public.record_verified_payment_settlement(
  text, integer, text, text, text, text, text, text, boolean, bigint, timestamptz
) from authenticated;
grant execute on function public.record_verified_payment_settlement(
  text, integer, text, text, text, text, text, text, boolean, bigint, timestamptz
) to service_role;

-- ============================================================================
-- 7. Row Level Security & Column-Level Least-Privilege Grants
-- ============================================================================

alter table public.payment_requests enable row level security;

-- Start from zero privileges for every role, including `service_role` (no GRANT ALL,
-- no direct UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER for `service_role`, and no raw
-- `amount_atomic numeric(78, 0)` SELECT exposure for any application role).
revoke all on table public.payment_requests from public;
revoke all on table public.payment_requests from anon;
revoke all on table public.payment_requests from authenticated;
revoke all on table public.payment_requests from service_role;

-- Column-level SELECT omits raw `amount_atomic numeric(78, 0)` and exposes `amount_atomic_text`
-- so PostgREST / JavaScript clients can never accidentally deserialize 18-decimal CELO wei as
-- a lossy IEEE-754 JSON number.
-- IMPORTANT FOR APPLICATION QUERIES (Supabase JS / PostgREST):
--   Every `.from("payment_requests").select(...)` and `.insert(...).select(...)` call MUST
--   explicitly list safe columns (using `amount_atomic_text`). Do NOT use `select('*')`,
--   `.select()`, or `.insert(...).select()` without an explicit safe-column list — PostgREST
--   expands `*` to include the ungranted `amount_atomic` column and fails with `42501`.
grant select (
  id,
  public_id,
  merchant_id,
  merchant_name_snapshot,
  recipient_wallet_address,
  chain_id,
  asset_symbol,
  token_address,
  token_decimals,
  amount_display,
  amount_atomic_text,
  memo,
  status,
  is_active_counter,
  expires_at,
  paid_at,
  paid_block_number,
  paid_block_timestamp,
  cancelled_at,
  tx_hash,
  payer_wallet_address,
  created_at,
  updated_at
) on public.payment_requests to authenticated, service_role;

-- Narrow column-level INSERT for invoice creation (snapshots and settlement fields are
-- trigger-derived; BEFORE INSERT trigger always forces `status = 'pending'`).
grant insert (
  merchant_id,
  chain_id,
  asset_symbol,
  token_address,
  token_decimals,
  amount_display,
  amount_atomic,
  memo,
  status,
  is_active_counter,
  expires_at
) on public.payment_requests to authenticated, service_role;

-- Merchants may only update `status` directly (to cancelled/expired on their own pending
-- invoices; the BEFORE UPDATE trigger automatically clears `is_active_counter = false`).
-- Counter activation/switching MUST go through `public.activate_counter_payment_request(...)`
-- (SECURITY DEFINER), which enforces `FOR NO KEY UPDATE` lock ordering and expired-slot cleanup.
-- `service_role` receives ZERO direct UPDATE, DELETE, or TRUNCATE grants: settlements MUST go
-- through `record_verified_payment_settlement(...)` and batch expiry MUST go through
-- `expire_due_payment_requests(...)`.
grant update (
  status
) on public.payment_requests to authenticated;

drop policy if exists "Merchants can view own payment requests" on public.payment_requests;
create policy "Merchants can view own payment requests"
  on public.payment_requests
  for select
  to authenticated
  using ((select auth.uid()) = merchant_id);

drop policy if exists "Merchants can create own payment requests" on public.payment_requests;
create policy "Merchants can create own payment requests"
  on public.payment_requests
  for insert
  to authenticated
  with check (
    (select auth.uid()) = merchant_id
    and status = 'pending'
    and tx_hash is null
    and payer_wallet_address is null
    and paid_at is null
    and paid_block_number is null
    and paid_block_timestamp is null
  );

drop policy if exists "Merchants can update own pending payment requests" on public.payment_requests;
create policy "Merchants can update own pending payment requests"
  on public.payment_requests
  for update
  to authenticated
  using (
    (select auth.uid()) = merchant_id
    and status = 'pending'
  )
  with check (
    (select auth.uid()) = merchant_id
    and status in ('pending', 'cancelled', 'expired')
  );

-- ============================================================================
-- 8. Safe Public Checkout Read RPCs (Zero Exposure of Merchant UUIDs or Emails)
-- ============================================================================

create or replace function public.get_public_payment_request(p_public_id text)
returns table (
  public_id text,
  merchant_name text,
  recipient_wallet_address text,
  chain_id integer,
  asset_symbol text,
  token_address text,
  token_decimals smallint,
  amount_display text,
  amount_atomic text,
  memo text,
  status text,
  expires_at timestamptz,
  paid_at timestamptz,
  tx_hash text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    pr.public_id,
    pr.merchant_name_snapshot as merchant_name,
    pr.recipient_wallet_address,
    pr.chain_id,
    pr.asset_symbol,
    pr.token_address,
    pr.token_decimals,
    pr.amount_display,
    pr.amount_atomic_text as amount_atomic,
    pr.memo,
    case
      when pr.status = 'pending' and pr.expires_at <= now() then 'expired'
      else pr.status
    end as status,
    pr.expires_at,
    pr.paid_at,
    pr.tx_hash
  from public.payment_requests pr
  where p_public_id ~ '^inv_[0-9a-f]{32}$'
    and pr.public_id = p_public_id
  limit 1;
$$;

create or replace function public.get_public_counter_checkout(p_public_counter_id text)
returns table (
  public_counter_id text,
  merchant_name text,
  active_invoice_public_id text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    mp.public_counter_id,
    btrim(mp.business_name) as merchant_name,
    (
      select pr.public_id
      from public.payment_requests pr
      where pr.merchant_id = mp.id
        and pr.is_active_counter = true
        and pr.status = 'pending'
        and pr.expires_at > now()
      order by pr.created_at desc
      limit 1
    ) as active_invoice_public_id
  from public.merchant_profiles mp
  where p_public_counter_id ~ '^ctr_[0-9a-f]{32}$'
    and mp.public_counter_id = p_public_counter_id
    and mp.business_name is not null
    and char_length(btrim(mp.business_name)) between 2 and 100
    and mp.wallet_address is not null
    and mp.wallet_verified_at is not null
    and mp.wallet_chain_id = 42220
  limit 1;
$$;

revoke all on function public.get_public_payment_request(text) from public;
grant execute on function public.get_public_payment_request(text) to anon, authenticated, service_role;

revoke all on function public.get_public_counter_checkout(text) from public;
grant execute on function public.get_public_counter_checkout(text) to anon, authenticated, service_role;

-- ============================================================================
-- 9. Clean Up Legacy Public Internal Functions (Moved to `private` Schema)
-- ============================================================================

drop function if exists public.generate_prefixed_token(text);
drop function if exists public.classify_mutation_caller();
drop function if exists public.guard_merchant_profile_mutations();
drop function if exists public.enforce_payment_request_insert_integrity();
drop function if exists public.enforce_payment_request_update_integrity();
drop function if exists public.prevent_paid_payment_request_delete();

commit;
