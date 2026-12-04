import { getAddress, isAddress, type Address } from "viem";

/**
 * Remembers which Altana passkey wallets a customer has used on this device,
 * so they can find, fund and reopen the same wallet instead of creating a new
 * empty one each time.
 *
 * Only the public wallet address is stored. Keys never leave the passkey; the
 * wallet is reopened with `recoverFromPasskey`, which reads the address from
 * the passkey itself.
 */

export const SAVED_ALTANA_WALLETS_KEY = "tapyeti:altana:saved-wallets:v1";
export const SAVED_ALTANA_WALLETS_EVENT = "tapyeti:altana-saved-wallets";
export const MAX_SAVED_ALTANA_WALLETS = 5;

export type SavedAltanaWallet = {
  readonly address: Address;
  readonly lastUsedAt: string;
};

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
    const { address, lastUsedAt } = item as Record<string, unknown>;
    if (typeof address !== "string" || !isAddress(address)) continue;
    if (typeof lastUsedAt !== "string" || Number.isNaN(Date.parse(lastUsedAt))) {
      continue;
    }
    const checksummed = getAddress(address);
    if (seen.has(checksummed)) continue;
    seen.add(checksummed);
    wallets.push({ address: checksummed, lastUsedAt });
  }
  return wallets
    .sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt))
    .slice(0, MAX_SAVED_ALTANA_WALLETS);
}

/** Returns the list with `address` moved to the front (added if new). */
export function upsertSavedAltanaWallet(
  wallets: readonly SavedAltanaWallet[],
  address: string,
  now: Date = new Date()
): SavedAltanaWallet[] {
  const checksummed = getAddress(address);
  return [
    { address: checksummed, lastUsedAt: now.toISOString() },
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
  storage: StorageLike | null = getLocalStorage()
): void {
  if (!isAddress(address)) return;
  const current = parseSavedAltanaWallets(readSavedAltanaWalletsRaw(storage));
  writeSavedAltanaWallets(upsertSavedAltanaWallet(current, address), storage);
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
