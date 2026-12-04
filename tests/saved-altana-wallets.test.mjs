import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MAX_SAVED_ALTANA_WALLETS,
  SAVED_ALTANA_WALLETS_KEY,
  ALTANA_WALLET_SETUP_FAILED_MESSAGE,
  describeAltanaWalletSetupError,
  forgetAltanaWallet,
  parseSavedAltanaWallets,
  parseUnactivatedWalletAddress,
  readSavedAltanaWalletsRaw,
  rememberAltanaWallet,
  toSavedPasskeyCredential,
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
    rememberAltanaWallet(A.toLowerCase(), undefined, storage);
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
    rememberAltanaWallet(A, undefined, storage);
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
    rememberAltanaWallet(A, undefined, storage);
    const stored = JSON.parse(storage.map.get(SAVED_ALTANA_WALLETS_KEY));
    assert.deepEqual(Object.keys(stored[0]).sort(), ["address", "lastUsedAt"]);
  });
});

const CRED = {
  kind: "webauthn",
  id: "m1-bMPuAqpW_abcdEFGH12",
  publicKey: `0x${"ab".repeat(64)}`,
  rpId: "tapyeti.vercel.app",
};

describe("Saved passkey credential (wallets not yet activated on chain)", () => {
  it("stores the public WebAuthn credential with the wallet", () => {
    const storage = memoryStorage();
    rememberAltanaWallet(A, CRED, storage);
    const [w] = parseSavedAltanaWallets(readSavedAltanaWalletsRaw(storage));
    assert.deepEqual(w.credential, CRED);
  });

  it("keeps the credential when the wallet is used again without one", () => {
    const storage = memoryStorage();
    rememberAltanaWallet(A, CRED, storage);
    rememberAltanaWallet(A, undefined, storage);
    const [w] = parseSavedAltanaWallets(readSavedAltanaWalletsRaw(storage));
    assert.deepEqual(w.credential, CRED);
  });

  it("refuses headless credentials that carry a private key", () => {
    assert.equal(
      toSavedPasskeyCredential({
        kind: "headless",
        privateKey: `0x${"11".repeat(32)}`,
        publicKey: CRED.publicKey,
      }),
      null
    );
    const storage = memoryStorage();
    rememberAltanaWallet(
      A,
      { kind: "headless", privateKey: `0x${"11".repeat(32)}`, publicKey: CRED.publicKey },
      storage
    );
    assert.equal(storage.map.get(SAVED_ALTANA_WALLETS_KEY).includes("privateKey"), false);
  });

  it("drops a malformed credential but keeps the wallet", () => {
    const [w] = parseSavedAltanaWallets(
      JSON.stringify([
        { address: A, lastUsedAt: "2026-12-01T00:00:00Z", credential: { ...CRED, publicKey: "0x12" } },
      ])
    );
    assert.equal(w.address, A);
    assert.equal(w.credential, undefined);
  });

  it("reads the wallet address from the SDK's not-activated error", () => {
    const msg =
      "Picked passkey resolves to wallet 0xf46ea60d47873d2307af70054d3b28e63032221d, but that wallet has no keys registered in KeyStore yet. Either: ...";
    assert.equal(
      parseUnactivatedWalletAddress(msg).toLowerCase(),
      "0xf46ea60d47873d2307af70054d3b28e63032221d"
    );
    assert.match(parseUnactivatedWalletAddress(msg), /^0x[0-9a-fA-F]{40}$/);
    assert.equal(parseUnactivatedWalletAddress("Passkey cancelled"), null);
  });
});

describe("Altana wallet setup failure message", () => {
  const relayError = new Error(
    'An internal error was received. URL: https://relay.altana.network Request body: {"method":"wallet_upgradeAccount","params":[]}'
  );

  it("explains the relay's wallet_upgradeAccount failure in plain language", () => {
    assert.equal(describeAltanaWalletSetupError(relayError), ALTANA_WALLET_SETUP_FAILED_MESSAGE);
    assert.match(ALTANA_WALLET_SETUP_FAILED_MESSAGE, /Nothing was charged/);
    assert.match(ALTANA_WALLET_SETUP_FAILED_MESSAGE, /Delete the "TapYeti Celo Wallet" passkey/);
  });

  it("finds the relay error when it is wrapped as the cause", () => {
    const wrapped = new Error("Altana wallet creation failed", { cause: relayError });
    assert.equal(describeAltanaWalletSetupError(wrapped), ALTANA_WALLET_SETUP_FAILED_MESSAGE);
    assert.equal(
      describeAltanaWalletSetupError({ details: "wallet_upgradeAccount failed" }),
      ALTANA_WALLET_SETUP_FAILED_MESSAGE
    );
  });

  it("leaves other errors alone", () => {
    assert.equal(describeAltanaWalletSetupError(new Error("NotAllowedError: cancelled")), null);
    assert.equal(describeAltanaWalletSetupError(undefined), null);
    const loop = new Error("loop");
    loop.cause = loop;
    assert.equal(describeAltanaWalletSetupError(loop), null);
  });

  it("checkout uses it only when creating a wallet", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/checkout/pay-checkout-client.tsx"),
      "utf8"
    );
    assert.match(src, /mode === "create" && describeAltanaWalletSetupError\(err\)/);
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
    assert.match(src, /rememberAltanaWallet\(wallet\.address, created\.signer\.credential\)/);
  });

  it("reopens a not-yet-activated wallet from the saved credential", () => {
    assert.match(src, /signerFromPasskey\(saved\.credential\)/);
    assert.match(src, /altanaWalletActivated === false/);
  });

  it("warns before creating a second wallet on the same device", () => {
    assert.match(src, /mode === "create" &&\s*savedAltanaWallets\.length > 0/);
  });
});

describe("Altana wallets are set up on Celo only", () => {
  it("the TapYeti network config drops the SDK's extra Ethereum setup", async () => {
    const { TAPYETI_ALTANA_NETWORK } = await import("../src/lib/altana/config.ts");
    assert.equal(TAPYETI_ALTANA_NETWORK.chainId, 42220);
    assert.deepEqual([...TAPYETI_ALTANA_NETWORK.provisionAlso], []);
    assert.match(TAPYETI_ALTANA_NETWORK.keyStore, /^0x[0-9a-fA-F]{40}$/);
  });

  it("the client is created with that network", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/altana/session-guard.ts"),
      "utf8"
    );
    assert.match(src, /chains: \[TAPYETI_ALTANA_NETWORK\]/);
  });
});
