import {
  CELO,
  ERC8004_ADDRESSES,
  NATIVE_TOKEN,
  RELAY_URL,
  attributionCodes,
  encodeErc8004AgentUri,
  erc8004RegisterPermissions,
  erc8004Registry,
  withErc8004Registration,
  type CallPermission,
  type Erc8004RegistrationFile,
  type SessionPermissions,
} from "@altananetwork/sdk";
import { getAddress, isAddress, type Address } from "viem";
import {
  CELO_MAINNET_CHAIN_ID,
  CELO_MAINNET_USDT_ADDRESS,
  type AssetSymbol,
} from "../celo/tokens.ts";
import {
  TAPYETI_ALTANA_APP_CODES,
  TAPYETI_APP_ATTRIBUTION_CODE,
  TAPYETI_EVENT_ATTRIBUTION_TAG,
} from "../celo/attribution.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export { TAPYETI_ALTANA_APP_CODES, TAPYETI_EVENT_ATTRIBUTION_TAG };
export const TAPYETI_ALTANA_APP_CODE = TAPYETI_APP_ATTRIBUTION_CODE;
/**
 * Celo Mainnet, set up on Celo only.
 *
 * The SDK's CELO config also sets every new wallet up on Ethereum
 * (`provisionAlso: [ETHEREUM]`) so it could act there later. TapYeti only ever
 * uses Celo, and Celo keeps its own KeyStore, so that step adds nothing for
 * us; when the relay's Ethereum setup fails (`wallet_upgradeAccount` on chain
 * 1), it blocked wallet creation entirely. Leaving it out only means a wallet
 * created here cannot later be used on Ethereum.
 */
export const TAPYETI_ALTANA_NETWORK = { ...CELO, provisionAlso: [] } as const;
export const TAPYETI_ERC8004_REGISTRY: Address = getAddress(
  erc8004Registry(CELO_MAINNET_CHAIN_ID)
);

/**
 * Builds strictly least-privilege Altana onchain session-key permissions scoped to a single
 * TapYeti checkout payment on Celo Mainnet (Chain ID 42220):
 * - For USD₮: locked to `CELO_MAINNET_USDT_ADDRESS` + `transfer(address,uint256)` selector only,
 *   with a spend cap equal to the exact invoice atomic amount.
 * - For native CELO: locked to the verified merchant recipient address only, with a native
 *   spend cap equal to the exact invoice wei amount.
 * Never grants blanket token approvals or unrestricted call targets.
 */
export function buildTapYetiPaymentSessionPermissions(params: {
  readonly assetSymbol: AssetSymbol;
  readonly recipientAddress: string;
  readonly amountAtomic: bigint;
}): SessionPermissions {
  if (
    !isAddress(params.recipientAddress) ||
    params.recipientAddress.toLowerCase() === ZERO_ADDRESS
  ) {
    throw new Error("Recipient wallet address must be a valid non-zero EVM address.");
  }

  if (params.amountAtomic <= BigInt(0)) {
    throw new Error("Session spend limit must be greater than zero.");
  }

  const recipient = getAddress(params.recipientAddress);

  if (params.assetSymbol === "USDT") {
    return {
      calls: [
        {
          to: CELO_MAINNET_USDT_ADDRESS,
          signature: "transfer(address,uint256)",
        },
      ],
      spend: [
        {
          token: CELO_MAINNET_USDT_ADDRESS,
          limit: params.amountAtomic,
          period: "day",
        },
      ],
    };
  }

  return {
    calls: [{ to: recipient }],
    spend: [
      {
        token: NATIVE_TOKEN,
        limit: params.amountAtomic,
        period: "day",
      },
    ],
  };
}

/**
 * Returns the strictly selector-scoped ERC-8004 registration permissions on Celo Mainnet (42220):
 * permits ONLY `register(string,(string,bytes)[])` and `setAgentURI(uint256,string)` on the
 * canonical ERC-8004 registry (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`) so a session key
 * can never transfer the identity NFT or set persistent approvals.
 */
export function getTapYetiErc8004RegistrationPermissions(): readonly CallPermission[] {
  return erc8004RegisterPermissions(CELO_MAINNET_CHAIN_ID);
}

/**
 * Builds TapYeti's canonical ERC-8004 registration record for Celo Mainnet (42220).
 * Phase 1 uses `registrations: []`; Phase 2 embeds the minted `agentId` via `finalizeTapYetiAgentIdentityUri`.
 */
export function buildTapYetiAgentIdentityRecord(params: {
  readonly appUrl: string;
  readonly merchantName?: string;
}): Erc8004RegistrationFile {
  const baseUrl = params.appUrl.replace(/\/+$/, "");

  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: params.merchantName
      ? `TapYeti Counter — ${params.merchantName}`
      : "TapYeti Contactless Celo Checkout",
    description:
      "Non-custodial NFC and QR merchant checkout on Celo Mainnet (USD₮ and native CELO) with explicit customer wallet confirmation and independent backend RPC settlement verification.",
    services: [
      {
        name: "web",
        endpoint: baseUrl,
      },
    ],
    registrations: [],
  };
}

export function encodeTapYetiAgentIdentityUri(
  record: Erc8004RegistrationFile
): string {
  return encodeErc8004AgentUri(record);
}

export function finalizeTapYetiAgentIdentityUri(
  record: Erc8004RegistrationFile,
  agentId: bigint
): string {
  return encodeErc8004AgentUri(
    withErc8004Registration(record, agentId, CELO_MAINNET_CHAIN_ID)
  );
}

export function getAltanaCeloConfigSummary() {
  return {
    chainId: CELO.chainId,
    keyStore: CELO.keyStore,
    keyStoreController: CELO.keyStoreController,
    relayUrl: RELAY_URL,
    explorer: CELO.explorer,
    erc8004Registry: ERC8004_ADDRESSES[CELO_MAINNET_CHAIN_ID],
    attributionCodes: attributionCodes(TAPYETI_ALTANA_APP_CODES),
  } as const;
}
