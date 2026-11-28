import {
  toDataSuffix,
  withAttribution,
  type AttributableClient,
} from "@celo/attribution-tags";

/**
 * Assigned Celo hackathon / Loops House ("Agents Open for Business") ERC-8021
 * attribution tag for TapYeti on Celo Mainnet (Chain ID 42220).
 */
export const TAPYETI_EVENT_ATTRIBUTION_TAG = "celo_43f4a9848a4b" as const;

/** Existing TapYeti application attribution code preserved for Altana SDK. */
export const TAPYETI_APP_ATTRIBUTION_CODE = "tapyeti" as const;

/**
 * Combined ERC-8021 app codes passed to `@altananetwork/sdk` `createClient` so
 * Altana transactions emit `altana,tapyeti,celo_43f4a9848a4b`.
 */
export const TAPYETI_ALTANA_APP_CODES = [
  TAPYETI_APP_ATTRIBUTION_CODE,
  TAPYETI_EVENT_ATTRIBUTION_TAG,
] as const;

/** Precomputed ERC-8021 Schema 0 calldata suffix for Browser Wallet transactions. */
export const TAPYETI_ATTRIBUTION_DATA_SUFFIX = toDataSuffix(
  TAPYETI_EVENT_ATTRIBUTION_TAG
);

/**
 * Extends a viem WalletClient with TapYeti's assigned Celo ERC-8021 attribution
 * tag so every `writeContract` (USD₮) and `sendTransaction` (native CELO) call
 * carries `celo_43f4a9848a4b` without bypassing payment security guards.
 */
export function tapYetiWalletAttribution<C extends AttributableClient>(
  client: C
) {
  return withAttribution(TAPYETI_EVENT_ATTRIBUTION_TAG)(client);
}
