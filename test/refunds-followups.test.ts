import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { Registry, type ProviderEvent } from "../src/sdk/adapters.js";
import { merchantService, type ServiceOptions } from "../src/sdk/server.js";
import { requestRefund, REFUND_RATE_MAX_AGE_MS } from "../src/sdk/refunds.js";
import { amountMsat } from "../src/sdk/lightning.js";
import { ledgerProvider, signLedgerEvent } from "../src/testing.js";
import type { Query } from "../src/sdk/store.js";

// Follow-ups to the PR #26 review notes (S1 to S3, QA). Simulated providers
// only: "sim" and "lightning" are file-ledger methods with no refund
// capability, so every refund goes to manual review.
const SECRET = "test-only-refund-event-secret";
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function setup(t: import("node:test").TestContext, options: ServiceOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mg-refund-fu-"));
  const store = await sqliteStore(join(dir, "m.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const methods = ["sim", "lightning"];
  const svc = await merchantService(
    async () => ({
      billerId: "parking-test",
      environment: "demo",
      retryBase: "https://parking.example/checkouts/",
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
        ledgerProvider({
          method,
          file: join(dir, "ledger.jsonl"),
          eventSecret: SECRET,
          behaviour: (q) => (q.resourceId.startsWith("pend") ? "pending" : "settle"),
        }),
      ),
    ),
    100,
    { providerTimeoutMs: 500, reconcileBaseMs: 1, maxReconcileRetries: 3, ...options },
  );
  let n = 0;
  const paid = async (method = "sim") => {
    const q = await svc.issue(
      { resourceId: "paid-" + ++n, currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 600000 },
      "issue-" + n,
    );
    const { attempt } = await svc.begin(q.quoteId, method, "begin-" + n);
    assert.equal((await svc.initiate(attempt.id)).state, "settled");
    const [s] = await svc.settlements(q.quoteId);
    return { q, attempt, s };
  };
  return { svc, store, paid };
}
const ask = (settlementId: string, amountMinor = 1000, extra: object = {}) => ({
  settlementId,
  amountMinor,
  reason: "cancellation" as const,
  approvedBy: "ops-1",
  ...extra,
});

test("late_payment refunds return the late settlement only, traced to the quote's case", async (t) => {
  const { svc } = await setup(t);
  const q = await svc.issue(
    { resourceId: "pend-late", currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 300 },
    "late",
  );
  const { attempt } = await svc.begin(q.quoteId, "sim", "late");
  assert.equal((await svc.initiate(attempt.id)).state, "pending");
  await sleep(400);
  const ev: ProviderEvent = {
    id: "evt_" + randomUUID(),
    account: "acct_sim",
    environment: "demo",
    startKey: attempt.startKey,
    kind: "status",
    occurredAtMs: Date.now(),
    result: {
      status: "settled",
      quoteId: q.quoteId,
      payeeRef: "acct_sim",
      amountMinor: 5500,
      currency: "USD",
      transactionId: "tx_late",
      settledAtMs: Date.now() - 1,
    },
  };
  const { payload, signature } = signLedgerEvent(SECRET, ev);
  assert.equal((await svc.ingest("sim", payload, signature)).state, "rejected");
  const [late] = await svc.settlements(q.quoteId);
  assert.equal(late.state, "late");
  const kase = (await svc.compensation(q.quoteId))!;
  assert.deepEqual(kase.reasons, ["late_payment"]);
  const r = await svc.refund({ ...ask(late.id, 5500), reason: "late_payment" }, "late-r1");
  assert.equal(r.state, "manual_review");
  assert.equal(r.reason, "late_payment");
  assert.equal(r.compensationId, kase.id);
  // Never more than the late settlement collected.
  await assert.rejects(svc.refund({ ...ask(late.id, 1), reason: "late_payment" }, "late-r2"), /exceeds/);
  // late_payment never targets a settlement that was not late.
  const other = await setup(t);
  const won = await other.paid();
  await assert.rejects(
    other.svc.refund({ ...ask(won.s.id), reason: "late_payment" }, "late-r3"),
    /Not a late settlement/,
  );
});

test("S1: authorizeRefund and authorizeOperator can refuse before anything changes", async (t) => {
  const asked: unknown[] = [];
  let allow: unknown = false;
  let operatorOk: unknown = false;
  const { svc, paid } = await setup(t, {
    authorizeRefund: async (a) => {
      asked.push(a);
      return allow as boolean;
    },
    authorizeOperator: async () => operatorOk as boolean,
  });
  const { q, s } = await paid();
  await assert.rejects(svc.refund(ask(s.id), "s1-r1"), /not authorized/);
  assert.deepEqual(await svc.refunds(q.quoteId), []);
  assert.deepEqual(asked, [{ requestKey: "s1-r1", input: ask(s.id) }]);
  // Only `true` allows: a truthy non-boolean refuses.
  allow = "yes";
  await assert.rejects(svc.refund(ask(s.id), "s1-r1"), /not authorized/);
  allow = true;
  const r = await svc.refund(ask(s.id), "s1-r1");
  assert.equal(r.state, "manual_review");
  await assert.rejects(
    svc.resolveManualRefund(r.id, "confirmed", { operator: "ops-2", reference: "hash-1" }),
    /Operator not authorized/,
  );
  assert.equal((await svc.getRefund(r.id))!.state, "manual_review");
  operatorOk = true;
  assert.equal(
    (await svc.resolveManualRefund(r.id, "confirmed", { operator: "ops-2", reference: "hash-1" })).state,
    "confirmed",
  );
  // Default, with no hooks: allowed as before.
  const plain = await setup(t);
  const p = await plain.paid();
  assert.equal((await plain.svc.refund(ask(p.s.id), "s1-plain")).state, "manual_review");
  await assert.rejects(merchantService(async () => null, plain.store, new Registry([]), 1, { authorizeRefund: "yes" as never }));
});

test("S1: authorizeRefund gets a frozen copy, and that same copy is what is requested", async (t) => {
  let seen: Record<string, unknown> | undefined;
  let mutate: (() => void) | undefined;
  const { svc, paid } = await setup(t, {
    authorizeRefund: async ({ input }) => {
      seen = input as unknown as Record<string, unknown>;
      // The caller changes its own object while the hook is deciding.
      mutate?.();
      return true;
    },
  });
  const { s } = await paid();
  const callerInput = ask(s.id, 1000);
  mutate = () => {
    callerInput.amountMinor = 2000;
    callerInput.approvedBy = "someone-else";
  };
  const r = await svc.refund(callerInput, "s1-copy");
  assert.ok(seen && Object.isFrozen(seen));
  assert.notEqual(seen, callerInput);
  assert.throws(() => {
    seen!.amountMinor = 1;
  }, TypeError);
  // The request used what the hook was shown, not the caller's later edit.
  assert.equal(r.amountMinor, 1000);
  assert.equal(r.approvedBy, "ops-1");
});

test("S2: verifyManualReference checks a manual confirmation's reference; failing a review needs no check", async (t) => {
  const seen: Array<{ reference: string; operator: string; method: string }> = [];
  const { svc, paid } = await setup(t, {
    verifyManualReference: async ({ refund, reference, operator }) => {
      seen.push({ reference, operator, method: refund.method });
      return reference === "onchain-hash-ok";
    },
  });
  const { s } = await paid();
  const r = await svc.refund(ask(s.id), "s2-r1");
  await assert.rejects(
    svc.resolveManualRefund(r.id, "confirmed", { operator: "ops-1", reference: "made-up" }),
    /not verified/,
  );
  assert.equal((await svc.getRefund(r.id))!.state, "manual_review");
  const ok = await svc.resolveManualRefund(r.id, "confirmed", { operator: "ops-1", reference: "onchain-hash-ok" });
  assert.equal(ok.state, "confirmed");
  assert.deepEqual(ok.evidence, { kind: "manual", reference: "onchain-hash-ok", operator: "ops-1" });
  const r2 = await svc.refund(ask(s.id), "s2-r2");
  assert.equal((await svc.resolveManualRefund(r2.id, "failed", { operator: "ops-1", reference: "none" })).state, "failed");
  assert.deepEqual(seen.map((x) => x.reference), ["made-up", "onchain-hash-ok"]);
  assert.equal(seen[0].method, "sim");
  await assert.rejects(svc.resolveManualRefund(r2.id, "maybe" as never, { operator: "ops-1", reference: "x" }));
});

test("S3: a Lightning refund records the day's rate and the sats it gives; bad rates are refused", async (t) => {
  const { svc, paid } = await setup(t);
  const ln = await paid("lightning");
  const rate = { source: "refund-day-rate", centsPerBtc: 654321000, atMs: Date.now() - 1000 };
  const r = await svc.refund(ask(ln.s.id, 5500, { rate }), "s3-r1");
  assert.deepEqual(r.rate, {
    ...rate,
    amountMsat: amountMsat(5500, rate.centsPerBtc).toString(),
    rounding: "ceil-sat",
  });
  assert.equal(r.rate!.amountMsat, "841000");
  assert.deepEqual((await svc.getRefund(r.id))!.rate, r.rate);
  // The trace shows it to operators.
  assert.deepEqual((await svc.trace({ quoteId: ln.q.quoteId }))!.refunds[0].rate, r.rate);
  // A resume may leave the rate out, but may not change it.
  assert.equal((await svc.refund(ask(ln.s.id, 5500), "s3-r1")).id, r.id);
  await assert.rejects(
    svc.refund(ask(ln.s.id, 5500, { rate: { ...rate, centsPerBtc: rate.centsPerBtc + 1 } }), "s3-r1"),
    /conflict/,
  );
  const now = Date.now();
  for (const [name, bad] of [
    ["stale", { ...rate, atMs: now - REFUND_RATE_MAX_AGE_MS - 60000 }],
    ["future", { ...rate, atMs: now + 60000 }],
    ["zero", { ...rate, centsPerBtc: 0 }],
    ["fraction", { ...rate, centsPerBtc: 1.5 }],
    ["no source", { ...rate, source: "" }],
    ["extra field", { ...rate, sats: 841 }],
  ] as const) {
    const other = await paid("lightning");
    await assert.rejects(svc.refund(ask(other.s.id, 100, { rate: bad }), "s3-bad-" + name.replace(/ /g, "-")), /Invalid refund rate/, name);
    assert.deepEqual(await svc.refunds(other.q.quoteId), [], name);
  }
  const card = await paid("sim");
  await assert.rejects(svc.refund(ask(card.s.id, 100, { rate }), "s3-sim"), /Lightning refunds only/);
});

test("a settlement whose quote row is missing gives a clean Unknown quote error", async () => {
  const query: Query = async (sql) => {
    if (sql.startsWith("SELECT quote_id, state, body FROM mg_settlements"))
      return [{ quote_id: "mg_gone", state: "won", body: JSON.stringify({ method: "sim", transactionId: "tx" }) }];
    return [];
  };
  await assert.rejects(
    requestRefund(query, "tenant", "key-1", ask("mgs_x"), Date.now()),
    (e: Error) => e.message === "Unknown quote",
  );
});
