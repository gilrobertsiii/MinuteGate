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
import { ledgerProvider } from "../src/testing.js";
import type { RefundReason } from "../src/sdk/refunds.js";

// MG-51: refund ledger on both stores. Simulated providers only.
const postgres = process.env.MG_TEST_POSTGRES;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " refunds: authorized, capped, resumable, traceable, with evidence",
    {
      timeout: 60000,
      skip: engine === "postgres" && !postgres ? "Set MG_TEST_POSTGRES to a disposable database" : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-refund-"));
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
      let mode: "confirm" | "fail" | "manual" | "hang" | "late" = "confirm";
      const provider = new Map<string, string>();
      let submits = 0;
      const refundable: Adapter = {
        ...ledgerProvider({ method: "sim", file: join(dir, "sim.jsonl") }),
        refunds: {
          async submit(_q, req) {
            submits++;
            if (mode === "fail") return { state: "failed" };
            if (mode === "manual") return { state: "manual" };
            const ref = "re_" + req.refundId.slice(4, 20);
            // "late": the provider records the refund only after a delay.
            if (mode === "late") {
              await sleep(400);
              provider.set(req.refundId, ref);
              return { state: "confirmed", providerRef: ref };
            }
            provider.set(req.refundId, ref);
            if (mode === "hang") await sleep(400);
            return { state: "confirmed", providerRef: ref };
          },
          async lookup(_q, req) {
            const ref = provider.get(req.refundId);
            return ref ? { state: "confirmed", providerRef: ref } : { state: "failed" };
          },
        },
      };
      const final = ledgerProvider({ method: "final", file: join(dir, "final.jsonl") });
      const destinations = ["sim", "final"].map((method) => ({
        method,
        payeeRef: "acct_" + method,
        network: "loopback",
        asset: "USD",
        conversion: "identity",
      }));
      const svc = await merchantService(
        async () => ({ billerId: "first", environment: "demo", retryBase: "https://example.org/c/", destinations }),
        store,
        new Registry([refundable, final]),
        100,
        { providerTimeoutMs: 100, reconcileBaseMs: 1, maxReconcileRetries: 3 },
      );
      const tenant = tenantKey("first", "demo");
      let n = 0;
      async function paid(method = "sim") {
        const q = await svc.issue(
          { resourceId: "r" + ++n, currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 600000 },
          "i" + n,
        );
        const { attempt } = await svc.begin(q.quoteId, method, "b" + n);
        assert.equal((await svc.initiate(attempt.id)).state, "settled");
        const [won] = await svc.settlements(q.quoteId);
        assert.equal(won.state, "won");
        return { q, attempt, won };
      }
      const ask = (settlementId: string, amountMinor: number, reason: RefundReason = "partial_cancellation") => ({
        settlementId,
        amountMinor,
        reason,
        approvedBy: "fanparking-ops-1",
      });

      // Partial refunds up to, and never past, what was collected.
      const a = await paid();
      const r1 = await svc.refund(ask(a.won.id, 2000), "refund-1");
      assert.equal(r1.state, "confirmed");
      assert.equal(r1.evidence!.kind, "provider");
      assert.deepEqual(await svc.refund(ask(a.won.id, 2000), "refund-1"), r1);
      await assert.rejects(svc.refund(ask(a.won.id, 2500), "refund-1"), /Request key conflict/);
      assert.equal((await svc.refund(ask(a.won.id, 3500), "refund-2")).state, "confirmed");
      await assert.rejects(svc.refund(ask(a.won.id, 1), "refund-3"), /exceeds/);
      assert.equal(submits, 2);
      // The audit keeps states and fingerprints, never the provider reference.
      for (const entry of r1.audit) assert.ok(!entry.ref || /^ref#[0-9a-f]{8}$/.test(entry.ref));
      assert.ok(!JSON.stringify(r1.audit).includes(r1.evidence!.reference));
      // Only an approved merchant request starts a refund (D3).
      const fresh = await paid();
      await assert.rejects(svc.refund({ ...ask(fresh.won.id, 1), approvedBy: "" }, "refund-4"), /identifier/i);
      await assert.rejects(svc.refund({ ...ask(fresh.won.id, 1), approvedBy: "a b" }, "refund-4b"), /identifier/i);
      await assert.rejects(svc.refund(ask("mgs_unknown", 1), "refund-5"), /Unknown settlement/);
      await assert.rejects(svc.refund(ask(a.won.id, 0), "refund-6"), /amount/);

      // Concurrent partial refunds cannot add up past the collected amount.
      const b = await paid();
      const raced = await Promise.allSettled([
        svc.refund(ask(b.won.id, 3000), "race-1"),
        svc.refund(ask(b.won.id, 3000), "race-2"),
      ]);
      assert.equal(raced.filter((x) => x.status === "fulfilled").length, 1);
      // The same request at once submits once.
      const before = submits;
      const twin = await paid();
      await Promise.all([svc.refund(ask(twin.won.id, 100), "twin"), svc.refund(ask(twin.won.id, 100), "twin")]);
      assert.equal(submits, before + 1);

      // Timeout: the answer is lost, the refund waits as submitted, and
      // reconciliation by refund ID confirms it without a second submit.
      const c = await paid();
      mode = "hang";
      const lost = await svc.refund(ask(c.won.id, 5500, "cancellation"), "slow");
      assert.equal(lost.state, "submitted");
      assert.equal(lost.evidence, null);
      mode = "confirm";
      await sleep(450);
      const found = await svc.reconcileRefund(lost.id);
      assert.equal(found.state, "confirmed");
      assert.deepEqual(await svc.refund(ask(c.won.id, 5500, "cancellation"), "slow"), found);

      // Reconciling while the submission is still in flight: the provider has
      // not recorded the refund yet and its lookup says "failed". That never
      // releases the amount: the refund goes to manual review, and a second
      // full refund of the same settlement is refused.
      const inflight = await paid();
      mode = "late";
      const pending = await svc.refund(ask(inflight.won.id, 5500, "cancellation"), "inflight-1");
      assert.equal(pending.state, "submitted");
      const early = await svc.reconcileRefund(pending.id);
      assert.equal(early.state, "manual_review");
      await assert.rejects(svc.refund(ask(inflight.won.id, 5500, "cancellation"), "inflight-2"), /exceeds/);
      mode = "confirm";
      await sleep(450);

      // Failed refunds release their amount.
      const d = await paid();
      mode = "fail";
      assert.equal((await svc.refund(ask(d.won.id, 5500, "cancellation"), "fail-1")).state, "failed");
      mode = "confirm";
      assert.equal((await svc.refund(ask(d.won.id, 5500, "cancellation"), "fail-2")).state, "confirmed");

      // A method that cannot reverse a transfer: manual review, then only an
      // operator with evidence can confirm it.
      const e = await paid("final");
      const manual = await svc.refund(ask(e.won.id, 5500, "cancellation"), "manual-1");
      assert.equal(manual.state, "manual_review");
      assert.equal(manual.evidence, null);
      await assert.rejects(
        store.moveRefund(tenant, manual.id, "confirmed", "provider", Date.now(), { kind: "manual", reference: "x" }),
        /operator/,
      );
      await assert.rejects(store.moveRefund(tenant, manual.id, "confirmed", "operator", Date.now()), /Evidence/);
      // Manual evidence must name the operator.
      await assert.rejects(
        store.moveRefund(tenant, manual.id, "confirmed", "operator", Date.now(), { kind: "manual", reference: "x" }),
        /operator/,
      );
      const confirmed = await svc.resolveManualRefund(manual.id, "confirmed", {
        operator: "ops-2",
        reference: "usdc-return-0xabc",
      });
      assert.equal(confirmed.state, "confirmed");
      assert.deepEqual(confirmed.evidence, { kind: "manual", reference: "usdc-return-0xabc", operator: "ops-2" });
      await assert.rejects(svc.resolveManualRefund(r1.id, "confirmed", { operator: "ops-2", reference: "x" }), /manual review/);
      mode = "manual";
      const f = await paid();
      assert.equal((await svc.refund(ask(f.won.id, 100), "manual-2")).state, "manual_review");
      mode = "confirm";

      // A duplicate settlement gets its own refund, traced to the case.
      const g = await paid();
      const extra: Settlement = {
        status: "settled",
        quoteId: g.q.quoteId,
        payeeRef: "acct_sim",
        amountMinor: 5500,
        currency: "USD",
        transactionId: "sim_extra_" + n,
        settledAtMs: Date.now() - 1,
      };
      await store.record(tenant, g.attempt.id, extra, Date.now());
      const conflict = (await svc.settlements(g.q.quoteId)).find((s) => s.state === "conflict")!;
      await assert.rejects(svc.refund(ask(g.won.id, 5500, "duplicate_settlement"), "dup-0"), /Not a duplicate/);
      const dup = await svc.refund(ask(conflict.id, 5500, "duplicate_settlement"), "dup-1");
      assert.equal(dup.state, "confirmed");
      assert.equal(dup.settlementId, conflict.id);
      assert.equal(dup.compensationId, (await svc.compensation(g.q.quoteId))!.id);
      assert.equal((await svc.refund(ask(g.won.id, 5500, "cancellation"), "dup-2")).compensationId, null);

      // Lost inventory: the case opens and the merchant refunds in full.
      const h = await paid();
      const [note] = (await svc.deliveries(50)).filter((x) => x.quoteId === h.q.quoteId);
      await svc.acknowledge(note.id, "lost");
      assert.deepEqual((await svc.status(h.q.quoteId)).compensation, ["inventory_lost"]);
      const lostHold = await svc.refund(ask(h.won.id, 5500, "inventory_lost"), "lost-1");
      assert.equal(lostHold.state, "confirmed");
      assert.equal(lostHold.compensationId, (await svc.compensation(h.q.quoteId))!.id);
      assert.equal((await svc.refunds(h.q.quoteId)).length, 1);

      // A settlement reversed after the refund was requested cannot be
      // submitted, sent to manual review, or operator-confirmed. Failed
      // close-out and provider confirmation of an already-submitted refund
      // still work.
      const reverse = (
        attempt: { id: string },
        won: { method: string; transactionId: string },
        quoteId: string,
      ) =>
        store.reverse(
          tenant,
          attempt.id,
          {
            status: "settled",
            quoteId,
            payeeRef: "acct_" + won.method,
            amountMinor: 5500,
            currency: "USD",
            transactionId: won.transactionId,
            settledAtMs: Date.now() - 1,
          },
          Date.now(),
          "evt:rev:" + randomUUID(),
        );

      const held = await paid();
      const parked = await store.requestRefund(tenant, "held-1", ask(held.won.id, 1000), Date.now());
      assert.equal(parked.state, "requested");
      await reverse(held.attempt, held.won, held.q.quoteId);
      const beforeHeld = submits;
      await assert.rejects(svc.refund(ask(held.won.id, 1000), "held-1"), /Settlement reversed/);
      assert.equal(submits, beforeHeld);
      assert.equal((await svc.getRefund(parked.id))!.state, "requested");
      await assert.rejects(
        store.moveRefund(tenant, parked.id, "submitted", "merchant", Date.now()),
        /Settlement reversed/,
      );
      await assert.rejects(
        store.moveRefund(tenant, parked.id, "manual_review", "merchant", Date.now()),
        /Settlement reversed/,
      );

      const revManual = await paid("final");
      const review = await svc.refund(ask(revManual.won.id, 5500, "cancellation"), "rev-manual");
      assert.equal(review.state, "manual_review");
      await reverse(revManual.attempt, revManual.won, revManual.q.quoteId);
      await assert.rejects(
        svc.resolveManualRefund(review.id, "confirmed", {
          operator: "ops-3",
          reference: "usdc-return-0xdead",
        }),
        /Settlement reversed/,
      );
      assert.equal((await svc.getRefund(review.id))!.state, "manual_review");
      assert.equal(
        (
          await svc.resolveManualRefund(review.id, "failed", {
            operator: "ops-3",
            reference: "closed-after-reversal",
          })
        ).state,
        "failed",
      );

      const already = await paid();
      mode = "hang";
      const waiting = await svc.refund(ask(already.won.id, 1000), "already-submitted");
      assert.equal(waiting.state, "submitted");
      await reverse(already.attempt, already.won, already.q.quoteId);
      assert.equal((await svc.refund(ask(already.won.id, 1000), "already-submitted")).state, "submitted");
      mode = "confirm";
      await sleep(450);
      assert.equal((await svc.reconcileRefund(waiting.id)).state, "confirmed");
    },
  );
}
