import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CELO_SLIP44_COIN_ID,
  buildWalletDeepLinks,
  isMiniPayProvider,
} from "../src/lib/payments/wallet-deeplinks.ts";

const PAY_URL = "https://tapyeti.vercel.app/pay/inv_d7cff989c452988264b681d9ba17fd0a";

describe("Wallet deep links for the checkout", () => {
  it("builds MetaMask, Trust Wallet and Coinbase Wallet links for the same checkout page", () => {
    const links = buildWalletDeepLinks(PAY_URL);
    assert.deepEqual(
      links.map((l) => l.id),
      ["metamask", "trust", "coinbase"]
    );

    const byId = Object.fromEntries(links.map((l) => [l.id, l.href]));
    assert.equal(
      byId.metamask,
      "https://link.metamask.io/dapp/tapyeti.vercel.app/pay/inv_d7cff989c452988264b681d9ba17fd0a"
    );
    assert.equal(
      byId.trust,
      `https://link.trustwallet.com/open_url?coin_id=${CELO_SLIP44_COIN_ID}&url=${encodeURIComponent(PAY_URL)}`
    );
    assert.equal(
      byId.coinbase,
      `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(PAY_URL)}`
    );
  });

  it("uses Celo's SLIP-44 coin id for Trust Wallet", () => {
    assert.equal(CELO_SLIP44_COIN_ID, 52752);
  });

  it("round-trips the exact checkout URL through the encoded links", () => {
    const withQuery = `${PAY_URL}?ref=nfc`;
    for (const link of buildWalletDeepLinks(withQuery)) {
      const href = new URL(link.href);
      const target =
        link.id === "metamask"
          ? `https://${href.pathname.replace(/^\/dapp\//, "")}${href.search}`
          : href.searchParams.get(link.id === "trust" ? "url" : "cb_url");
      assert.equal(target, withQuery, `${link.id} must reopen the same page`);
    }
  });

  it("drops fragments and credentials from the page URL", () => {
    const links = buildWalletDeepLinks(
      "https://user:secret@tapyeti.vercel.app/pay/inv_abc#receipt"
    );
    for (const link of links) {
      assert.ok(!link.href.includes("secret"), `${link.id} leaked credentials`);
      assert.ok(!decodeURIComponent(link.href).includes("#receipt"), `${link.id} kept the fragment`);
    }
  });

  it("refuses non-web and malformed URLs", () => {
    for (const bad of [
      "",
      "not a url",
      "javascript:alert(1)",
      "data:text/html,hi",
      "http://tapyeti.vercel.app/pay/inv_abc",
      "ftp://tapyeti.vercel.app/pay/inv_abc",
    ]) {
      assert.deepEqual(buildWalletDeepLinks(bad), [], `accepted ${bad}`);
    }
  });

  it("allows http only for local development hosts", () => {
    assert.equal(buildWalletDeepLinks("http://localhost:3000/pay/inv_abc").length, 3);
    assert.equal(buildWalletDeepLinks("http://127.0.0.1:3000/pay/inv_abc").length, 3);
  });

  it("detects MiniPay only from an explicit isMiniPay: true flag", () => {
    assert.equal(isMiniPayProvider({ isMiniPay: true }), true);
    assert.equal(isMiniPayProvider({ isMiniPay: "true" }), false);
    assert.equal(isMiniPayProvider({ isMetaMask: true }), false);
    assert.equal(isMiniPayProvider(undefined), false);
    assert.equal(isMiniPayProvider(null), false);
  });
});
