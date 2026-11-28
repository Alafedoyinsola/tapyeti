export type TapIconName =
  | "arrow"
  | "arrow-right"
  | "shield"
  | "nfc"
  | "qr"
  | "wallet"
  | "receipt"
  | "check"
  | "clock"
  | "lock"
  | "copy"
  | "alert"
  | "store"
  | "refresh"
  | "eye"
  | "eye-off"
  | "key";

const ICON_PATHS: Record<TapIconName, string> = {
  arrow: "M7 17 17 7M8 7h9v9",
  "arrow-right": "M5 12h14M13 6l6 6-6 6",
  shield: "M12 21.5s7.5-3.8 7.5-10.5V5.5L12 2.5 4.5 5.5V11c0 6.7 7.5 10.5 7.5 10.5Z",
  nfc: "M6.5 17.5h.01M10.5 17.5a4 4 0 0 0-4-4M14.5 17.5a8 8 0 0 0-8-8M18.5 17.5a12 12 0 0 0-12-12",
  qr: "M4 4h6v6H4V4Zm10 0h6v6h-6V4ZM4 14h6v6H4v-6Zm10 2h2m4-2v2m-6 4h2m2 0h2v-2",
  wallet: "M19 7V5a2 2 0 0 0-2-2H5.5A2.5 2.5 0 0 0 3 5.5v13A2.5 2.5 0 0 0 5.5 21H18a2 2 0 0 0 2-2v-2.5M21 11.5h-4.5a2 2 0 0 0 0 4H21v-4Z",
  receipt: "M5 3v18l2.5-1.5L10 21l2-1.5L14 21l2.5-1.5L19 21V3l-2.5 1.5L14 3l-2 1.5L10 3 7.5 4.5 5 3Zm4 6h6m-6 4h4",
  check: "m5.5 12.5 4 4L18.5 7.5",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v4.5l3 1.5",
  lock: "M7 11V7.5a5 5 0 0 1 10 0V11M6 11h12a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 18 21H6a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 6 11Z",
  copy: "M9 9h10a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 21H9a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 9 9Zm-3.5 6H5a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 5 3h9a1.5 1.5 0 0 1 1.5 1.5V5",
  alert: "M12 9v4m0 4h.01M10.3 3.9 2.6 17.5a1.8 1.8 0 0 0 1.6 2.7h15.6a1.8 1.8 0 0 0 1.6-2.7L13.7 3.9a1.9 1.9 0 0 0-3.4 0Z",
  store: "M3 9.5 5 4h14l2 5.5M4.5 10v10h15V10M9 20v-5.5h6V20",
  refresh: "M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4",
  eye: "M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Zm9.5 2.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5Z",
  "eye-off": "M3 3l18 18M10.6 10.6a2.75 2.75 0 0 0 3.8 3.8M9.9 5.7A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.8 16.8 0 0 1-3.1 4M6.6 7.3A16.5 16.5 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.5 0 2.9-.3 4.1-.9",
  key: "M15 7a4 4 0 1 0-3.8 5.3L4 19.5V21h2.5l1.5-1.5H10l1.5-1.5v-1.5l1.3-1.3A4 4 0 0 0 15 7Zm1 0h.01",
};

export function TapIcon({
  name,
  className = "h-4 w-4",
}: {
  name: TapIconName;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}
