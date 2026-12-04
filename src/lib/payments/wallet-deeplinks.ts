/**
 * "Open in your wallet" deep links for the TapYeti checkout.
 *
 * Tapping an NFC sticker or scanning a QR opens the checkout in the phone's
 * default browser, which has no injected wallet. These links reopen the same
 * checkout page inside a wallet's in-app browser, where `window.ethereum` is
 * available and the normal Browser Wallet flow (and all of its settlement
 * guards) runs unchanged. The links only navigate: they carry no amounts,
 * recipients or signatures.
 *
 * Formats, from each wallet's developer docs:
 * - MetaMask:        https://link.metamask.io/dapp/{host}{path}{query}   (no scheme)
 * - Trust Wallet:    https://link.trustwallet.com/open_url?coin_id={slip44}&url={encoded}
 * - Coinbase Wallet: https://go.cb-w.com/dapp?cb_url={encoded}
 *
 * MiniPay has no supported link that opens an arbitrary site (its legacy
 * `browse?url=` link only works for whitelisted domains), so the checkout
 * offers "copy payment link" for MiniPay and any other wallet instead.
 */

/** SLIP-44 coin type for Celo, used by Trust Wallet to pick the network. */
export const CELO_SLIP44_COIN_ID = 52752;

export type WalletDeepLinkId = "metamask" | "trust" | "coinbase";

export type WalletDeepLink = {
  readonly id: WalletDeepLinkId;
  readonly label: string;
  readonly href: string;
};

/**
 * Builds wallet deep links for a checkout page URL. Returns an empty list for
 * anything that is not an absolute https URL (or http on localhost for local
 * development), so a malformed or non-web URL never becomes a link.
 */
export function buildWalletDeepLinks(pageUrl: string): WalletDeepLink[] {
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return [];
  }

  const isLocalDev =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !isLocalDev) {
    return [];
  }

  // Drop any fragment and credentials: only origin, path and query matter.
  url.hash = "";
  url.username = "";
  url.password = "";
  const absolute = url.toString();
  const withoutScheme = absolute.slice(`${url.protocol}//`.length);
  const encoded = encodeURIComponent(absolute);

  return [
    {
      id: "metamask",
      label: "MetaMask",
      href: `https://link.metamask.io/dapp/${withoutScheme}`,
    },
    {
      id: "trust",
      label: "Trust Wallet",
      href: `https://link.trustwallet.com/open_url?coin_id=${CELO_SLIP44_COIN_ID}&url=${encoded}`,
    },
    {
      id: "coinbase",
      label: "Coinbase Wallet",
      href: `https://go.cb-w.com/dapp?cb_url=${encoded}`,
    },
  ];
}

/** True when the injected provider is MiniPay (it sets `isMiniPay: true`). */
export function isMiniPayProvider(provider: unknown): boolean {
  return (
    typeof provider === "object" &&
    provider !== null &&
    (provider as { isMiniPay?: unknown }).isMiniPay === true
  );
}
