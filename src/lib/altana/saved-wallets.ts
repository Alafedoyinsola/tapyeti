import { getAddress, isAddress, type Address, type Hex } from "viem";

/**
 * Remembers which Altana passkey wallets a customer has used on this device,
 * so they can find, fund and reopen the same wallet instead of creating a new
 * empty one each time.
 *
 * Stored per wallet: the public address and, when available, the passkey's
 * PUBLIC credential (credential ID + P-256 public key + rpId). Nothing here
 * can sign: every signature still needs the device passkey (biometric/PIN).
 *
 * Why the credential is kept: an Altana wallet registers its passkey on chain
 * only with its first transaction. Until then `recoverFromPasskey` cannot
 * rebuild the signer from chain state, so without this record a funded but
 * not-yet-activated wallet could not be reopened after the page closes.
 */

export const SAVED_ALTANA_WALLETS_KEY = "tapyeti:altana:saved-wallets:v1";
export const SAVED_ALTANA_WALLETS_EVENT = "tapyeti:altana-saved-wallets";
export const MAX_SAVED_ALTANA_WALLETS = 5;

export type SavedPasskeyCredential = {
  readonly kind: "webauthn";
  /** base64url WebAuthn credential ID. */
  readonly id: string;
  /** Flat P-256 public key (x || y), 64 bytes. */
  readonly publicKey: Hex;
  readonly rpId?: string;
};

export type SavedAltanaWallet = {
  readonly address: Address;
  readonly lastUsedAt: string;
  readonly credential?: SavedPasskeyCredential;
};

/**
 * Accepts only a public WebAuthn credential. Anything else (including the
 * SDK's "headless" test credential, which carries a private key) is refused.
 */
export function toSavedPasskeyCredential(
  value: unknown
): SavedPasskeyCredential | null {
  if (!value || typeof value !== "object") return null;
  const { kind, id, publicKey, rpId } = value as Record<string, unknown>;
  if (kind !== "webauthn") return null;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,1024}$/.test(id)) {
    return null;
  }
  if (typeof publicKey !== "string" || !/^0x[0-9a-fA-F]{128}$/.test(publicKey)) {
    return null;
  }
  if (
    rpId !== undefined &&
    (typeof rpId !== "string" || !/^[a-z0-9.-]{1,253}$/i.test(rpId))
  ) {
    return null;
  }
  return {
    kind: "webauthn",
    id,
    publicKey: publicKey as Hex,
    ...(typeof rpId === "string" ? { rpId } : {}),
  };
}

/**
 * The Altana SDK's recoverFromPasskey error for a wallet that has not made
 * its first transaction names the wallet address; returns it, or null.
 */
export function parseUnactivatedWalletAddress(message: string): Address | null {
  const match =
    /resolves to wallet (0x[0-9a-fA-F]{40}), but that wallet has no keys registered/.exec(
      message
    );
  return match && isAddress(match[1]) ? getAddress(match[1]) : null;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function getLocalStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Parses the stored list, dropping anything malformed. Most recent first. */
export function parseSavedAltanaWallets(
  raw: string | null | undefined
): SavedAltanaWallet[] {
  if (!raw) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];

  const seen = new Set<string>();
  const wallets: SavedAltanaWallet[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const { address, lastUsedAt, credential } = item as Record<string, unknown>;
    if (typeof address !== "string" || !isAddress(address)) continue;
    if (typeof lastUsedAt !== "string" || Number.isNaN(Date.parse(lastUsedAt))) {
      continue;
    }
    const checksummed = getAddress(address);
    if (seen.has(checksummed)) continue;
    seen.add(checksummed);
    const savedCredential = toSavedPasskeyCredential(credential);
    wallets.push({
      address: checksummed,
      lastUsedAt,
      ...(savedCredential ? { credential: savedCredential } : {}),
    });
  }
  return wallets
    .sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt))
    .slice(0, MAX_SAVED_ALTANA_WALLETS);
}

