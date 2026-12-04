-- TapYeti: add cNGN (Compliant Naira) as a third payment asset
-- Target network: Celo Mainnet (Chain ID 42220)
--
-- cNGN: ERC-20, 6 decimals (1 cNGN = ₦1), official contract
--   0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f (EIP-55 checksum)
-- Per-invoice maximum: 10,000,000 cNGN (10,000,000,000,000 atomic units).
--
-- RUN ORDER: after 001_payment_requests.sql, once, in the Supabase SQL Editor as
-- `postgres` (the table owner), then refresh the PostgREST schema cache:
--     NOTIFY pgrst, 'reload schema';
--
-- WHAT THIS CHANGES: only the asset-specific CHECK constraints on
-- `public.payment_requests` and `private.verified_payment_settlements`. Each is
-- dropped and re-added as a strict superset that keeps the existing USD₮ and
-- native CELO rules byte-for-byte and adds one cNGN branch. Existing rows remain
-- valid, so re-validation on ADD CONSTRAINT succeeds. No functions, triggers,
-- grants or RLS policies change: the settlement RPC already compares the
-- verified token address against each invoice's own `token_address` snapshot.
--
-- Idempotent: safe to re-run.

begin;

-- ---------------------------------------------------------------------------
-- public.payment_requests
-- ---------------------------------------------------------------------------

alter table public.payment_requests
  drop constraint if exists payment_requests_asset_symbol_chk;
alter table public.payment_requests
  add constraint payment_requests_asset_symbol_chk
    check (asset_symbol in ('USDT', 'CELO', 'CNGN'));

alter table public.payment_requests
  drop constraint if exists payment_requests_asset_config_chk;
alter table public.payment_requests
  add constraint payment_requests_asset_config_chk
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
      or (
        asset_symbol = 'CNGN'
        and token_decimals = 6
        and token_address = '0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f'
      )
    );

alter table public.payment_requests
  drop constraint if exists payment_requests_amount_bounds_chk;
alter table public.payment_requests
  add constraint payment_requests_amount_bounds_chk
    check (
      amount_atomic > 0
      and (
        (asset_symbol = 'USDT' and amount_atomic <= 1000000000000::numeric(78, 0))
        or (asset_symbol = 'CELO' and amount_atomic <= 1000000000000000000000000::numeric(78, 0))
        or (asset_symbol = 'CNGN' and amount_atomic <= 10000000000000::numeric(78, 0))
      )
    );

alter table public.payment_requests
  drop constraint if exists payment_requests_amount_consistency_chk;
alter table public.payment_requests
  add constraint payment_requests_amount_consistency_chk
    check (
      case
        when asset_symbol = 'USDT'
             and amount_display ~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,6})?$'
          then (amount_display::numeric * 1000000::numeric) = amount_atomic
        when asset_symbol = 'CELO'
             and amount_display ~ '^(0|[1-9][0-9]{0,6})(\.[0-9]{1,18})?$'
          then (amount_display::numeric * 1000000000000000000::numeric) = amount_atomic
        when asset_symbol = 'CNGN'
             and amount_display ~ '^(0|[1-9][0-9]{0,7})(\.[0-9]{1,6})?$'
          then (amount_display::numeric * 1000000::numeric) = amount_atomic
        else false
      end
    );

-- ---------------------------------------------------------------------------
-- private.verified_payment_settlements
-- ---------------------------------------------------------------------------

alter table private.verified_payment_settlements
  drop constraint if exists verified_payment_settlements_asset_config_chk;
alter table private.verified_payment_settlements
  add constraint verified_payment_settlements_asset_config_chk
    check (
      (
        verified_asset_symbol = 'USDT'
        and verified_token_address = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e'
      )
      or (
        verified_asset_symbol = 'CELO'
        and verified_token_address is null
      )
      or (
        verified_asset_symbol = 'CNGN'
        and verified_token_address = '0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f'
      )
    );

commit;
