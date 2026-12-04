import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MAX_SAVED_ALTANA_WALLETS,
  SAVED_ALTANA_WALLETS_KEY,
  forgetAltanaWallet,
  parseSavedAltanaWallets,
  readSavedAltanaWalletsRaw,
  rememberAltanaWallet,
  upsertSavedAltanaWallet,
} from "../src/lib/altana/saved-wallets.ts";

const A = "0x548c2aB49A592c288F69F9B618A723DA47e56F89";
const B = "0xA80b9FB7a55C6d8F6c42D3f37A1A3D2D93fD214C".toLowerCase();

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

describe("Saved Altana wallets (per device)", () => {
  it("remembers a wallet and reads it back checksummed", () => {
    const storage = memoryStorage();
    rememberAltanaWallet(A.toLowerCase(), storage);
    const wallets = parseSavedAltanaWallets(readSavedAltanaWalletsRaw(storage));
    assert.equal(wallets.length, 1);
    assert.equal(wallets[0].address, A);
  });

  it("keeps the most recently used wallet first and never duplicates", () => {
    let list = upsertSavedAltanaWallet([], A, new Date("2026-12-01T00:00:00Z"));
    list = upsertSavedAltanaWallet(list, B, new Date("2026-12-02T00:00:00Z"));
    list = upsertSavedAltanaWallet(list, A, new Date("2026-12-03T00:00:00Z"));
    assert.equal(list.length, 2);
    assert.equal(list[0].address, A);
    const reparsed = parseSavedAltanaWallets(JSON.stringify(list));
    assert.deepEqual(reparsed, list);
  });

  it(`caps the list at ${MAX_SAVED_ALTANA_WALLETS} wallets`, () => {
    let list = [];
    for (let i = 1; i <= MAX_SAVED_ALTANA_WALLETS + 2; i++) {
      const addr = `0x${i.toString(16).padStart(40, "0")}`;
      list = upsertSavedAltanaWallet(list, addr, new Date(Date.UTC(2026, 11, i)));
    }
    assert.equal(list.length, MAX_SAVED_ALTANA_WALLETS);
  });

  it("forgets a wallet and clears the key when the list is empty", () => {
    const storage = memoryStorage();
    rememberAltanaWallet(A, storage);
    forgetAltanaWallet(A, storage);
    assert.equal(storage.map.has(SAVED_ALTANA_WALLETS_KEY), false);
  });

  it("ignores corrupt or tampered storage instead of crashing", () => {
    assert.deepEqual(parseSavedAltanaWallets("not json"), []);
    assert.deepEqual(parseSavedAltanaWallets('{"a":1}'), []);
    assert.deepEqual(
      parseSavedAltanaWallets(
        JSON.stringify([
          { address: "0xnope", lastUsedAt: "2026-12-01T00:00:00Z" },
          { address: A, lastUsedAt: "yesterday" },
          { address: A, lastUsedAt: "2026-12-01T00:00:00Z", privateKey: "x" },
        ])
      ),
      [{ address: A, lastUsedAt: "2026-12-01T00:00:00Z" }]
    );
  });

  it("stores only the public address and timestamp", () => {
    const storage = memoryStorage();
    rememberAltanaWallet(A, storage);
    const stored = JSON.parse(storage.map.get(SAVED_ALTANA_WALLETS_KEY));
    assert.deepEqual(Object.keys(stored[0]).sort(), ["address", "lastUsedAt"]);
  });
});

describe("[STATIC SOURCE CHECK] Checkout shows a copyable Altana address", () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), "src/components/checkout/pay-checkout-client.tsx"),
    "utf8"
  );

  it("renders the full connected wallet address with a copy button", () => {
    assert.match(src, /\{altanaAccount\.wallet\.address\}/);
    assert.match(src, /copyAltanaAddress\(altanaAccount\.wallet\.address\)/);
    assert.match(src, /Copy address to fund/);
  });

  it("saves the wallet after a successful passkey connect", () => {
    assert.match(src, /setAltanaAccount\(connected\);[\s\S]{0,80}rememberAltanaWallet\(wallet\.address\)/);
  });

  it("warns before creating a second wallet on the same device", () => {
    assert.match(src, /mode === "create" &&\s*savedAltanaWallets\.length > 0/);
  });
});
