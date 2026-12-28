import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { postgresStore } from "../src/sdk/postgres.js";
import { type Store } from "../src/sdk/store.js";
import { Registry } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import { ledgerProvider } from "../src/testing.js";
import { readQuote } from "../src/sdk/core.js";

// Follow-ups to the PR #27 review notes (Debug, Security), on both stores.
const postgres = process.env.MG_TEST_POSTGRES;
for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " ops follow-ups: prototype-safe metrics, whole-table resource trace, test-only dispatch",
    {
      timeout: 120000,
      skip: engine === "postgres" && !postgres ? "Set MG_TEST_POSTGRES to a disposable database" : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-ops-fu-"));
      const schema = "mg_" + randomUUID().replaceAll("-", "");
      const admin = new Pool({ connectionString: postgres });
      const pool = new Pool({ connectionString: postgres, options: "-c search_path=" + schema });
      let sqlite: (Store & { close(): void }) | undefined;
      t.after(async () => {
        sqlite?.close();
        rmSync(dir, { recursive: true });
        await pool.end();
        if (engine === "postgres") await admin.query("DROP SCHEMA " + schema + " CASCADE");
        await admin.end();
      });
      if (engine === "postgres") await admin.query("CREATE SCHEMA " + schema);
      const store: Store = engine === "postgres" ? await postgresStore(pool) : (sqlite = await sqliteStore(join(dir, "m.sqlite")));
      // Method names that are Object.prototype members.
      const methods = ["constructor", "toString", "hasOwnProperty", "sim"];
      const svc = await merchantService(
        async () => ({
          billerId: "ops-fu",
          environment: "demo",
          retryBase: "https://ops.example/checkouts/",
          destinations: methods.map((method) => ({
            method,
            payeeRef: "acct_" + method,
            network: "loopback",
            asset: "USD",
            conversion: "identity",
          })),
        }),
        store,
        new Registry(
          methods.map((method) =>
            ledgerProvider({ method, file: join(dir, "ledger.jsonl"), behaviour: () => "pending" }),
          ),
        ),
        2000,
        { providerTimeoutMs: 500, reconcileBaseMs: 1, maxReconcileRetries: 3 },
      );

      await t.test("metrics keep their own counters for methods named like prototype members", async () => {
        for (const method of methods) {
          const q = await svc.issue(
            { resourceId: "proto-" + method, currency: "USD", amountMinor: 100, expiresAtMs: Date.now() + 600000 },
            "proto-" + method,
          );
          const { attempt } = await svc.begin(q.quoteId, method, "proto-" + method);
          await svc.initiate(attempt.id);
        }
        const m = await svc.metrics();
        for (const method of methods) {
          assert.ok(Object.hasOwn(m.methods, method), method);
          assert.equal(m.methods[method].openAttempts, 1, method);
        }
        assert.deepEqual(Object.keys(m.methods).sort(), [...methods].sort());
        // Nothing leaked onto shared objects.
        assert.equal((Object as unknown as Record<string, unknown>).openAttempts, undefined);
        assert.equal(({} as Record<string, unknown>).openAttempts, undefined);
        assert.equal(typeof JSON.parse(JSON.stringify(m)).methods.constructor.openAttempts, "number");
      });

      await t.test("trace by resourceId finds a quote beyond the latest 1,000", async () => {
        const base = Date.now() + 600000;
        // Oldest expiry first, so 1,000 newer quotes sit in front of it.
        for (let i = 0; i < 1005; i++)
          await svc.issue(
            { resourceId: "bulk_" + i, currency: "USD", amountMinor: 100, expiresAtMs: base + i },
            "bulk-" + i,
          );
        const found = await svc.trace({ resourceId: "bulk_0" });
        assert.equal(found?.quote.resourceId, "bulk_0");
        // LIKE wildcards in the ID match only themselves.
        assert.equal(await svc.trace({ resourceId: "bulk_" }), null);
        assert.equal((await svc.trace({ resourceId: "bulk_1004" }))?.quote.resourceId, "bulk_1004");
        assert.equal(await svc.trace({ resourceId: "bulk-0" }), null);
      });

      await t.test("dispatch is refused in production", async () => {
        const q = await svc.issue(
          { resourceId: "dispatch", currency: "USD", amountMinor: 100, expiresAtMs: Date.now() + 600000 },
          "dispatch",
        );
        assert.equal((await svc.dispatch(q.quoteId, "sim", "verify", "ref")).status, "pending");
        const saved = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";
        try {
          await assert.rejects(svc.dispatch(q.quoteId, "sim", "verify", "ref"), /test helper/);
        } finally {
          if (saved === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = saved;
        }
      });
    },
  );
}

test("stored quote JSON puts resourceId right before amountMinor, whatever order the input had", () => {
  // trace({ resourceId }) finds quotes with a LIKE on '"resourceId":<id>,"amountMinor":'
  // in the stored body (src/sdk/ops.ts). That text is readQuote's key order:
  // if it changes, the trace finds nothing.
  const input = {
    offers: [{ conversion: "identity", asset: "USD", network: "loopback", payeeRef: "acct_sim", method: "sim" }],
    retryUrl: "https://example.org/checkout/q1",
    expiresAtMs: 2000000000000,
    currency: "USD",
    amountMinor: 100,
    resourceId: "res_order",
    billerId: "first",
    environment: "demo",
    quoteId: "mgq_order",
    version: "0.2",
  };
  const quote = readQuote(input);
  assert.deepEqual(Object.keys(quote), [
    "version", "quoteId", "billerId", "environment",
    "resourceId", "amountMinor", "currency", "expiresAtMs",
    "retryUrl", "offers",
  ]);
  assert.ok(JSON.stringify(quote).includes('"resourceId":"res_order","amountMinor":100'));
  // Stored and read back, the order holds.
  assert.ok(JSON.stringify(readQuote(JSON.parse(JSON.stringify(quote)))).includes('"resourceId":"res_order","amountMinor":'));
});
