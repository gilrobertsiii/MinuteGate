import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { Pool } from "pg";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { postgresStore } from "../src/sdk/postgres.js";
import { tenantKey, type Store } from "../src/sdk/store.js";
import * as stores from "../src/sdk/store.js";
import { Registry, type ProviderEvent, type Settlement } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import { ledgerProvider, readLedger, signLedgerEvent } from "../src/testing.js";
import type { Quote } from "../src/sdk/core.js";

// Follow-ups to the PR #21 review notes (Debug, Security, QA), on both stores.
const postgres = process.env.MG_TEST_POSTGRES;
const SECRET = "test-only-event-secret-followups";

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " events and outbox follow-ups",
    {
      timeout: 60000,
      skip: engine === "postgres" && !postgres ? "Set MG_TEST_POSTGRES to a disposable database" : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-events-fu-"));
      const path = join(dir, "merchant.sqlite");
      const ledger = join(dir, "provider.jsonl");
      const schema = "mg_" + randomUUID().replaceAll("-", "");
      const admin = new Pool({ connectionString: postgres });
      const pool = new Pool({ connectionString: postgres, options: "-c search_path=" + schema });
      let sqlite: (Store & { close(): void }) | undefined;
      let raw: Database.Database | undefined;
      t.after(async () => {
        sqlite?.close();
        raw?.close();
        rmSync(dir, { recursive: true });
        await pool.end();
        if (engine === "postgres") await admin.query("DROP SCHEMA " + schema + " CASCADE");
        await admin.end();
      });
      if (engine === "postgres") await admin.query("CREATE SCHEMA " + schema);
      const store: Store = engine === "postgres" ? await postgresStore(pool) : (sqlite = await sqliteStore(path));
      if (engine === "sqlite") raw = new Database(path);
      const rows = async (statement: string, params: Array<string | number> = []) => {
        if (engine === "postgres") {
          let i = 0;
          return (await pool.query(statement.replace(/\?/g, () => "$" + ++i), params)).rows;
        }
        const st = raw!.prepare(statement);
        if (!st.reader) {
          st.run(...params);
          return [];
        }
        return st.all(...params) as Record<string, unknown>[];
      };
      const tenant = tenantKey("first", "demo");
      // Start key lookups in a worker thread, terminated at the deadline.
      const lookupWithin = (keys: string[], ms: number) =>
        new Promise<Array<string | null>>((ok, no) => {
          const worker = new Worker(new URL("./backfill-worker.js", import.meta.url), {
            workerData: { engine, path, postgres, schema, tenant, keys },
          });
          const timer = setTimeout(() => {
            void worker.terminate();
            no(new Error("attemptByStartKey did not return within " + ms + "ms"));
          }, ms);
          worker.once("message", (out: Array<string | null>) => {
            clearTimeout(timer);
            ok(out);
          });
          worker.once("error", (e) => {
            clearTimeout(timer);
            no(e);
          });
        });
      const registry = new Registry(
        ["sim", "alt"].map((method) =>
          ledgerProvider({ method, file: ledger, eventSecret: SECRET, behaviour: () => "pending" }),
        ),
      );
      const svc = await merchantService(
        async () => ({
          billerId: "first",
          environment: "demo",
          retryBase: "https://example.org/checkout/",
          destinations: ["sim", "alt"].map((method) => ({
            method,
            payeeRef: "acct_" + method,
            network: "loopback",
            asset: "USD",
            conversion: "identity",
          })),
        }),
        store,
        registry,
        100,
        { providerTimeoutMs: 200, reconcileBaseMs: 1, maxReconcileRetries: 3 },
      );
      let n = 0;
      const fresh = async (method = "sim", ttlMs = 600000) => {
        const q = await svc.issue(
          { resourceId: "fu-" + ++n, currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + ttlMs },
          "fu-" + n,
        );
        const { attempt } = await svc.begin(q.quoteId, method, "fu-begin-" + n);
        return { q, attempt };
      };
      const event = (
        startKey: string,
        quote: Quote,
        method = "sim",
        over: Partial<ProviderEvent> = {},
        result: Partial<Settlement> = {},
      ): ProviderEvent => ({
        id: "evt_" + randomUUID(),
        account: "acct_" + method,
        environment: "demo",
        startKey,
        kind: "status",
        occurredAtMs: Date.now(),
        result: {
          status: "settled",
          quoteId: quote.quoteId,
          payeeRef: "acct_" + method,
          amountMinor: quote.amountMinor,
          currency: "USD",
          transactionId: "tx_" + randomUUID(),
          settledAtMs: Date.now() - 1,
          ...result,
        },
        ...over,
      });
      const send = (ev: unknown, method = "sim") => {
        const { payload, signature } = signLedgerEvent(SECRET, ev as ProviderEvent);
        return svc.ingest(method, payload, signature);
      };

      await t.test("an unknown event kind is rejected and changes nothing", async () => {
        const { q, attempt } = await fresh();
        assert.equal((await svc.initiate(attempt.id)).state, "pending");
        for (const kind of ["refunded", "", "STATUS", undefined])
          await assert.rejects(send({ ...event(attempt.startKey, q), kind }), /Event rejected/, String(kind));
        assert.equal((await svc.attempt(attempt.id))!.state, "pending");
        assert.equal(await svc.receipt(q.quoteId), null);
      });

      await t.test("the event's method must be the attempt's, even when account and payee match", async () => {
        const { q, attempt } = await fresh("sim");
        // Signed for "alt" (same secret), naming alt's account and payee, but
        // for a "sim" attempt: the method check is the only thing that stops it.
        const ev = event(attempt.startKey, q, "alt");
        await assert.rejects(send(ev, "alt"), /Event rejected/);
        assert.equal(await svc.receipt(q.quoteId), null);
      });

      await t.test("a reused event ID for another attempt is a replay and changes nothing", async () => {
        const a = await fresh();
        const b = await fresh();
        const first = event(a.attempt.startKey, a.q);
        assert.equal((await send(first)).state, "settled");
        const reused = { ...event(b.attempt.startKey, b.q), id: first.id };
        const out = await send(reused);
        assert.equal(out.duplicate, true);
        assert.equal(out.receipt, null);
        assert.equal((await svc.attempt(b.attempt.id))!.state, "started");
        assert.equal(await svc.receipt(b.q.quoteId), null);
      });

      await t.test("declined, then a signed in-time settlement: the payment is kept as the receipt", async () => {
        const { q, attempt } = await fresh();
        // Nothing was started at the provider: the lookup voids the key.
        assert.equal((await svc.reconcile(attempt.id)).state, "declined");
        const paid = await send(event(attempt.startKey, q));
        assert.equal(paid.state, "settled");
        assert.equal(paid.receipt!.id, attempt.id);
        const status = await svc.status(q.quoteId);
        assert.equal(status.paid, true);
        assert.equal(status.discoveredLate, false);
      });

      await t.test("a signed settlement that fails the offer checks ends rejected, from pending and from review", async () => {
        const { q, attempt } = await fresh();
        await svc.initiate(attempt.id);
        const short = await send(event(attempt.startKey, q, "sim", {}, { amountMinor: 5499 }));
        assert.equal(short.state, "rejected");
        assert.equal(short.receipt, null);
        const r = await fresh();
        await svc.initiate(r.attempt.id);
        await rows("UPDATE mg_attempts SET state='review' WHERE tenant=? AND id=?", [tenant, r.attempt.id]);
        const wrong = await send(event(r.attempt.startKey, r.q, "sim", {}, { payeeRef: "acct_other" }));
        assert.equal(wrong.state, "rejected");
        assert.equal(await svc.receipt(r.q.quoteId), null);
      });

      await t.test("acknowledge stores only delivered or lost", async () => {
        const { q, attempt } = await fresh();
        await send(event(attempt.startKey, q));
        const note = (await svc.deliveries(100)).find((d) => d.quoteId === q.quoteId)!;
        for (const outcome of ["done", "", "pending", "DELIVERED"])
          await assert.rejects(svc.acknowledge(note.id, outcome as never), /Invalid outcome/, outcome);
        assert.equal((await svc.status(q.quoteId)).delivery, "pending");
        assert.equal((await svc.acknowledge(note.id, "delivered")).state, "delivered");
      });

      await t.test("worker and outbox limits are positive integers, capped", async () => {
        const { q, attempt } = await fresh();
        await send(event(attempt.startKey, q));
        for (const limit of [-1, 0, 1.5, Number.NaN, "5" as unknown as number]) {
          await assert.rejects(svc.deliveries(limit), /Invalid limit/, String(limit));
          await assert.rejects(svc.reconcileDue(limit), /Invalid limit/, String(limit));
        }
        assert.ok((await svc.deliveries(1)).length <= 1);
        assert.ok(Array.isArray(await svc.deliveries(10 ** 9)));
        assert.ok(Array.isArray(await svc.reconcileDue(10 ** 9)));
      });

      await t.test("reconciliation backoff doubles from the base and is capped at one hour", async () => {
        const { attempt } = await fresh();
        const next = async () =>
          Number((await rows("SELECT next_ms FROM mg_schedules WHERE tenant=? AND attempt_id=?", [tenant, attempt.id]))[0].next_ms);
        const at = 1_000_000;
        await store.reschedule(tenant, attempt.id, at, { baseMs: 1000, maxRetries: 10 });
        assert.equal(await next(), at + 2000);
        await store.reschedule(tenant, attempt.id, at, { baseMs: 1000, maxRetries: 10 });
        assert.equal(await next(), at + 4000);
        await store.reschedule(tenant, attempt.id, at, { baseMs: 1000, maxRetries: 10 });
        assert.equal(await next(), at + 8000);
        await store.reschedule(tenant, attempt.id, at, { baseMs: 3_000_000, maxRetries: 10 });
        assert.equal(await next(), at + 3_600_000);
        assert.equal((await svc.attempt(attempt.id))!.retries, 4);
      });

      await t.test("legacy key backfill skips 500+ malformed rows so good rows still migrate", async () => {
        const good = (await fresh()).attempt;
        // The good row is taken out and put back after the malformed ones, so
        // it comes last whichever way a batch reads: by rowid (inserted last),
        // by attempt ID ("mga_-bad-" sorts before any "mga_<uuid>") or by the
        // (quote, state) index (same quote; "declined" sorts before
        // "started"). A single fixed batch would pick only malformed rows.
        const [saved] = await rows("SELECT body, state, updated_ms FROM mg_attempts WHERE tenant=? AND id=?", [tenant, good.id]);
        await rows("DELETE FROM mg_attempt_keys WHERE tenant=? AND attempt_id=?", [tenant, good.id]);
        await rows("DELETE FROM mg_schedules WHERE tenant=? AND attempt_id=?", [tenant, good.id]);
        await rows("DELETE FROM mg_attempts WHERE tenant=? AND id=?", [tenant, good.id]);
        for (let i = 0; i < 520; i++)
          await rows(
            "INSERT INTO mg_attempts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
            [tenant, "mga_-bad-" + String(i).padStart(4, "0"), good.quoteId, "declined",
              i % 2 ? "not json" : JSON.stringify({ startKey: i % 3 ? 5 : "!bad key" }), 1],
          );
        await rows(
          "INSERT INTO mg_attempts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
          [tenant, good.id, good.quoteId, String(saved.state), String(saved.body), Number(saved.updated_ms)],
        );
        const found = await store.attemptByStartKey(tenant, good.startKey);
        assert.equal(found?.id, good.id);
        // Its signed events are accepted, and it is due again.
        assert.ok((await svc.reconcileDue(100)).some((d) => d.attemptId === good.id));
        // Malformed rows got marker keys no lookup can name.
        const markers = await rows("SELECT COUNT(*) AS n FROM mg_attempt_keys WHERE tenant=? AND start_key LIKE ?", [tenant, "!malformed:%"]);
        assert.equal(Number(markers[0].n), 520);
        await assert.rejects(store.attemptByStartKey(tenant, "!malformed:mga_-bad-0001"), /Invalid identifier/);
      });

      await t.test("two legacy rows sharing one start key: lookups end, and the lowest attempt ID gets the key", async () => {
        const { q } = await fresh();
        // Inserted highest ID first, so neither insertion order nor rowid
        // order picks the winner: the backfill reads in attempt ID order.
        for (const id of ["mga_-dup-b", "mga_-dup-a"])
          await rows(
            "INSERT INTO mg_attempts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
            [tenant, id, q.quoteId, "declined", JSON.stringify({ id, quoteId: q.quoteId, startKey: "mgk_shared_dup" }), 1],
          );
        // Run in a worker with a deadline: a backfill that never ends would
        // starve this thread's timers on SQLite (its driver is synchronous)
        // and hold the transaction's locks on PostgreSQL.
        const found = await lookupWithin(["mgk_other_dup", "mgk_shared_dup", "mgk_other_dup"], 10000);
        assert.deepEqual(found, [null, "mga_-dup-a", null]);
        const keys = await rows(
          "SELECT start_key, attempt_id FROM mg_attempt_keys WHERE tenant=? AND attempt_id IN (?,?) ORDER BY attempt_id",
          [tenant, "mga_-dup-a", "mga_-dup-b"],
        );
        assert.deepEqual(
          keys.map((k) => [k.start_key, k.attempt_id]),
          [["mgk_shared_dup", "mga_-dup-a"], ["!duplicate:mga_-dup-b", "mga_-dup-b"]],
        );
        await assert.rejects(store.attemptByStartKey(tenant, "!duplicate:mga_-dup-b"), /Invalid identifier/);
      });

      await t.test("test provider: a lookup that voids the key during a pending start leaves no pending marker", async () => {
        const file = join(dir, "race.jsonl");
        let quote: Quote | undefined;
        let racing = true;
        const provider = ledgerProvider({
          method: "sim",
          file,
          behaviour: () => {
            // The lookup's void is written synchronously, between the
            // start's first read and its pending marker.
            if (racing) void provider.actions.lookup!(quote!, "mgk_race_void");
            racing = false;
            return "pending";
          },
        });
        quote = (await fresh()).q;
        assert.deepEqual(await provider.actions.initiate!(quote, "mgk_race_void"), { status: "declined" });
        const entries = readLedger(file).filter((e) => e.startKey === "mgk_race_void");
        assert.deepEqual(entries.map((e) => e.kind), ["void"]);
        assert.deepEqual(await provider.actions.lookup!(quote, "mgk_race_void"), { status: "declined" });
      });
    },
  );
}

test("the batch limit helpers stay internal to the store (not exported from minutegate/stores)", () => {
  const names = Object.keys(stores);
  assert.ok(!names.includes("batchLimit"), names.join(", "));
  assert.ok(!names.includes("MAX_BATCH"), names.join(", "));
  // The store still applies them.
  assert.ok(names.includes("createStore"));
});