/** Returns the list with `address` moved to the front (added if new). */
export function upsertSavedAltanaWallet(
  wallets: readonly SavedAltanaWallet[],
  address: string,
  now: Date = new Date(),
  credential?: unknown
): SavedAltanaWallet[] {
  const checksummed = getAddress(address);
  const savedCredential =
    toSavedPasskeyCredential(credential) ??
    wallets.find((w) => w.address === checksummed)?.credential;
  return [
    {
      address: checksummed,
      lastUsedAt: now.toISOString(),
      ...(savedCredential ? { credential: savedCredential } : {}),
    },
    ...wallets.filter((w) => w.address !== checksummed),
  ].slice(0, MAX_SAVED_ALTANA_WALLETS);
}

function writeSavedAltanaWallets(
  wallets: readonly SavedAltanaWallet[],
  storage: StorageLike | null
): void {
  if (!storage) return;
  try {
    if (wallets.length === 0) {
      storage.removeItem(SAVED_ALTANA_WALLETS_KEY);
    } else {
      storage.setItem(SAVED_ALTANA_WALLETS_KEY, JSON.stringify(wallets));
    }
  } catch {
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SAVED_ALTANA_WALLETS_EVENT));
  }
}

export function readSavedAltanaWalletsRaw(
  storage: StorageLike | null = getLocalStorage()
): string | null {
  try {
    return storage?.getItem(SAVED_ALTANA_WALLETS_KEY) ?? null;
  } catch {
    return null;
  }
}

export function rememberAltanaWallet(
  address: string,
  credential?: unknown,
  storage: StorageLike | null = getLocalStorage()
): void {
  if (!isAddress(address)) return;
  const current = parseSavedAltanaWallets(readSavedAltanaWalletsRaw(storage));
  writeSavedAltanaWallets(
    upsertSavedAltanaWallet(current, address, new Date(), credential),
    storage
  );
}

export function forgetAltanaWallet(
  address: string,
  storage: StorageLike | null = getLocalStorage()
): void {
  if (!isAddress(address)) return;
  const checksummed = getAddress(address);
  const current = parseSavedAltanaWallets(readSavedAltanaWalletsRaw(storage));
  writeSavedAltanaWallets(
    current.filter((w) => w.address !== checksummed),
    storage
  );
}

/** For useSyncExternalStore: fires on changes from this tab and other tabs. */
export function subscribeSavedAltanaWallets(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SAVED_ALTANA_WALLETS_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(SAVED_ALTANA_WALLETS_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(SAVED_ALTANA_WALLETS_EVENT, onChange);
  };
}

function collectErrorMessages(err: unknown, depth = 0): string[] {
  if (depth > 4 || err === null || err === undefined) return [];
  if (typeof err === "string") return [err];
  if (typeof err !== "object") return [];
  const { message, details, cause } = err as {
    message?: unknown;
    details?: unknown;
    cause?: unknown;
  };
  return [
    ...(typeof message === "string" ? [message] : []),
    ...(typeof details === "string" ? [details] : []),
    ...collectErrorMessages(cause, depth + 1),
  ];
}

export const ALTANA_WALLET_SETUP_FAILED_MESSAGE =
  "Altana's service couldn't finish setting up your wallet. Nothing was charged and no funds moved. " +
  "Delete the \"TapYeti Celo Wallet\" passkey that was just created on your phone (it can't be used), " +
  "then try again later, or pay with MetaMask, Trust Wallet or MiniPay instead.";

/**
 * Creating a passkey wallet makes the passkey first, then asks Altana's relay
 * to set the wallet up (`wallet_upgradeAccount`) on each network. When the
 * relay fails at that step the passkey already exists but the wallet can
 * never be used. Returns a plain-language message for that case, else null.
 */
export function describeAltanaWalletSetupError(err: unknown): string | null {
  const text = collectErrorMessages(err).join("\n").toLowerCase();
  if (
    text.includes("wallet_upgradeaccount") ||
    (text.includes("relay.altana.network") && text.includes("internal error"))
  ) {
    return ALTANA_WALLET_SETUP_FAILED_MESSAGE;
  }
  return null;
}
