// MG-50: the MinuteGate side of the joint acceptance suite (T01 to T10 in
// the shared integration plan), run through the package exports. Run it in
// this repository after a build, or against an installed archive (the
// handoff kit does that):
//
//   node scripts/acceptance.mjs [--engine sqlite|postgres]
//
// PostgreSQL needs MG_TEST_POSTGRES pointing at a disposable database; the
// run creates and drops its own randomly named schema. Every provider here is
// simulated: a file-backed ledger with signed events. Nothing moves money,
// no provider sandbox is contacted, and no reference merchant (FanParking) is
// involved, so the merchant-side parts of each scenario (grants, holds,
// passes) are listed as not run. Output is redacted: counts and states only,
// no quote IDs, start keys, proofs or transaction IDs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { merchantService } from "minutegate/server";
import { Registry } from "minutegate/adapters";
import { ledgerProvider, readLedger, signLedgerEvent } from "minutegate/testing";

const SECRET = "acceptance-event-secret-" + randomUUID();
const MODE = "simulated (file ledger, signed events)";
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function openStore(ctx) {
  if (ctx.engine === "postgres") {
    const { Pool } = await import("pg");
    const pool = new Pool({
      connectionString: process.env.MG_TEST_POSTGRES,
      options: "-c search_path=" + ctx.schema,
    });
    const { postgresStore } = await import("minutegate/stores/postgres");
    return { store: await postgresStore(pool), close: () => pool.end() };
  }
  const { sqliteStore } = await import("minutegate/stores/sqlite");
  const store = await sqliteStore(ctx.sqlite);
  return { store, close: async () => store.close() };
}

// "sim" and "alt" are two simulated methods on the same ledger. A resource
// ID chooses the provider's behaviour, so a restarted service behaves the same.
function registry(ctx) {
  const behaviour = (q) =>
    q.resourceId.startsWith("pend")
      ? "pending"
      : q.resourceId.startsWith("lose")
        ? "lose-response"
        : "settle";
  return new Registry(
    ["sim", "alt"].map((method) =>
      ledgerProvider({ method, file: ctx.ledger, eventSecret: SECRET, behaviour }),
    ),
  );
}
function service(ctx, store, billerId = "parking-test", extra = {}) {
  return merchantService(
    async () => ({
      billerId,
      environment: "demo",
      retryBase: "https://" + billerId + ".example/checkouts/",
      destinations: ["sim", "alt"].map((method) => ({
        method,
        payeeRef: "acct_" + method,
        network: "loopback",
        asset: "USD",
        conversion: "identity",
      })),
    }),
    store,
    registry(ctx),
    1000,
    { providerTimeoutMs: 500, reconcileBaseMs: 1, maxReconcileRetries: 5, ...extra },
  );
}
const terms = (resourceId, amountMinor = 5500, ttlMs = 600000) => ({
  resourceId,
  currency: "USD",
  amountMinor,
  expiresAtMs: Date.now() + ttlMs,
});
// A signed provider event for an attempt, as the simulated provider sends it.
function event(attempt, quote, over = {}, result = {}) {
  return {
    id: "evt_" + randomUUID(),
    account: "acct_" + attempt.method,
    environment: "demo",
    startKey: attempt.startKey,
    kind: "status",
    occurredAtMs: Date.now(),
    result: {
      status: "settled",
      quoteId: quote.quoteId,
      payeeRef: "acct_" + attempt.method,
      amountMinor: quote.amountMinor,
      currency: "USD",
      transactionId: "evt_tx_" + randomUUID(),
      settledAtMs: Date.now() - 1,
      ...result,
    },
    ...over,
  };
}
const send = (svc, method, ev) => {
  const { payload, signature } = signLedgerEvent(SECRET, ev);
  return svc.ingest(method, payload, signature);
};

