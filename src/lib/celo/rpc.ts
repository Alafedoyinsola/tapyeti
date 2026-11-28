import {
  createPublicClient,
  fallback,
  http,
  verifyMessage as verifyEoaMessage,
  type Address,
  type Hex,
} from "viem";
import { celo } from "viem/chains";
import { CELO_MAINNET_CHAIN_ID } from "./tokens.ts";

export const CELO_DEFAULT_PRIMARY_RPC_URL = "https://forno.celo.org";
export const CELO_DEFAULT_SECONDARY_RPC_URL = "https://celo-rpc.publicnode.com";
export const CELO_RPC_TIMEOUT_MS = 10_000;

function normalizeRpcUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

    if (!isHttps && !isLocalHttp) {
      return null;
    }

    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Resolves deduplicated Celo Mainnet (Chain ID 42220) RPC endpoints in strict priority order:
 * 1. Configured `CELO_RPC_URL` (if valid HTTPS or localhost URL)
 * 2. `https://forno.celo.org`
 * 3. `https://celo-rpc.publicnode.com`
 */
export function resolveCeloRpcUrls(
  configuredRpcUrl: string | null | undefined = process.env.CELO_RPC_URL
): readonly string[] {
  const candidates = [
    normalizeRpcUrl(configuredRpcUrl),
    CELO_DEFAULT_PRIMARY_RPC_URL,
    CELO_DEFAULT_SECONDARY_RPC_URL,
  ];

  const unique: string[] = [];
  for (const candidate of candidates) {
    if (candidate && !unique.includes(candidate)) {
      unique.push(candidate);
    }
  }

  return unique;
}

/**
 * Creates a Celo Mainnet (Chain ID 42220) viem PublicClient configured with ordered
 * multi-endpoint fallback (`CELO_RPC_URL` -> `forno.celo.org` -> `celo-rpc.publicnode.com`).
 */
export function createCeloPublicClient(options?: {
  readonly configuredRpcUrl?: string | null;
  readonly rpcUrls?: readonly string[];
  readonly timeoutMs?: number;
}) {
  const timeout = options?.timeoutMs ?? CELO_RPC_TIMEOUT_MS;
  const urls = options?.rpcUrls
    ? options.rpcUrls
        .map((url) => normalizeRpcUrl(url))
        .filter((url): url is string => url !== null)
    : resolveCeloRpcUrls(options?.configuredRpcUrl);

  if (urls.length === 0) {
    throw new Error("At least one valid Celo Mainnet RPC URL is required.");
  }

  const transports = urls.map((url) =>
    http(url, {
      timeout,
      // Fail over immediately to the next fallback transport on endpoint failure.
      retryCount: 0,
    })
  );

  return createPublicClient({
    chain: celo,
    transport: fallback(transports, { rank: false }),
  });
}

export type CeloPublicClient = ReturnType<typeof createCeloPublicClient>;

export type WalletSignatureVerificationResult =
  | { readonly ok: true; readonly valid: boolean }
  | { readonly ok: false; readonly reason: "chain_mismatch" | "rpc_error" };

/**
 * Verifies an EOA or ERC-1271 / ERC-6492 smart-wallet signature on Celo Mainnet (Chain ID 42220).
 * - First attempts pure cryptographic EOA signature recovery (no RPC required when valid).
 * - For any non-EOA / RPC-backed smart-wallet verification, ALWAYS verifies the live RPC
 *   `eth_chainId` equals `42220` BEFORE accepting any contract-verified signature.
 * - Never converts an RPC error, malformed RPC response, or wrong-chain response into a valid signature.
 */
export async function verifyCeloWalletSignature(params: {
  readonly address: Address;
  readonly message: string;
  readonly signature: Hex;
  readonly client?: Pick<CeloPublicClient, "chain" | "verifyMessage" | "getChainId">;
}): Promise<WalletSignatureVerificationResult> {
  const client = params.client ?? createCeloPublicClient();

  if (client.chain?.id !== CELO_MAINNET_CHAIN_ID) {
    return { ok: false, reason: "chain_mismatch" };
  }

  // 1. Pure local cryptographic EOA check (preserves EOA verification without RPC dependency).
  try {
    const validEoa = await verifyEoaMessage({
      address: params.address,
      message: params.message,
      signature: params.signature,
    });
    if (validEoa === true) {
      return { ok: true, valid: true };
    }
  } catch {
    // Non-65-byte or smart-wallet signatures legitimately fail local ECDSA recovery;
    // proceed to live Celo Mainnet RPC verification below.
  }

  // 2. Establish live RPC chain ID === 42220 BEFORE accepting any RPC-backed smart-wallet result.
  let liveChainId: number;
  try {
    liveChainId = await client.getChainId();
  } catch {
    return { ok: false, reason: "rpc_error" };
  }

  if (liveChainId !== CELO_MAINNET_CHAIN_ID) {
    return { ok: false, reason: "chain_mismatch" };
  }

  // 3. Verify ERC-1271 / ERC-6492 smart-wallet signature on the confirmed Celo Mainnet client.
  try {
    const valid = await client.verifyMessage({
      address: params.address,
      message: params.message,
      signature: params.signature,
    });

    return { ok: true, valid: valid === true };
  } catch {
    return { ok: false, reason: "rpc_error" };
  }
}
