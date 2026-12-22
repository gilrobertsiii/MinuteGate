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
import {
  Registry,
  type Adapter,
  type ProviderEvent,
  type Result,
  type Settlement,
} from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import { ledgerProvider, signLedgerEvent } from "../src/testing.js";
import type { Quote } from "../src/sdk/core.js";

// MG-47 (signed events, reconciliation worker) and MG-48 (receipt outbox).
const postgres = process.env.MG_TEST_POSTGRES;
const SECRET = "test-only-event-secret";
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " signed events, reconciliation backoff and the receipt outbox",
    {
      timeout: 60000,
      skip:
        engine === "postgres" && !postgres
          ? "Set MG_TEST_POSTGRES to a disposable database"
          : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-events-"));
      const path = join(dir, "merchant.sqlite");
      const ledger = join(dir, "provider.jsonl");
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
      async function rows(statement: string, params: string[]) {
        if (engine === "postgres") {
          let i = 0;
          return (
            await pool.query(
              statement.replace(/\?/g, () => "$" + ++i),
              params,
            )
          ).rows;
        }
        const st = sql.prepare(statement);
        if (!st.reader) {
          st.run(...params);
          return [];
        }
        return st.all(...params) as Record<string, unknown>[];
      }
      const tenant = tenantKey("first", "demo");
      const count = async (table: string, quoteId: string) =>
        Number(
          (
            await rows(
              "SELECT COUNT(*) AS n FROM " + table + " WHERE tenant=? AND quote_id=?",
              [tenant, quoteId],
            )
          )[0].n,
        );

      // "sim": ledger provider with signed events. "stub": scripted, no lookup
      // answer beyond what each step sets.
      let stub: (q: Quote) => Promise<Result> = async () => ({ status: "pending" });
      const stubAdapter: Adapter = {
        method: "stub",
        actions: {
          initiate: (q) => stub(q),
          verify: async () => ({ status: "pending" }),
          lookup: (q) => stub(q),
        },
        events: ledgerProvider({ method: "stub", file: ledger, eventSecret: SECRET })
          .events,
      };
      const registry = new Registry([
        ledgerProvider({
          method: "sim",
          file: ledger,
          eventSecret: SECRET,
          behaviour: () => "pending",
        }),
        stubAdapter,
      ]);
      const destinations = ["sim", "stub"].map((method) => ({
        method,
        payeeRef: "acct_" + method,
        network: "loopback",
        asset: "USD",
        conversion: "identity",
      }));
      const connect = (s: Store, environment: "demo" | "test" = "demo") =>
        merchantService(
          async () => ({
            billerId: "first",
            environment,
            retryBase: "https://example.org/checkout/",
            destinations,
          }),
          s,
          registry,
          100,
          {
            providerTimeoutMs: 100,
            reconcileBaseMs: 1,
            maxReconcileRetries: 3,
          },
        );
      const store = await open();
      const svc = await connect(store);
      const terms = (resourceId: string, ttlMs = 600000) => ({
        resourceId,
        currency: "USD" as const,
        amountMinor: 5500,
        expiresAtMs: Date.now() + ttlMs,
      });
      const event = (
        startKey: string,
        quote: Quote,
        over: Partial<ProviderEvent> = {},
        result: Partial<Settlement> = {},
      ): ProviderEvent => ({
        id: "evt_" + randomUUID(),
        account: "acct_sim",
        environment: "demo",
        startKey,
        kind: "status",
        occurredAtMs: Date.now(),
        result: {
          status: "settled",
          quoteId: quote.quoteId,
          payeeRef: "acct_sim",
          amountMinor: quote.amountMinor,
          currency: "USD",
          transactionId: "tx_" + startKey,
          settledAtMs: Date.now() - 1,
          ...result,
        },
        ...over,
      });
      const send = (ev: ProviderEvent, method = "sim", secret = SECRET) => {
        const { payload, signature } = signLedgerEvent(secret, ev);
        return svc.ingest(method, payload, signature);
      };

      // MG-47 1. Only a signed event for the right account, environment,
      // method and attempt is accepted.
      const q = await svc.issue(terms("events"), "events");
      const a = (await svc.begin(q.quoteId, "sim", "events")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      const good = event(a.startKey, q);
      await assert.rejects(send(good, "sim", "wrong-secret"), /Event rejected/);
      await assert.rejects(send({ ...good, account: "acct_other" }), /rejected/);
      await assert.rejects(send({ ...good, environment: "test" }), /rejected/);
      await assert.rejects(send({ ...good, startKey: "mgk_unknown" }), /rejected/);
      await assert.rejects(send(good, "stub"), /rejected/);
      assert.equal((await svc.attempt(a.id))?.state, "pending");
      const settled = await send(good);
      assert.equal(settled.state, "settled");
      assert.equal(settled.receipt?.id, a.id);
      // 2. A replayed event ID is a no-op.
      const replay = await send(good);
      assert.equal(replay.duplicate, true);
      assert.equal(await count("mg_settlements", q.quoteId), 1);
      // 3. A stale event never regresses state.
      const stale = await send({
        ...event(a.startKey, q),
        result: { status: "pending" },
      });
      assert.equal(stale.state, "settled");
      // 4. A reversal keeps both facts and opens the quote's case.
      const reversal = { ...good, id: "evt_" + randomUUID(), kind: "reversed" as const };
      await send(reversal);
      assert.equal((await send(reversal)).duplicate, true);
      assert.deepEqual(
        await rows("SELECT state FROM mg_settlements WHERE tenant=? AND quote_id=?", [tenant, q.quoteId]),
        [{ state: "reversed" }],
      );
      assert.deepEqual((await svc.compensation(q.quoteId))?.reasons, ["reversed"]);
      assert.deepEqual(await svc.receipt(q.quoteId), settled.receipt);

      // MG-48 1. The receipt and its delivery event commit together.
      assert.equal(await count("mg_notifications", q.quoteId), 1);
      // 6. Paid but undelivered is visible and never called confirmed.
      assert.deepEqual(await svc.status(q.quoteId), {
        quoteId: q.quoteId,
        paid: true,
        receiptId: a.id,
        delivery: "pending",
        discoveredLate: false,
        compensation: ["reversed"],
      });

      // MG-47 5. No lookup answer: bounded retries, then operator review,
      // and the attempt keeps blocking new charges by any method.
      const q2 = await svc.issue(terms("review"), "review");
      const r = (await svc.begin(q2.quoteId, "stub", "review")).attempt;
      stub = async () => ({ status: "pending" });
      await svc.initiate(r.id);
      let last;
      for (let i = 0; i < 20; i++) {
        await sleep(15);
        const ran = await svc.reconcileDue();
        last = ran.find((x) => x.attemptId === r.id) ?? last;
        if (last?.state === "review") break;
      }
      assert.equal(last?.state, "review");
      assert.equal(last?.nextAction, "operator_review");
      assert.equal((await svc.attempt(r.id))?.retries, 3);
      assert.deepEqual(
        (await svc.reconcileDue()).filter((x) => x.attemptId === r.id),
        [],
      );
      await assert.rejects(svc.begin(q2.quoteId, "sim", "review-2"), /unresolved/);
      // A pending answer cannot take it out of review; a final answer can.
      assert.equal((await svc.reconcile(r.id)).state, "review");

      // MG-47 6. Restart after a provider timeout, then a late event settles.
      const q3 = await svc.issue(terms("timeout"), "timeout");
      const slow = (await svc.begin(q3.quoteId, "stub", "timeout")).attempt;
      stub = () => new Promise(() => {});
      assert.equal((await svc.initiate(slow.id)).state, "unavailable");
      handles.splice(0).forEach((h) => h.close());
      const restarted = await connect(await open());
      const ev3 = event(slow.startKey, q3, { account: "acct_stub" }, { payeeRef: "acct_stub" });
      const { payload, signature } = signLedgerEvent(SECRET, ev3);
      assert.equal((await restarted.ingest("stub", payload, signature)).state, "settled");

      // MG-48 2-3. A fake merchant: one effect per receipt, even when it
      // crashes before acknowledging and the delivery is replayed.
      // The merchant commits its effect keyed by the stable receipt ID.
      const effects = new Map<string, number>();
      const consume = async (crashAfterCommit: boolean) => {
        for (const note of await restarted.deliveries()) {
          if (!effects.has(note.receiptId)) effects.set(note.receiptId, 1);
          if (crashAfterCommit) return; // crash before acknowledging
          await restarted.acknowledge(note.id, "delivered");
          await restarted.acknowledge(note.id, "delivered");
        }
      };
      const pendingBefore = await restarted.deliveries();
      assert.equal(pendingBefore.length, 2);
      await consume(true);
      assert.equal((await restarted.deliveries()).length, 2);
      await consume(false);
      assert.equal((await restarted.deliveries()).length, 0);
      assert.equal(effects.size, 2);
      assert.equal((await restarted.status(q.quoteId)).delivery, "delivered");

      // MG-48 4. Paid in time but learned about late, versus paid late.
      const q4 = await restarted.issue(terms("in-time", 300), "in-time");
      const t4 = (await restarted.begin(q4.quoteId, "sim", "in-time")).attempt;
      const q5 = await restarted.issue(terms("too-late", 300), "too-late");
      const t5 = (await restarted.begin(q5.quoteId, "sim", "too-late")).attempt;
      const paidAt = Date.now();
      await sleep(400);
      const sendTo = (ev: ProviderEvent) => {
        const s = signLedgerEvent(SECRET, ev);
        return restarted.ingest("sim", s.payload, s.signature);
      };
      const inTime = await sendTo(event(t4.startKey, q4, {}, { settledAtMs: paidAt }));
      assert.equal(inTime.state, "settled");
      const s4 = await restarted.status(q4.quoteId);
      assert.equal(s4.paid, true);
      assert.equal(s4.discoveredLate, true);
      const late = await sendTo(event(t5.startKey, q5, {}, { settledAtMs: Date.now() - 1 }));
      assert.equal(late.state, "rejected");
      assert.equal(late.receipt, null);
      assert.deepEqual(
        await rows("SELECT state FROM mg_settlements WHERE tenant=? AND quote_id=?", [tenant, q5.quoteId]),
        [{ state: "late" }],
      );
      assert.deepEqual((await restarted.compensation(q5.quoteId))?.reasons, ["late_payment"]);

      // MG-48 5. Lost inventory keeps evidence and opens a case.
      const note4 = (await restarted.deliveries()).find((n) => n.quoteId === q4.quoteId)!;
      assert.equal((await restarted.acknowledge(note4.id, "lost")).state, "lost");
      await assert.rejects(restarted.acknowledge(note4.id, "delivered"), /already lost/);
      const s4b = await restarted.status(q4.quoteId);
      assert.equal(s4b.paid, true);
      assert.equal(s4b.delivery, "lost");
      assert.deepEqual(s4b.compensation, ["inventory_lost"]);

      // Upgrade from MG-41/MG-44 data: a receipt with no delivery event and a
      // case without reasons (Vercel Agent Review on PR #21).
      const q6 = await restarted.issue(terms("legacy"), "legacy");
      const t6 = (await restarted.begin(q6.quoteId, "sim", "legacy")).attempt;
      const legacy = event(t6.startKey, q6);
      const paid6 = await sendTo(legacy);
      await rows("DELETE FROM mg_notifications WHERE tenant=? AND quote_id=?", [tenant, q6.quoteId]);
      await rows(
        "INSERT INTO mg_compensations (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
        [tenant, "mgc_legacy", q6.quoteId, "open",
          JSON.stringify({ id: "mgc_legacy", quoteId: q6.quoteId, state: "open", winner: t6.id, settlements: ["mgs_old"] }), "1"],
      );
      // status() backfills the quote it was asked about, whatever else is missing.
      assert.equal((await restarted.status(q6.quoteId)).delivery, "pending");
      await rows("DELETE FROM mg_notifications WHERE tenant=? AND quote_id=?", [tenant, q6.quoteId]);
      assert.ok((await restarted.deliveries()).some((n) => n.receiptId === paid6.receipt?.id));
      assert.deepEqual((await restarted.compensation(q6.quoteId))?.reasons, ["duplicate_settlement"]);
      await sendTo({ ...legacy, id: "evt_" + randomUUID(), kind: "reversed" });
      assert.deepEqual((await restarted.compensation(q6.quoteId))?.reasons, [
        "duplicate_settlement",
        "reversed",
      ]);

      // Upgrade: attempts claimed before step 4 have no start key row or
      // schedule. Their signed events are still accepted, and the worker
      // still reconciles them (Vercel Agent Review on PR #21).
      const q7 = await restarted.issue(terms("legacy-key"), "legacy-key");
      const t7 = (await restarted.begin(q7.quoteId, "sim", "legacy-key")).attempt;
      const q8 = await restarted.issue(terms("legacy-due"), "legacy-due");
      const t8 = (await restarted.begin(q8.quoteId, "sim", "legacy-due")).attempt;
      const forget = async (id: string) => {
        await rows("DELETE FROM mg_attempt_keys WHERE tenant=? AND attempt_id=?", [tenant, id]);
        await rows("DELETE FROM mg_schedules WHERE tenant=? AND attempt_id=?", [tenant, id]);
      };
      await forget(t7.id);
      assert.equal((await sendTo(event(t7.startKey, q7))).state, "settled");
      await forget(t8.id);
      assert.ok((await restarted.reconcileDue(50)).some((r) => r.attemptId === t8.id));

      // Every receipt has exactly one delivery event.
      const orphan = await rows(
        `SELECT r.id FROM mg_receipts r LEFT JOIN mg_notifications n
        ON n.tenant=r.tenant AND n.quote_id=r.quote_id WHERE n.id IS NULL`,
        [],
      );
      assert.deepEqual(orphan, []);
    },
  );
}
