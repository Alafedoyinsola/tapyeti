import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const SRC = path.resolve(process.cwd(), "src");
const LOCAL_TIME = path.join("components", "ui", "local-time.tsx");

function listTsx(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listTsx(full);
    return entry.name.endsWith(".tsx") ? [full] : [];
  });
}

describe("[STATIC SOURCE CHECK] Hydration-safe time rendering (React error #418)", () => {
  it("formats dates with the browser locale only inside LocalTime", () => {
    const offenders = listTsx(SRC)
      .filter((file) => path.relative(SRC, file) !== LOCAL_TIME)
      .filter((file) =>
        /\.toLocale(?:Date|Time)?String\(/.test(fs.readFileSync(file, "utf8"))
      )
      .map((file) => path.relative(SRC, file));
    assert.deepEqual(
      offenders,
      [],
      "Use <LocalTime /> so server HTML and the first browser render match"
    );
  });

  it("LocalTime renders locale text only after hydration", () => {
    const src = fs.readFileSync(path.join(SRC, LOCAL_TIME), "utf8");
    assert.match(src, /useSyncExternalStore\(\s*subscribeNever,\s*\(\) => true,\s*\(\) => false\s*\)/);
    assert.match(src, /hydrated\s*\?/);
    assert.match(src, /toISOString\(\)/);
  });

  it("the checkout countdown waits for hydration", () => {
    const src = fs.readFileSync(
      path.join(SRC, "components", "checkout", "pay-checkout-client.tsx"),
      "utf8"
    );
    assert.match(
      src,
      /\? hydrated\s*\?\s*`Pending · \$\{formatCountdown\(invoice\.expires_at, nowMs\)\}`\s*:\s*"Pending"/
    );
  });
});