async function run(engine) {
  const dir = mkdtempSync(join(tmpdir(), "mg-accept-"));
  const ctx = {
    engine,
    sqlite: join(dir, "merchant.sqlite"),
    ledger: join(dir, "provider.jsonl"),
    schema: "mg_accept_" + randomUUID().replaceAll("-", ""),
  };
  let admin;
  if (engine === "postgres") {
    assert.ok(process.env.MG_TEST_POSTGRES, "Set MG_TEST_POSTGRES to a disposable database");
    const { Pool } = await import("pg");
    admin = new Pool({ connectionString: process.env.MG_TEST_POSTGRES });
    await admin.query("CREATE SCHEMA " + ctx.schema);
  }
  const handles = [];
  const connect = async (billerId, extra) => {
    const h = await openStore(ctx);
    handles.push(h);
    return service(ctx, h.store, billerId, extra);
  };
  const charges = (quoteId) =>
    readLedger(ctx.ledger).filter((e) => e.kind === "charge" && e.quoteId === quoteId).length;
  // The fake booking consumer: one effect per receipt, keyed by receipt ID.
  const effects = new Map();
  const consume = async (svc, { crashBeforeAck = false } = {}) => {
    for (const note of await svc.deliveries(100)) {
      // The merchant commits its effect once per receipt, however often a
      // delivery is replayed.
      if (!effects.has(note.receiptId)) effects.set(note.receiptId, 1);
      if (crashBeforeAck) return;
      await svc.acknowledge(note.id, "delivered");
    }
  };
  const results = [];
  const record = (id, title, method, counts, outcome, notes = []) =>
    results.push({ id, title, engine, environment: "demo", method, providerMode: MODE, counts, outcome, notes });
  // A scenario that throws is recorded as a fail, and the run goes on.
  const scenario = async (id, title, method, body) => {
    try {
      const { counts, notes } = await body();
      record(id, title, method, counts, "pass", notes);
    } catch (e) {
      record(id, title, method, {}, "fail", [String(e && e.message).slice(0, 200)]);
    }
  };
  try {
    let svc = await connect("parking-test");
    const other = await connect("api-test");

    await scenario("T01", "Fresh checkout", "sim", async () => {
      const q = await svc.issue(terms("t01"), "t01");
      const { attempt } = await svc.begin(q.quoteId, "sim", "t01");
      assert.equal((await svc.initiate(attempt.id)).state, "settled");
      const receipt = await svc.receipt(q.quoteId);
      assert.ok(receipt);
      await consume(svc);
      const status = await svc.status(q.quoteId);
      assert.equal(status.delivery, "delivered");
      // Another merchant sees nothing of this checkout.
      assert.equal(await other.get(q.quoteId), null);
      assert.equal(await other.receipt(q.quoteId), null);
      return {
        counts: { collections: charges(q.quoteId), receipts: 1, deliveries: effects.get(receipt.id) },
        notes: ["Authorized grant, hold and pass count are merchant-side (FanParking): not run"],
      };
    });

    await scenario("T02", "Duplicate initial POST and parallel retries", "sim", async () => {
      const [q1, q2] = await Promise.all([svc.issue(terms("t02"), "t02"), svc.issue(terms("t02"), "t02")]);
      assert.equal(q1.quoteId, q2.quoteId);
      const begins = await Promise.all([1, 2, 3].map(() => svc.begin(q1.quoteId, "sim", "t02")));
      assert.equal(new Set(begins.map((b) => b.attempt.id)).size, 1);
      await Promise.all(begins.map((b) => svc.initiate(b.attempt.id)));
      const receipt = await svc.receipt(q1.quoteId);
      // Restart: a new store connection and service, same approval key.
      svc = await connect("parking-test");
      const again = await svc.begin(q1.quoteId, "sim", "t02");
      assert.equal(again.receipt?.id, receipt.id);
      await consume(svc);
      return {
        counts: { collections: charges(q1.quoteId), receipts: 1, quotes: 1, attempts: 1, deliveries: effects.get(receipt.id) },
        notes: ["Same receipt returned after restart", "Hold creation and confirmation codes are merchant-side: not run"],
      };
    });

    await scenario("T03", "Wrong amount, method, destination or expired quote", "sim", async () => {
      const q = await svc.issue(terms("t03"), "t03");
      await assert.rejects(svc.issue(terms("t03", 5600), "t03"), /conflict/i);
      await assert.rejects(svc.begin(q.quoteId, "card", "t03-card"));
      const a = (await svc.begin(q.quoteId, "sim", "t03-wrong")).attempt;
      // A provider event naming another account or environment is refused.
      await assert.rejects(send(svc, "sim", event(a, q, { account: "acct_other" })), /rejected/);
      await assert.rejects(send(svc, "sim", event(a, q, { environment: "test" })), /rejected/);
      // An amount below the quote is not a settlement.
      const short = await send(svc, "sim", event(a, q, {}, { amountMinor: 5499 })).catch((e) => e);
      assert.equal(await svc.receipt(q.quoteId), null, String(short?.message ?? short?.state));
      const e = await svc.issue(terms("t03-expired", 5500, 200), "t03-expired");
      await sleep(300);
      await assert.rejects(svc.begin(e.quoteId, "sim", "t03-expired"), /Expired/);
      return {
        counts: { collections: charges(q.quoteId) + charges(e.quoteId), receipts: 0 },
        notes: [
          "Changed amount conflicts; unknown method refused; wrong account, environment and short amount yield no receipt; expired quote refuses a start",
          "Wrong customer and expired grant are merchant-side (FanParking): not run",
        ],
      };
    });

    await scenario("T04", "Crash around the provider response and the booking commit", "sim", async () => {
      // Lost response, then restart: the original attempt recovers.
      const q = await svc.issue(terms("lose-t04"), "lose-t04");
      const a = (await svc.begin(q.quoteId, "sim", "t04")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "unavailable");
      await assert.rejects(svc.begin(q.quoteId, "alt", "t04-alt"), /unresolved/);
      svc = await connect("parking-test");
      const rec = await svc.reconcile(a.id);
      assert.equal(rec.state, "settled");
      const receipt = await svc.receipt(q.quoteId);
      assert.equal(receipt.id, a.id);
      // Booking: crash after committing the effect, before acknowledging.
      await consume(svc, { crashBeforeAck: true });
      svc = await connect("parking-test");
      await consume(svc);
      assert.equal((await svc.status(q.quoteId)).delivery, "delivered");
      return {
        counts: { collections: charges(q.quoteId), receipts: 1, deliveries: effects.get(receipt.id) },
        notes: [
          "Lost response, then restart: the same receipt after reconciliation",
          "Delivery replayed after a crash before acknowledgement: one effect",
          "Worker crashes before and after the provider call run in the recovery drill (see drill rows)",
        ],
      };
    });

    await scenario("T05", "Two offered methods settle", "sim+alt", async () => {
      const q = await svc.issue(terms("pend-t05"), "pend-t05");
      const a = (await svc.begin(q.quoteId, "sim", "t05")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      // The payer also paid with the second method; both providers report it.
      const first = await send(svc, "sim", event(a, q));
      assert.equal(first.state, "settled");
      // The second method's payment arrives as another settlement of the quote.
      const { store } = handles[handles.length - 1];
      const { tenantKey } = await import("minutegate/stores");
      await store.record(
        tenantKey("parking-test", "demo"),
        a.id,
        { status: "settled", quoteId: q.quoteId, payeeRef: "acct_sim", amountMinor: 5500, currency: "USD", transactionId: "evt_tx_" + randomUUID(), settledAtMs: Date.now() - 1 },
        Date.now(),
      );
      const settlements = await svc.settlements(q.quoteId);
      const comp = await svc.compensation(q.quoteId);
      assert.equal(settlements.length, 2);
      assert.deepEqual(comp?.reasons, ["duplicate_settlement"]);
      assert.equal((await svc.receipt(q.quoteId)).id, first.receipt.id);
      return {
        counts: { receipts: 1, settlements: settlements.length, cases: 1 },
        notes: [
          "One winning receipt, two recorded payments, one compensation case",
          "The second payment is recorded through the store, as the simulated ledger cannot charge a second method while the first is open",
        ],
      };
    });

    await scenario("T06", "Delayed webhook and out-of-order duplicate events", "sim", async () => {
      const q = await svc.issue(terms("pend-t06"), "pend-t06");
      const a = (await svc.begin(q.quoteId, "sim", "t06")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      await sleep(5);
      await svc.reconcileDue();
      const good = event(a, q);
      assert.equal((await send(svc, "sim", good)).state, "settled");
      assert.equal((await send(svc, "sim", good)).duplicate, true);
      const stale = await send(svc, "sim", { ...event(a, q), result: { status: "pending" } });
      assert.equal(stale.state, "settled");
      assert.equal((await svc.reconcile(a.id)).state, "settled");
      const settlements = await svc.settlements(q.quoteId);
      assert.equal(settlements.length, 1);
      return {
        counts: { receipts: 1, settlements: 1, duplicateEvents: 1 },
        notes: ["Replayed event is a no-op; a stale pending event never regresses state"],
      };
    });

    await scenario("T07", "Lost stall, late payment and last-second hold boundary", "sim", async () => {
      const inTime = await svc.issue(terms("pend-t07a", 5500, 300), "pend-t07a");
      const ta = (await svc.begin(inTime.quoteId, "sim", "t07a")).attempt;
      const tooLate = await svc.issue(terms("pend-t07b", 5500, 300), "pend-t07b");
      const tb = (await svc.begin(tooLate.quoteId, "sim", "t07b")).attempt;
      const paidAt = Date.now();
      await sleep(400);
      const okay = await send(svc, "sim", event(ta, inTime, {}, { settledAtMs: paidAt }));
      assert.equal(okay.state, "settled");
      assert.equal((await svc.status(inTime.quoteId)).discoveredLate, true);
      const late = await send(svc, "sim", event(tb, tooLate, {}, { settledAtMs: Date.now() - 1 }));
      assert.equal(late.state, "rejected");
      assert.equal(late.receipt, null);
      assert.deepEqual((await svc.compensation(tooLate.quoteId))?.reasons, ["late_payment"]);
      // The stall was lost after payment: evidence stays and a case opens.
      const note = (await svc.deliveries(100)).find((n) => n.quoteId === inTime.quoteId);
      assert.equal((await svc.acknowledge(note.id, "lost")).state, "lost");
      assert.deepEqual((await svc.compensation(inTime.quoteId))?.reasons, ["inventory_lost"]);
      return {
        counts: { receipts: 1, lateSettlements: 1, cases: 2, bookings: 0 },
        notes: [
          "Paid before expiry but seen late: receipt, flagged discoveredLate",
          "Paid after expiry: no receipt, late_payment case",
          "Lost stall after payment: inventory_lost case, no booking",
        ],
      };
    });

    await scenario("T09", "Cancellation and partial multi-event return", "sim", async () => {
      const q = await svc.issue(terms("t09"), "t09");
      const a = (await svc.begin(q.quoteId, "sim", "t09")).attempt;
      await svc.initiate(a.id);
      const [s] = await svc.settlements(q.quoteId);
      const r1 = await svc.refund({ settlementId: s.id, amountMinor: 2000, reason: "cancellation", approvedBy: "ops-1" }, "t09-r1");
      const r2 = await svc.refund({ settlementId: s.id, amountMinor: 3500, reason: "cancellation", approvedBy: "ops-1" }, "t09-r2");
      await assert.rejects(
        svc.refund({ settlementId: s.id, amountMinor: 1, reason: "cancellation", approvedBy: "ops-1" }, "t09-r3"),
        /exceeds/,
      );
      // The simulated method cannot reverse a transfer: an operator closes it.
      assert.equal(r1.state, "manual_review");
      await svc.resolveManualRefund(r1.id, "confirmed", { operator: "ops-1", reference: "manual-ref-1" });
      await svc.resolveManualRefund(r2.id, "failed", { operator: "ops-1", reference: "manual-ref-2" });
      const refunds = await svc.refunds(q.quoteId);
      const states = refunds.map((r) => r.state).sort();
      assert.deepEqual(states, ["confirmed", "failed"]);
      const returned = refunds.filter((r) => r.state !== "failed").reduce((n, r) => n + r.amountMinor, 0);
      assert.ok(returned <= 5500);
      return {
        counts: { collections: charges(q.quoteId), refunds: refunds.length, returnedMinor: returned, collectedMinor: 5500 },
        notes: [
          "Two partial returns within the collection; a third over the cap is refused",
          "Manual review closed by a named operator; a failed return releases its amount",
          "Customer-facing status is merchant-side (FanParking): not run",
        ],
      };
    });

    await scenario("T10", "Rollback with active checkouts", "sim", async () => {
      const q = await svc.issue(terms("pend-t10"), "pend-t10");
      const a = (await svc.begin(q.quoteId, "sim", "t10")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      // Roll back: stop new payments, keep recovery for open attempts.
      const paused = await connect("parking-test", { paused: () => true });
      await assert.rejects(paused.issue(terms("t10-new"), "t10-new"), /paused/);
      await assert.rejects(paused.begin(q.quoteId, "alt", "t10-alt"), /paused/);
      assert.equal((await send(paused, "sim", event(a, q))).state, "settled");
      await consume(paused);
      assert.equal((await paused.status(q.quoteId)).delivery, "delivered");
      const [s] = await paused.settlements(q.quoteId);
      const r = await paused.refund({ settlementId: s.id, amountMinor: 500, reason: "cancellation", approvedBy: "ops-1" }, "t10-r1");
      assert.equal(r.state, "manual_review");
      return {
        counts: { newQuotes: 0, receipts: 1, deliveries: 1, refunds: 1 },
        notes: ["While paused: new quotes and attempts refused; events, delivery and refunds continue"],
      };
    });

    // T08 needs real provider sandboxes and device checks. Record it as not run.
    for (const [method, why] of [
      ["card", "Stripe sandbox needs MG-52 test keys (Gil)"],
      ["apple-pay", "Needs the Stripe sandbox and device eligibility checks"],
      ["fallback", "Wallet fallback is merchant-side (FanParking web checkout)"],
      ["lightning", "Simulated L402 coverage runs in the repository test suite (test/lightning.test.ts), not against this archive; no test network run"],
      ["usdc-base-sepolia", "Simulated x402 coverage runs in the repository test suite (test/usdc.test.ts), not against this archive; no Base Sepolia run"],
    ])
      results.push({ id: "T08", title: "Method parity: " + method, engine, environment: "test", method, providerMode: "none", counts: {}, outcome: "unrun", notes: [why] });

    // Every simulated collection is explained by exactly one receipt.
    const charged = readLedger(ctx.ledger).filter((e) => e.kind === "charge");
    let unexplained = 0;
    for (const c of charged) if (!(await svc.receipt(c.quoteId))) unexplained++;
    const duplicates = [...effects.values()].filter((n) => n !== 1).length;
    return { results, collections: charged.length, unexplained, duplicates };
  } finally {
    for (const h of handles) await h.close();
    if (admin) {
      await admin.query("DROP SCHEMA " + ctx.schema + " CASCADE");
      await admin.end();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const i = process.argv.indexOf("--engine");
const engine = i >= 0 ? process.argv[i + 1] : "sqlite";
assert.ok(["sqlite", "postgres"].includes(engine), "Unknown engine");
const { results, collections, unexplained, duplicates } = await run(engine);
for (const row of results) console.log(JSON.stringify(row));
const tally = (o) => results.filter((r) => r.outcome === o).length;
console.log(
  JSON.stringify({
    engine,
    pass: tally("pass"),
    fail: tally("fail"),
    unrun: tally("unrun"),
    collections,
    unexplained,
    duplicateDeliveries: duplicates,
    note: "simulated providers only; receipts are settlement evidence, not bookings",
  }),
);
if (tally("fail") > 0 || unexplained > 0 || duplicates > 0) process.exitCode = 1;
