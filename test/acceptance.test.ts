import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// MG-50: the joint acceptance scenarios (T01 to T10) through the package
// exports, on both stores. Simulated providers only.
const postgres = process.env.MG_TEST_POSTGRES;
for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " acceptance suite: T01 to T10 pass or are marked not run",
    {
      timeout: 60000,
      skip:
        engine === "postgres" && !postgres
          ? "Set MG_TEST_POSTGRES to a disposable database"
          : false,
    },
    () => {
      const out = execFileSync(
        process.execPath,
        ["scripts/acceptance.mjs", "--engine", engine],
        { encoding: "utf8" },
      );
      const rows = out.trim().split("\n").map((l) => JSON.parse(l));
      const summary = rows.pop();
      assert.equal(summary.fail, 0);
      assert.equal(summary.unexplained, 0);
      assert.equal(summary.duplicateDeliveries, 0);
      const passed = new Set(rows.filter((r) => r.outcome === "pass").map((r) => r.id));
      for (const id of ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T09", "T10"])
        assert.ok(passed.has(id), id + " passed");
      // Provider paths without a sandbox run are never reported as passing.
      const t08 = rows.filter((r) => r.id === "T08");
      assert.equal(t08.length, 5);
      assert.ok(t08.every((r) => r.outcome === "unrun" && r.providerMode === "none"));
      assert.ok(rows.every((r) => r.outcome !== "pass" || r.providerMode.startsWith("simulated")));
      // Redacted: no quote IDs, attempt IDs, start keys or transaction IDs.
      assert.doesNotMatch(out, /mg_[0-9a-f]{8}-|mgk_|mga_|sim_mgk|evt_tx_/);
    },
  );
}
