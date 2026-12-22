import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { Pool } from "pg";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { postgresStore } from "../src/sdk/postgres.js";
import { tenantKey, type Store } from "../src/sdk/store.js";
import { Registry } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";

const postgres = process.env.MG_TEST_POSTGRES;
for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine +
      " migrations, retries, isolation, concurrency, retention and restart",
    {
      skip:
        engine === "postgres" && !postgres
          ? "Set MG_TEST_POSTGRES to a disposable database"
          : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-test-"));
      const path = join(dir, "merchant.sqlite");
      const schema = "mg_" + randomUUID().replaceAll("-", "");
      const sql = new Database(path);
      const admin = new Pool({ connectionString: postgres });
      const pool = new Pool({
        connectionString: postgres,
        options: "-c search_path=" + schema,
      });
      const handles: Array<{ close(): void }> = [];
      t.after(async () => {
        handles.forEach((h) => h.close());
        sql.close();
        rmSync(dir, { recursive: true });
        await pool.end();
        if (engine === "postgres")
          await admin.query("DROP SCHEMA " + schema + " CASCADE");
        await admin.end();
      });
      if (engine === "postgres") await admin.query("CREATE SCHEMA " + schema);
      async function open(): Promise<Store> {
        if (engine === "postgres") return postgresStore(pool);
        const store = await sqliteStore(path);
        handles.push(store);
        return store;
      }
      async function raw(statement: string, params: string[]) {
        if (engine === "postgres") {
          let i = 0;
          return (
            await pool.query(
              statement.replace(/\?/g, () => "$" + ++i),
              params,
            )
          ).rows;
        }
        const s = sql.prepare(statement);
        if (s.reader) return s.all(...params);
        s.run(...params);
        return [];
      }
      const a = await open(),
        b = await open();
      const registry = new Registry([
        {
          method: "stub",
          actions: { verify: async () => ({ status: "pending" }) },
        },
      ]);
      const merchant = {
        billerId: "first",
        environment: "demo" as const,
        retryBase: "https://example.org/checkout/",
        destinations: [
          {
            method: "stub",
            payeeRef: "wallet",
            network: "test",
            asset: "USD",
            conversion: "identity",
          },
          {
            method: "absent",
            payeeRef: "other",
            network: "test",
            asset: "USD",
            conversion: "identity",
          },
        ],
      };
      const connect = (s: Store, billerId = "first") =>
        merchantService(
          async () => ({ ...merchant, billerId }),
          s,
          registry,
          2,
        );
      const first = await connect(a),
        worker = await connect(b),
        second = await connect(b, "second");
      await assert.rejects(merchantService(async () => null, a, registry));
      const terms = {
        resourceId: "same",
        currency: "USD" as const,
        amountMinor: 5500,
        expiresAtMs: Date.now() + 60000,
      };
      for (const bad of [
        { ...terms, amountMinor: 0 },
        { ...terms, expiresAtMs: 1 },
        { ...terms, payeeRef: "override" },
      ]) {
        await assert.rejects(async () => first.issue(bad, "bad"));
      }
      const [q, retried] = await Promise.all([
        first.issue(terms, "key"),
        worker.issue(terms, "key"),
      ]);
      assert.deepEqual(q, retried);
      assert.equal(q.offers.length, 1);
      assert.ok(Object.isFrozen(q.offers[0]));
      await assert.rejects(
        first.issue({ ...terms, amountMinor: 123 }, "key"),
        /conflict/,
      );
      const other = await second.issue(terms, "key");
      assert.notEqual(other.quoteId, q.quoteId);
      assert.equal(await second.get(q.quoteId), null);
      await assert.rejects(
        second.dispatch(q.quoteId, "stub", "verify", "ref"),
        /Unknown quote/,
      );
      await assert.rejects(
        first.dispatch(q.quoteId, "absent", "capture", "ref"),
        /not offered/,
      );
      assert.deepEqual(
        await first.dispatch(q.quoteId, "stub", "verify", "ref"),
        { status: "pending" },
      );
      const pending = await worker.issue(
        { ...terms, resourceId: "pending" },
        "next",
      );
      await assert.rejects(first.issue(terms, "full"), /capacity/);
      const tenant = tenantKey("first", "demo");
      await raw(
        "INSERT INTO mg_receipts VALUES (?, 'original', ?, 'settled','{}',1)",
        [tenant, q.quoteId],
      );
      await raw(
        "INSERT INTO mg_attempts VALUES (?, 'attempt', ?, 'pending','{}',1)",
        [tenant, pending.quoteId],
      );
      await raw(
        "UPDATE mg_quotes SET expires_ms=1 WHERE tenant=? OR tenant=?",
        [tenant, tenantKey("second", "demo")],
      );
      // Reconstruct a seeded prior schema lacking the new notification table.
      await raw("DROP TABLE mg_notifications", []);
      handles.splice(0).forEach((h) => h.close());
      const restarted = await connect(await open());
      assert.equal(await restarted.prune(Date.now()), 0);
      assert.deepEqual(await restarted.get(q.quoteId), q);
      assert.ok(await restarted.get(pending.quoteId));
      assert.deepEqual(
        await raw("SELECT id FROM mg_receipts WHERE tenant=?", [tenant]),
        [{ id: "original" }],
      );
      assert.equal(
        await (await connect(await open(), "second")).prune(Date.now()),
        1,
      );
    },
  );
}
