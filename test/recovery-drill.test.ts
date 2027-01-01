import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { ledgerProvider } from "../src/testing.js";

// MG-44: run the restart recovery drill (real worker crashes, two billers)
// through the package exports on both stores.
const postgres = process.env.MG_TEST_POSTGRES;
for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " restart recovery drill: one collection and receipt per paid resource",
    {
      skip:
        engine === "postgres" && !postgres
          ? "Set MG_TEST_POSTGRES to a disposable database"
          : false,
    },
    () => {
      const out = execFileSync(
        process.execPath,
        ["scripts/recovery-drill.mjs", "--engine", engine],
        { encoding: "utf8" },
      );
      const rows = out.trim().split("\n").map((l) => JSON.parse(l));
      const summary = rows.pop();
      assert.equal(summary.scenarios, 15);
      assert.equal(summary.collections, 12);
      assert.equal(summary.receipts, 12);
      assert.equal(summary.unexplained, 0);
      assert.ok(rows.every((r) => r.result === "pass"));
      // Redacted: no quote IDs, start keys or simulated transaction IDs.
      assert.doesNotMatch(out, /mg_[0-9a-f-]{8}|mgk_|mga_|sim_mgk/);
    },
  );
}
test("the ledger provider is refused in production", () => {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(
      () => ledgerProvider({ method: "sim", file: "/dev/null" }),
      /disabled in production/,
    );
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
});
