"use client";

import { useSyncExternalStore } from "react";

function subscribeNever(): () => void {
  return () => {};
}

/**
 * False during server render and hydration, true once the page is running in
 * the browser. Use it for anything that depends on the browser's clock or
 * timezone, so the first client render matches the server HTML exactly
 * (avoids React hydration error #418).
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false
  );
}

/** Deterministic UTC text, identical on server and client. */
function formatUtc(date: Date, format: "datetime" | "time"): string {
  const iso = date.toISOString();
  const time = iso.slice(11, 16);
  return format === "time" ? `${time} UTC` : `${iso.slice(0, 10)} ${time} UTC`;
}

/**
 * Renders a timestamp in the viewer's local timezone after hydration, and a
 * fixed UTC form before that.
 */
export function LocalTime({
  iso,
  format = "datetime",
}: {
  iso: string;
  format?: "datetime" | "time";
}) {
  const hydrated = useHydrated();
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return (
    <time dateTime={date.toISOString()}>
      {hydrated
        ? format === "time"
          ? date.toLocaleTimeString()
          : date.toLocaleString()
        : formatUtc(date, format)}
    </time>
  );
}
