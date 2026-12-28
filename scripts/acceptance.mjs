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
// no quote IDs, start keys, proofs or transaction IDs. A failed scenario
// records only the label of the step that failed, never the error text,
// which can carry IDs.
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
  // Every quote the run creates, so the closing checks can walk them all.
  const issued = new Set();
  const issue = async (s, t, key) => {
    const q = await s.issue(t, key);
    issued.add(q.quoteId);
    return q;
  };
  // The fake booking consumer. It commits one effect per receipt ID, as a
  // merchant keyed on receipt IDs would, and counts every delivery it sees,
  // replays included. Two receipt IDs delivered for one quote are two
  // effects for one payment: a real double effect.
  const seen = new Map(); // receipt ID -> deliveries seen
  const effects = new Map(); // quote ID -> receipt IDs committed
  const consume = async (svc, { crashBeforeAck = false } = {}) => {
    for (const note of await svc.deliveries(100)) {
      seen.set(note.receiptId, (seen.get(note.receiptId) ?? 0) + 1);
      if (!effects.has(note.quoteId)) effects.set(note.quoteId, new Set());
      effects.get(note.quoteId).add(note.receiptId);
      if (crashBeforeAck) return;
      await svc.acknowledge(note.id, "delivered");
    }
  };
  const effectsOf = (quoteId) => effects.get(quoteId)?.size ?? 0;
  // One collection, one receipt and exactly one delivered effect, for that
  // receipt, per paid quote.
  const oncePaid = async (s, quoteId) => {
    assert.equal(charges(quoteId), 1, "one collection");
    const receipt = await s.receipt(quoteId);
    assert.ok(receipt, "one receipt");
    return receipt;
  };
  // Row counts reported in a scenario's result are read back, never typed in.
  const receiptsOf = async (s, ...quoteIds) => {
    let n = 0;
    for (const id of quoteIds) if (await s.receipt(id)) n++;
    return n;
  };
  const onceDelivered = (quoteId, receipt) => {
    assert.equal(effectsOf(quoteId), 1, "one effect");
    assert.ok(effects.get(quoteId).has(receipt.id), "effect for the receipt");
  };
  const results = [];
  const record = (id, title, method, counts, outcome, notes = []) =>
    results.push({ id, title, engine, environment: "demo", method, providerMode: MODE, counts, outcome, notes });
  // A scenario that throws is recorded as a fail, and the run goes on. Only
  // the label of the failed step is kept: an assertion message can quote
  // actual values, IDs included.
  const scenario = async (id, title, method, body) => {
    let label = "setup";
    const step = (name) => {
      label = name;
    };
    try {
      const { counts, notes } = await body(step);
      record(id, title, method, counts, "pass", notes);
    } catch (e) {
      const kind = e && /^[A-Za-z]+$/.test(String(e.name)) ? e.name : "Error";
      record(id, title, method, {}, "fail", ["Failed at step: " + label + " (" + kind + ")"]);
    }
  };
  try {
    let svc = await connect("parking-test");
    const other = await connect("api-test");

    await scenario("T01", "Fresh checkout", "sim", async (step) => {
      step("issue and begin");
      const q = await issue(svc, terms("t01"), "t01");
      const { attempt } = await svc.begin(q.quoteId, "sim", "t01");
      step("initiate settles");
      assert.equal((await svc.initiate(attempt.id)).state, "settled");
      step("one collection and one receipt");
      const receipt = await oncePaid(svc, q.quoteId);
      step("delivery");
      await consume(svc);
      assert.equal((await svc.status(q.quoteId)).delivery, "delivered");
      onceDelivered(q.quoteId, receipt);
      step("another merchant sees nothing");
      assert.equal(await other.get(q.quoteId), null);
      assert.equal(await other.receipt(q.quoteId), null);
      return {
        counts: { collections: charges(q.quoteId), receipts: await receiptsOf(svc, q.quoteId), deliveries: effectsOf(q.quoteId) },
        notes: ["Authorized grant, hold and pass count are merchant-side (FanParking): not run"],
      };
    });

    await scenario("T02", "Duplicate initial POST and parallel retries", "sim", async (step) => {
      step("parallel duplicate issue");
      const [q1, q2] = await Promise.all([issue(svc, terms("t02"), "t02"), issue(svc, terms("t02"), "t02")]);
      assert.equal(q1.quoteId, q2.quoteId);
      step("parallel begin");
      const begins = await Promise.all([1, 2, 3].map(() => svc.begin(q1.quoteId, "sim", "t02")));
      const attempts = new Set(begins.map((b) => b.attempt.id)).size;
      assert.equal(attempts, 1);
      step("parallel initiate");
      await Promise.all(begins.map((b) => svc.initiate(b.attempt.id)));
      step("one collection and one receipt");
      const receipt = await oncePaid(svc, q1.quoteId);
      // Restart: a new store connection and service, same approval key.
      step("same receipt after restart");
      svc = await connect("parking-test");
      const again = await svc.begin(q1.quoteId, "sim", "t02");
      assert.equal(again.receipt?.id, receipt.id);
      step("delivery");
      await consume(svc);
      onceDelivered(q1.quoteId, receipt);
      return {
        counts: { collections: charges(q1.quoteId), receipts: await receiptsOf(svc, q1.quoteId), quotes: new Set([q1.quoteId, q2.quoteId]).size, attempts, deliveries: effectsOf(q1.quoteId) },
        notes: ["Same receipt returned after restart", "Hold creation and confirmation codes are merchant-side: not run"],
      };
    });

    await scenario("T03", "Wrong amount, method, destination or expired quote", "sim", async (step) => {
      step("changed amount conflicts");
      const q = await issue(svc, terms("t03"), "t03");
      await assert.rejects(svc.issue(terms("t03", 5600), "t03"), /conflict/i);
      step("unknown method refused");
      await assert.rejects(svc.begin(q.quoteId, "card", "t03-card"));
      const a = (await svc.begin(q.quoteId, "sim", "t03-wrong")).attempt;
      // A provider event naming another account or environment is refused.
      step("wrong account or environment refused");
      await assert.rejects(send(svc, "sim", event(a, q, { account: "acct_other" })), /rejected/);
      await assert.rejects(send(svc, "sim", event(a, q, { environment: "test" })), /rejected/);
      // An amount below the quote is not a settlement.
      step("short amount yields no receipt");
      await send(svc, "sim", event(a, q, {}, { amountMinor: 5499 })).catch(() => null);
      assert.equal(await svc.receipt(q.quoteId), null);
      step("expired quote refuses a start");
      const e = await issue(svc, terms("t03-expired", 5500, 200), "t03-expired");
      await sleep(300);
      await assert.rejects(svc.begin(e.quoteId, "sim", "t03-expired"), /Expired/);
      step("no collection");
      const collections = charges(q.quoteId) + charges(e.quoteId);
      assert.equal(collections, 0);
      return {
        counts: { collections, receipts: await receiptsOf(svc, q.quoteId, e.quoteId) },
        notes: [
          "Changed amount conflicts; unknown method refused; wrong account, environment and short amount yield no receipt; expired quote refuses a start",
          "Wrong customer and expired grant are merchant-side (FanParking): not run",
        ],
      };
    });

    await scenario("T04", "Crash around the provider response and the booking commit", "sim", async (step) => {
      // Lost response, then restart: the original attempt recovers.
      step("lost provider response");
      const q = await issue(svc, terms("lose-t04"), "lose-t04");
      const a = (await svc.begin(q.quoteId, "sim", "t04")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "unavailable");
      step("second method refused while unresolved");
      await assert.rejects(svc.begin(q.quoteId, "alt", "t04-alt"), /unresolved/);
      step("reconcile after restart");
      svc = await connect("parking-test");
      const rec = await svc.reconcile(a.id);
      assert.equal(rec.state, "settled");
      step("one collection and one receipt");
      const receipt = await oncePaid(svc, q.quoteId);
      assert.equal(receipt.id, a.id);
      // Booking: crash after committing the effect, before acknowledging.
      step("delivery, crash before acknowledgement");
      await consume(svc, { crashBeforeAck: true });
      assert.equal(seen.get(receipt.id), 1, "delivered once before the crash");
      step("delivery replayed after restart");
      svc = await connect("parking-test");
      await consume(svc);
      assert.equal(seen.get(receipt.id), 2, "the delivery came back after the crash");
      assert.equal((await svc.status(q.quoteId)).delivery, "delivered");
      step("one effect");
      onceDelivered(q.quoteId, receipt);
      return {
        counts: { collections: charges(q.quoteId), receipts: await receiptsOf(svc, q.quoteId), deliveriesSeen: seen.get(receipt.id), deliveries: effectsOf(q.quoteId) },
        notes: [
          "Lost response, then restart: the same receipt after reconciliation",
          "Delivery replayed after a crash before acknowledgement: seen twice, one effect",
          "Worker crashes before and after the provider call run in the recovery drill (see drill rows)",
        ],
      };
    });

    await scenario("T05", "Two offered methods settle", "sim+alt", async (step) => {
      step("pending attempt");
      const q = await issue(svc, terms("pend-t05"), "pend-t05");
      const a = (await svc.begin(q.quoteId, "sim", "t05")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      step("first payment settles");
      const first = await send(svc, "sim", event(a, q));
      assert.equal(first.state, "settled");
      // A second payment for the same quote: another signed status event for
      // the same attempt, with a different provider transaction.
      step("second payment through ingest");
      const second = await send(svc, "sim", event(a, q));
      assert.notEqual(second.duplicate, true);
      assert.equal(second.state, "settled");
      assert.equal(second.receipt?.id, first.receipt.id);
      step("two settlements, one receipt, one case");
      const settlements = await svc.settlements(q.quoteId);
      assert.equal(settlements.length, 2);
      assert.deepEqual(settlements.map((s) => s.state).sort(), ["conflict", "won"]);
      assert.equal((await svc.receipt(q.quoteId)).id, first.receipt.id);
      const comp = await svc.compensation(q.quoteId);
      assert.deepEqual(comp?.reasons, ["duplicate_settlement"]);
      const extra = settlements.find((s) => s.state === "conflict");
      assert.deepEqual(comp.settlements, [extra.id]);

      // Across methods: begin refuses a second method while the first attempt
      // is open, so the first attempt is declined first. The sim attempt was
      // never started, so reconciliation voids its key and declines it; alt
      // then takes the payment; then a signed sim event reports a payment for
      // the declined sim attempt (provider evidence that arrives after our
      // lookup found nothing).
      step("cross-method: sim attempt declined");
      const x = await issue(svc, terms("pend-t05x"), "pend-t05x");
      const xs = (await svc.begin(x.quoteId, "sim", "t05x-sim")).attempt;
      assert.equal((await svc.reconcile(xs.id)).state, "declined");
      step("cross-method: alt settles");
      const xa = (await svc.begin(x.quoteId, "alt", "t05x-alt")).attempt;
      assert.equal((await svc.initiate(xa.id)).state, "pending");
      const altPaid = await send(svc, "alt", event(xa, x));
      assert.equal(altPaid.state, "settled");
      assert.equal(altPaid.receipt.id, xa.id);
      step("cross-method: late signed sim payment");
      const simPaid = await send(svc, "sim", event(xs, x));
      assert.equal(simPaid.receipt.id, xa.id, "the alt receipt stays the winner");
      step("cross-method: two settlements on two methods, one receipt, one case");
      const xSettlements = await svc.settlements(x.quoteId);
      assert.deepEqual(xSettlements.map((s) => s.method).sort(), ["alt", "sim"]);
      const xWon = xSettlements.find((s) => s.state === "won");
      const xExtra = xSettlements.find((s) => s.state === "conflict");
      assert.equal(xWon?.method, "alt");
      assert.equal(xExtra?.method, "sim");
      assert.equal((await svc.receipt(x.quoteId)).id, xa.id);
      const xComp = await svc.compensation(x.quoteId);
      assert.deepEqual(xComp?.reasons, ["duplicate_settlement"]);
      assert.deepEqual(xComp.settlements, [xExtra.id]);
      return {
        counts: {
          receipts: await receiptsOf(svc, q.quoteId, x.quoteId),
          settlements: settlements.length + xSettlements.length,
          crossMethodSettlements: xSettlements.length,
          cases: (comp ? 1 : 0) + (xComp ? 1 : 0),
          caseSettlements: comp.settlements.length + xComp.settlements.length,
        },
        notes: [
          "Same method: a second payment for the same attempt (a different provider transaction) arrives as a signed event through ingest: one winning receipt, two settlements, one duplicate_settlement case",
          "Across methods: a sim attempt declined by reconciliation, then alt settles, then a signed sim event reports a payment for the declined attempt: the alt receipt stays the winner, the sim settlement is the case's extra one",
          "Not exercised: two methods paid while both attempts are open, which begin prevents by design (one open attempt per quote)",
        ],
      };
    });

    await scenario("T06", "Delayed webhook and out-of-order duplicate events", "sim", async (step) => {
      step("pending attempt");
      const q = await issue(svc, terms("pend-t06"), "pend-t06");
      const a = (await svc.begin(q.quoteId, "sim", "t06")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      step("reconciliation before the webhook");
      await sleep(5);
      const due = await svc.reconcileDue();
      assert.ok(due.every((d) => d.state !== "settled"), "no settlement from a pending lookup");
      assert.equal((await svc.settlements(q.quoteId)).length, 0);
      step("delayed webhook settles");
      const good = event(a, q);
      assert.equal((await send(svc, "sim", good)).state, "settled");
      step("replayed event is a no-op");
      const replay = await send(svc, "sim", good);
      assert.equal(replay.duplicate, true);
      step("stale pending event does not regress");
      const stale = await send(svc, "sim", { ...event(a, q), result: { status: "pending" } });
      assert.equal(stale.state, "settled");
      assert.equal((await svc.reconcile(a.id)).state, "settled");
      step("reconciliation after settlement does not re-settle");
      await sleep(5);
      const later = await svc.reconcileDue();
      assert.ok(!later.some((d) => d.attemptId === a.id), "a settled attempt is not due");
      const settlements = await svc.settlements(q.quoteId);
      assert.equal(settlements.length, 1);
      assert.equal(await svc.compensation(q.quoteId), null);
      return {
        counts: { receipts: (await svc.receipt(q.quoteId)) ? 1 : 0, settlements: settlements.length, duplicateEvents: replay.duplicate ? 1 : 0 },
        notes: ["Replayed event is a no-op; a stale pending event never regresses state; reconciliation before and after the webhook adds no settlement"],
      };
    });

    await scenario("T07", "Lost stall, late payment and last-second hold boundary", "sim", async (step) => {
      step("two short holds");
      const ttl = 1000;
      const inTimeTerms = terms("pend-t07a", 5500, ttl);
      const inTime = await issue(svc, inTimeTerms, "pend-t07a");
      const ta = (await svc.begin(inTime.quoteId, "sim", "t07a")).attempt;
      const tooLateTerms = terms("pend-t07b", 5500, ttl);
      const tooLate = await issue(svc, tooLateTerms, "pend-t07b");
      const tb = (await svc.begin(tooLate.quoteId, "sim", "t07b")).attempt;
      const paidAt = Date.now();
      assert.ok(paidAt < inTimeTerms.expiresAtMs, "payment time falls inside the hold");
      step("wait past expiry");
      await sleep(Math.max(tooLateTerms.expiresAtMs, inTimeTerms.expiresAtMs) - Date.now() + 100);
      step("paid in time, seen late");
      const okay = await send(svc, "sim", event(ta, inTime, {}, { settledAtMs: paidAt }));
      assert.equal(okay.state, "settled");
      assert.equal((await svc.status(inTime.quoteId)).discoveredLate, true);
      step("paid after expiry");
      const late = await send(svc, "sim", event(tb, tooLate, {}, { settledAtMs: Date.now() - 1 }));
      assert.equal(late.state, "rejected");
      assert.equal(late.receipt, null);
      assert.deepEqual((await svc.compensation(tooLate.quoteId))?.reasons, ["late_payment"]);
      // The stall was lost after payment: evidence stays and a case opens.
      step("stall lost after payment");
      const note = (await svc.deliveries(100)).find((n) => n.quoteId === inTime.quoteId);
      assert.equal((await svc.acknowledge(note.id, "lost")).state, "lost");
      assert.deepEqual((await svc.compensation(inTime.quoteId))?.reasons, ["inventory_lost"]);
      const pair = [inTime.quoteId, tooLate.quoteId];
      let receipts = 0;
      let cases = 0;
      for (const id of pair) {
        if (await svc.receipt(id)) receipts++;
        if (await svc.compensation(id)) cases++;
      }
      const lateSettlements = (await svc.settlements(tooLate.quoteId)).filter((s) => s.state === "late").length;
      assert.equal(receipts, 1);
      assert.equal(lateSettlements, 1);
      return {
        counts: { receipts, lateSettlements, cases, bookings: effectsOf(inTime.quoteId) + effectsOf(tooLate.quoteId) },
        notes: [
          "Paid before expiry but seen late: receipt, flagged discoveredLate",
          "Paid after expiry: no receipt, late_payment case",
          "Lost stall after payment: inventory_lost case, no booking",
        ],
      };
    });

    await scenario("T09", "Cancellation and partial multi-event return", "sim", async (step) => {
      step("paid checkout");
      const q = await issue(svc, terms("t09"), "t09");
      const a = (await svc.begin(q.quoteId, "sim", "t09")).attempt;
      await svc.initiate(a.id);
      const receipt = await oncePaid(svc, q.quoteId);
      assert.equal(receipt.id, a.id);
      const [s] = await svc.settlements(q.quoteId);
      const ask = (amountMinor, key) =>
        svc.refund({ settlementId: s.id, amountMinor, reason: "cancellation", approvedBy: "ops-1" }, key);
      step("two partial returns");
      const r1 = await ask(2000, "t09-r1");
      const r2 = await ask(3500, "t09-r2");
      step("return over the cap refused");
      await assert.rejects(ask(1, "t09-r3"), /exceeds/);
      // The simulated method cannot reverse a transfer: an operator closes it.
      step("manual review closed by an operator");
      assert.equal(r1.state, "manual_review");
      await svc.resolveManualRefund(r1.id, "confirmed", { operator: "ops-1", reference: "manual-ref-1" });
      await svc.resolveManualRefund(r2.id, "failed", { operator: "ops-1", reference: "manual-ref-2" });
      step("failed return frees its amount");
      const r4 = await ask(3500, "t09-r4");
      assert.equal(r4.state, "manual_review");
      step("cap holds after the freed amount is reused");
      await assert.rejects(ask(1, "t09-r5"), /exceeds/);
      await svc.resolveManualRefund(r4.id, "confirmed", { operator: "ops-1", reference: "manual-ref-4" });
      step("refund ledger");
      const refunds = await svc.refunds(q.quoteId);
      assert.deepEqual(refunds.map((r) => r.state).sort(), ["confirmed", "confirmed", "failed"]);
      const returned = refunds.filter((r) => r.state !== "failed").reduce((n, r) => n + r.amountMinor, 0);
      assert.equal(returned, q.amountMinor);
      return {
        counts: { collections: charges(q.quoteId), refunds: refunds.length, failedRefunds: refunds.filter((r) => r.state === "failed").length, returnedMinor: returned, collectedMinor: q.amountMinor },
        notes: [
          "Two partial returns within the collection; a third over the cap is refused",
          "Manual review closed by a named operator; a failed return releases its amount, which a new return then uses, and the cap still holds",
          "Customer-facing status is merchant-side (FanParking): not run",
        ],
      };
    });

    await scenario("T10", "Rollback with active checkouts", "sim", async (step) => {
      step("pending attempt");
      const q = await issue(svc, terms("pend-t10"), "pend-t10");
      const a = (await svc.begin(q.quoteId, "sim", "t10")).attempt;
      assert.equal((await svc.initiate(a.id)).state, "pending");
      // Roll back: stop new payments, keep recovery for open attempts.
      step("paused: new quotes and attempts refused");
      const paused = await connect("parking-test", { paused: () => true });
      await assert.rejects(paused.issue(terms("t10-new"), "t10-new"), /paused/);
      await assert.rejects(paused.begin(q.quoteId, "alt", "t10-alt"), /paused/);
      step("paused: event settles");
      assert.equal((await send(paused, "sim", event(a, q))).state, "settled");
      const receipt = await paused.receipt(q.quoteId);
      assert.ok(receipt);
      step("paused: delivery");
      await consume(paused);
      assert.equal((await paused.status(q.quoteId)).delivery, "delivered");
      onceDelivered(q.quoteId, receipt);
      step("paused: refund");
      const [s] = await paused.settlements(q.quoteId);
      const r = await paused.refund({ settlementId: s.id, amountMinor: 500, reason: "cancellation", approvedBy: "ops-1" }, "t10-r1");
      assert.equal(r.state, "manual_review");
      return {
        counts: {
          // Read back: the refused quote's resource has no quote at all.
          newQuotes: (await svc.trace({ resourceId: "t10-new" })) ? 1 : 0,
          receipts: await receiptsOf(paused, q.quoteId),
          deliveries: effectsOf(q.quoteId),
          refunds: (await paused.refunds(q.quoteId)).length,
        },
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

    // Closing checks over the whole run. Deliveries still pending (T05, T06)
    // are consumed first, so every receipt's delivery is counted.
    await consume(svc);
    // Every simulated collection is explained by a receipt.
    const charged = readLedger(ctx.ledger).filter((e) => e.kind === "charge");
    let unexplained = 0;
    for (const c of charged) if (!(await svc.receipt(c.quoteId))) unexplained++;
    // Every settlement of every quote the run created is the quote's winning
    // receipt or is covered by the quote's compensation case.
    let settlementsChecked = 0;
    let unexplainedSettlements = 0;
    let duplicates = 0;
    for (const quoteId of issued) {
      const receipt = await svc.receipt(quoteId);
      const comp = await svc.compensation(quoteId);
      for (const s of await svc.settlements(quoteId)) {
        settlementsChecked++;
        const wins = receipt && s.attemptId === receipt.id && s.transactionId === receipt.transactionId;
        if (!wins && !comp?.settlements.includes(s.id)) unexplainedSettlements++;
      }
      // One distinct delivered receipt per quote, and only the quote's own.
      const delivered = effects.get(quoteId) ?? new Set();
      if (delivered.size > 1 || [...delivered].some((id) => id !== receipt?.id)) duplicates++;
    }
    for (const quoteId of effects.keys()) if (!issued.has(quoteId)) duplicates++;
    const replays = [...seen.values()].reduce((n, c) => n + c - 1, 0);
    return { results, collections: charged.length, unexplained, settlementsChecked, unexplainedSettlements, duplicates, replays };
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
const { results, collections, unexplained, settlementsChecked, unexplainedSettlements, duplicates, replays } = await run(engine);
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
    settlementsChecked,
    unexplainedSettlements,
    duplicateDeliveries: duplicates,
    replayedDeliveries: replays,
    note: "simulated providers only; receipts are settlement evidence, not bookings",
  }),
);
if (tally("fail") > 0 || unexplained > 0 || unexplainedSettlements > 0 || settlementsChecked === 0 || duplicates > 0)
  process.exitCode = 1;
