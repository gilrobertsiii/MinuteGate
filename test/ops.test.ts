import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { postgresStore } from "../src/sdk/postgres.js";
import { tenantKey, type Store } from "../src/sdk/store.js";
import { Registry, type Adapter, type Settlement } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import { ledgerProvider, readLedger } from "../src/testing.js";

// MG-49: metrics, redacted trace, rollback switch and a provider outage drill.
const postgres = process.env.MG_TEST_POSTGRES;

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " operator metrics, redacted trace, rollback and outage recovery",
    {
      timeout: 60000,
      skip: engine === "postgres" && !postgres ? "Set MG_TEST_POSTGRES to a disposable database" : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-ops-"));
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
      const store: Store =
        engine === "postgres" ? await postgresStore(pool) : (sqlite = await sqliteStore(join(dir, "m.sqlite")));
      const file = join(dir, "sim.jsonl");
      // The outage: some starts charge and lose the answer, others fail first.
      let outage = false;
      const failFirst = new Set<string>();
      const ledger = ledgerProvider({
        method: "sim",
        file,
        behaviour: (q) => (q.resourceId.startsWith("pend") ? "pending" : outage ? "lose-response" : "settle"),
      });
      const sim: Adapter = {
        ...ledger,
        actions: {
          ...ledger.actions,
          async initiate(q, key) {
            if (outage && failFirst.has(q.resourceId)) throw new Error("provider down");
            return ledger.actions.initiate!(q, key);
          },
        },
      };
      let declineNext = true;
      const flaky: Adapter = {
        method: "flaky",
        actions: {
          verify: async () => ({ status: "pending" }),
          async initiate() {
            if (declineNext) {
              declineNext = false;
              return { status: "declined" };
            }
            return { status: "pending" };
          },
        },
      };
      const final = ledgerProvider({ method: "final", file: join(dir, "final.jsonl") });
      const destinations = ["sim", "flaky", "final"].map((method) => ({
        method,
        payeeRef: "acct_" + method,
        network: "loopback",
        asset: "USD",
        conversion: "identity",
      }));
      let paused = false;
      const svc = await merchantService(
        async () => ({ billerId: "first", environment: "demo", retryBase: "https://example.org/c/", destinations }),
        store,
        new Registry([sim, flaky, final]),
        200,
        { providerTimeoutMs: 200, reconcileBaseMs: 1, maxReconcileRetries: 20, paused: () => paused },
      );
      const tenant = tenantKey("first", "demo");
      let n = 0;
      async function attempt(resource: string, method = "sim") {
        const q = await svc.issue(
          { resourceId: resource + "-" + ++n, currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 600000 },
          "i" + n,
        );
        const { attempt: a } = await svc.begin(q.quoteId, method, "b" + n);
        return { q, a, out: await svc.initiate(a.id) };
      }

      // A test day.
      const delivered = await attempt("paid");
      const undelivered = await attempt("paid");
      const pending = await attempt("pend");
      assert.equal(pending.out.state, "pending");
      const dup = await attempt("paid");
      const extra = (quoteId: string, tx: string, settledAtMs = Date.now() - 1): Settlement => ({
        status: settledAtMs >= Date.now() ? "late" : "settled",
        quoteId,
        payeeRef: "acct_sim",
        amountMinor: 5500,
        currency: "USD",
        transactionId: tx,
        settledAtMs,
      });
      await store.record(tenant, dup.a.id, extra(dup.q.quoteId, "sim_dup"), Date.now());
      // The same provider transaction claimed for another quote.
      await store.record(tenant, undelivered.a.id, extra(undelivered.q.quoteId, "sim_" + delivered.a.startKey), Date.now());
      const retried = await attempt("retry", "flaky");
      assert.equal(retried.out.state, "declined");
      await svc.initiate((await svc.begin(retried.q.quoteId, "flaky", "again")).attempt.id);
      const manual = await attempt("manual", "final");
      const [won] = await svc.settlements(manual.q.quoteId);
      await svc.refund({ settlementId: won.id, amountMinor: 5500, reason: "cancellation", approvedBy: "ops-1" }, "r1");
      for (const note of await svc.deliveries(50))
        if (note.quoteId === delivered.q.quoteId) await svc.acknowledge(note.id, "delivered");

      const m = await svc.metrics();
      assert.equal(m.environment, "demo");
      const sm = m.methods.sim;
      assert.equal(sm.openAttempts, 1);
      assert.ok(sm.oldestOpenMs! >= 0);
      assert.equal(sm.duplicateSettlements, 1);
      assert.equal(sm.reusedTransactions, 1);
      assert.equal(sm.paidUndelivered, 2);
      assert.equal(m.methods.flaky.quotesWithRetries, 1);
      assert.equal(m.methods.flaky.openAttempts, 1);
      assert.equal(m.methods.final.openRefunds, 1);
      assert.equal(m.methods.final.manualReviewRefunds, 1);
      assert.ok(m.methods.final.oldestRefundMs! >= 0);

      // The trace: one checkout end to end, redacted.
      const path = (await svc.trace({ resourceId: manual.q.resourceId }))!;
      assert.deepEqual(path, await svc.trace({ quoteId: manual.q.quoteId }));
      assert.equal(path.quote.id, manual.q.quoteId);
      assert.equal(path.attempts.length, 1);
      assert.equal(path.receipt!.id, manual.a.id);
      assert.equal(path.refunds[0].state, "manual_review");
      assert.equal(path.delivery!.state, "pending");
      const dupPath = (await svc.trace({ quoteId: dup.q.quoteId }))!;
      assert.deepEqual(dupPath.compensation!.reasons, ["duplicate_settlement"]);
      const confirmed = await svc.resolveManualRefund(path.refunds[0].id, "confirmed", {
        operator: "ops-2",
        reference: "secret-ref-123",
      });
      for (const x of [await svc.trace({ quoteId: manual.q.quoteId }), dupPath, await svc.metrics()]) {
        const text = JSON.stringify(x);
        for (const banned of ["https://", "retryUrl", "startKey", "secret-ref-123", file, "grant", "proof"])
          assert.ok(!text.includes(banned), banned);
      }
      // Attempts never carry their provider start key. (The test ledger
      // builds transaction IDs from it; real providers do not.)
      assert.ok(!JSON.stringify(dupPath.attempts).includes("mgk_"));
      assert.ok(!JSON.stringify(path.attempts).includes(manual.a.startKey));
      assert.equal(confirmed.state, "confirmed");
      assert.equal(await svc.trace({ resourceId: "absent" }), null);

      // Rollback: no new payments, but recovery and refunds go on.
      const begunQ = await svc.issue(
        { resourceId: "begun", currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 600000 },
        "begun",
      );
      const begun = (await svc.begin(begunQ.quoteId, "sim", "begun")).attempt;
      paused = true;
      await assert.rejects(
        svc.issue({ resourceId: "paused", currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 600000 }, "paused"),
        /paused/,
      );
      await assert.rejects(svc.initiate(begun.id), /paused/);
      await assert.rejects(attempt("paused"), /paused/);
      await assert.rejects(svc.begin(pending.q.quoteId, "sim", "new"), /paused/);
      assert.equal((await svc.reconcile(pending.a.id)).state, "pending");
      const [wonDup] = (await svc.settlements(dup.q.quoteId)).filter((s) => s.state === "conflict");
      assert.equal(
        (await svc.refund({ settlementId: wonDup.id, amountMinor: 5500, reason: "duplicate_settlement", approvedBy: "ops-1" }, "r2"))
          .state,
        "manual_review",
      );
      assert.ok((await svc.deliveries(50)).length > 0);
      paused = false;

      // Provider outage: starts charge and lose the answer, or fail first.
      outage = true;
      const hit: Array<Awaited<ReturnType<typeof attempt>>> = [];
      for (let i = 0; i < 6; i++) {
        const resource = "out" + i;
        if (i % 2) failFirst.add(resource + "-" + (n + 1));
        hit.push(await attempt(resource));
      }
      assert.ok(hit.every((h) => h.out.state === "unavailable"));
      outage = false;
      for (let round = 0; round < 10; round++) await svc.reconcileDue(50);
      for (const h of hit) assert.ok(["settled", "declined"].includes((await svc.attempt(h.a.id))!.state));
      // Zero unexplained variance: every charge has a settlement, and every
      // settlement is a charge, a known duplicate or a known reuse.
      const charges = readLedger(file).filter((e) => e.kind === "charge");
      const recorded = new Set<string>();
      for (const e of charges) {
        const tr = (await svc.trace({ quoteId: e.quoteId }))!;
        if (tr.settlements.some((s) => s.transactionId === e.transactionId)) recorded.add(e.transactionId);
      }
      const unexplained = charges.filter((e) => !recorded.has(e.transactionId));
      assert.deepEqual(unexplained, []);
      assert.equal(charges.filter((e) => hit.some((h) => h.q.quoteId === e.quoteId)).length, 3);
      assert.equal((await svc.metrics()).methods.sim.openAttempts, 1);
    },
  );
}
