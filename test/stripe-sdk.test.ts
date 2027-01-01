import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { Registry } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import type { Quote } from "../src/sdk/core.js";
import {
  fileSessionBook,
  readStripeSession,
  stripeAdapter,
  stripeSandboxReader,
  type StripeOptions,
  type StripeSession,
} from "../src/sdk/stripe.js";

// MG-42 fixture tests: no Stripe account, no network. J3 sandbox evidence
// waits on MG-52 (Gil sets up the dedicated test account).
const ACCOUNT = "acct_test123";
const realNow = Date.now;
const cardOffer = {
  method: "card",
  payeeRef: ACCOUNT,
  network: "stripe-test",
  asset: "USD",
  conversion: "identity",
};
function paidSession(q: Quote, startKey: string, id: string): StripeSession {
  return readStripeSession({
    id,
    livemode: false,
    mode: "payment",
    ui_mode: "embedded",
    status: "complete",
    payment_status: "paid",
    client_reference_id: q.quoteId,
    metadata: { mg_quote: q.quoteId, mg_key: startKey, mg_biller: q.billerId },
    currency: "usd",
    amount_total: q.amountMinor,
    expires_at: Math.floor(q.expiresAtMs / 1000) - 60,
    payment_intent: {
      id: "pi_" + id.slice(8),
      status: "succeeded",
      amount_received: q.amountMinor,
      currency: "usd",
      capture_method: "automatic",
      latest_charge: {
        id: "ch_" + id.slice(8),
        paid: true,
        captured: true,
        status: "succeeded",
        amount_captured: q.amountMinor,
        currency: "usd",
        refunded: false,
        amount_refunded: 0,
        disputed: false,
        created: Math.floor(Date.now() / 1000) - 5,
        livemode: false,
        payment_method_details: { type: "card", card: { wallet: null } },
      },
    },
  });
}
const openSession = (q: Quote, k: string, id: string): StripeSession => ({
  ...paidSession(q, k, id),
  status: "open",
  payment_status: "unpaid",
  payment_intent: null,
});
async function setup(t: import("node:test").TestContext, overrides: Partial<StripeOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mg-stripe-"));
  const store = await sqliteStore(join(dir, "merchant.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const sessions = new Map<string, { account: string; session: StripeSession }>();
  let reads = 0;
  const reader = {
    async read(id: string) {
      reads++;
      const s = sessions.get(id);
      if (!s) throw new Error("No such session");
      return structuredClone(s);
    },
  };
  const card = stripeAdapter({ account: ACCOUNT, reader, ...overrides });
  const svc = await merchantService(
    async () => ({
      billerId: "parking-test",
      environment: "demo",
      retryBase: "https://parking.example/checkouts/",
      destinations: [cardOffer],
    }),
    store,
    new Registry([card]),
    100,
    { providerTimeoutMs: 2000, reconcileBaseMs: 1, maxReconcileRetries: 3 },
  );
  let n = 0;
  const quote = (ttlMin = 35) =>
    svc.issue(
      { resourceId: "c-" + ++n, currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + ttlMin * 60000 },
      "i-" + n,
    );
  // The merchant creates a session (simulated) and the SDK imports it.
  async function started(key: string, ttlMin = 35) {
    const q = await quote(ttlMin);
    const { attempt } = await svc.begin(q.quoteId, "card", key);
    assert.equal((await svc.initiate(attempt.id)).state, "pending");
    const id = "cs_test_" + key.replace(/[^A-Za-z0-9]/g, "") + n;
    sessions.set(id, { account: ACCOUNT, session: openSession(q, attempt.startKey, id) });
    return { q, attempt, id };
  }
  const set = (id: string, change: (s: StripeSession) => void) => {
    const row = sessions.get(id)!;
    change(row.session);
  };
  return { card, svc, quote, started, sessions, set, dir, reads: () => reads, reader };
}

test("a paid, captured session settles once; a redirect alone is never evidence", async (t) => {
  const { card, svc, started, sessions, set } = await setup(t);
  const { q, attempt, id } = await started("k1");
  assert.deepEqual(await card.importSession(q, attempt.startKey, id), { ok: true, resumed: false });
  // An interrupted return: the session is still open and unpaid.
  assert.equal((await svc.verify(attempt.id, id)).state, "pending");
  assert.equal((await svc.verify(attempt.id, "success=true&session_id=" + id)).state, "pending");
  sessions.set(id, { account: ACCOUNT, session: paidSession(q, attempt.startKey, id) });
  const out = await svc.verify(attempt.id, id);
  assert.equal(out.state, "settled");
  assert.equal(out.receipt!.transactionId, "pi_" + id.slice(8));
  // The settlement names the attempt it was made for.
  const direct = await card.actions.lookup!(q, attempt.startKey);
  assert.equal(direct.status === "settled" ? direct.startKey : null, attempt.startKey);
  assert.deepEqual((await svc.verify(attempt.id, id)).receipt, out.receipt);
  // Import and resume never make or accept a second session for the attempt.
  assert.deepEqual(await card.importSession(q, attempt.startKey, id), { ok: true, resumed: true });
  set(id, (s) => (s.status = "complete"));
  assert.deepEqual(await card.importSession(q, attempt.startKey, "cs_test_other"), { ok: false, reason: "taken" });
});

test("the session must match account, mode, binding, currency, amount and hold", async (t) => {
  const { card, started, sessions } = await setup(t);
  const cases: Record<string, (s: StripeSession, q: Quote) => void> = {
    live: (s) => (s.livemode = true),
    mode: (s) => (s.mode = "subscription"),
    reference: (s) => (s.client_reference_id = "mg_other"),
    attempt: (s) => (s.metadata.mg_key = "mgk_other"),
    biller: (s) => (s.metadata.mg_biller = "other"),
    currency: (s) => (s.currency = "eur"),
    amount: (s) => (s.amount_total = 5499),
    deadline: (s, q) => (s.expires_at = Math.floor(q.expiresAtMs / 1000) + 60),
    expired: (s) => (s.status = "expired"),
  };
  for (const [name, change] of Object.entries(cases)) {
    const { q, attempt, id } = await started("m-" + name);
    change(sessions.get(id)!.session, q);
    assert.deepEqual(await card.importSession(q, attempt.startKey, id), { ok: false, reason: "mismatch" }, name);
  }
  const { q, attempt, id } = await started("m-account");
  sessions.set(id, { ...sessions.get(id)!, account: "acct_other" });
  assert.deepEqual(await card.importSession(q, attempt.startKey, id), { ok: false, reason: "mismatch" });
  assert.deepEqual(await card.importSession(q, attempt.startKey, "not-a-session"), { ok: false, reason: "mismatch" });
});

test("capture, refunds, disputes, wallets and card fallback", async (t) => {
  const { card, svc, started, sessions, set } = await setup(t, { wallets: ["apple_pay"] });
  const check = async (key: string, change: (s: StripeSession) => void) => {
    const { q, attempt, id } = await started(key);
    await card.importSession(q, attempt.startKey, id);
    sessions.set(id, { account: ACCOUNT, session: paidSession(q, attempt.startKey, id) });
    set(id, change);
    // A return can only settle; reconciliation gives the closing outcome.
    const returned = (await svc.verify(attempt.id, id)).state;
    if (returned !== "pending") return { state: returned, q, attempt, id };
    return { state: (await svc.reconcile(attempt.id)).state, q, attempt, id };
  };
  const charge = (s: StripeSession) => s.payment_intent!.latest_charge!;
  assert.equal((await check("uncaptured", (s) => (charge(s).captured = false))).state, "pending");
  assert.equal((await check("partial", (s) => (charge(s).amount_captured = 5000))).state, "pending");
  assert.equal((await check("refunded", (s) => (charge(s).refunded = true))).state, "rejected");
  assert.equal(
    (await check("partial_refund", (s) => {
      charge(s).refunded = false;
      charge(s).amount_refunded = 1;
    })).state,
    "rejected",
  );
  assert.equal((await check("disputed", (s) => (charge(s).disputed = true))).state, "rejected");
  assert.equal((await check("livecharge", (s) => (charge(s).livemode = true))).state, "pending");
  assert.equal(
    (await check("applepay", (s) => (charge(s).payment_method_details = { type: "card", card: { wallet: { type: "apple_pay" } } }))).state,
    "settled",
  );
  assert.equal(
    (await check("googlepay", (s) => (charge(s).payment_method_details = { type: "card", card: { wallet: { type: "google_pay" } } }))).state,
    "rejected",
  );
  assert.equal(
    (await check("bank", (s) => (charge(s).payment_method_details = { type: "us_bank_account" }))).state,
    "rejected",
  );
  // Card fallback: a declined card leaves the session open; a second card pays.
  const fb = await check("fallback", (s) => {
    s.status = "open";
    s.payment_status = "unpaid";
    s.payment_intent!.status = "requires_payment_method";
    Object.assign(charge(s), { paid: false, captured: false, status: "failed", amount_captured: 0 });
  });
  assert.equal(fb.state, "pending");
  sessions.set(fb.id, { account: ACCOUNT, session: paidSession(fb.q, fb.attempt.startKey, fb.id) });
  assert.equal((await svc.verify(fb.attempt.id, fb.id)).state, "settled");
  // Declined and abandoned: the session expires and the attempt is declined.
  const gone = await check("expired", (s) => {
    s.status = "expired";
    s.payment_status = "unpaid";
    s.payment_intent = null;
  });
  assert.equal(gone.state, "declined");
});

test("an earlier attempt's closed session never closes its replacement", async (t) => {
  const { card, svc, quote, sessions } = await setup(t);
  const q = await quote();
  const first = (await svc.begin(q.quoteId, "card", "replay-a")).attempt;
  await svc.initiate(first.id);
  const old = "cs_test_replayA" + q.quoteId.replace(/[^A-Za-z0-9]/g, "");
  sessions.set(old, { account: ACCOUNT, session: openSession(q, first.startKey, old) });
  assert.deepEqual(await card.importSession(q, first.startKey, old), { ok: true, resumed: false });
  // The first session is refunded, then expires: the first attempt closes.
  sessions.set(old, { account: ACCOUNT, session: paidSession(q, first.startKey, old) });
  sessions.get(old)!.session.payment_intent!.latest_charge!.refunded = true;
  assert.equal((await svc.verify(first.id, old)).state, "pending");
  assert.equal((await svc.reconcile(first.id)).state, "rejected");
  const second = (await svc.begin(q.quoteId, "card", "replay-b")).attempt;
  await svc.initiate(second.id);
  const fresh = "cs_test_replayB" + q.quoteId.replace(/[^A-Za-z0-9]/g, "");
  sessions.set(fresh, { account: ACCOUNT, session: openSession(q, second.startKey, fresh) });
  assert.deepEqual(await card.importSession(q, second.startKey, fresh), { ok: true, resumed: false });
  // Replaying the first, refunded or expired, session leaves the second open.
  assert.equal((await svc.verify(second.id, old)).state, "pending");
  Object.assign(sessions.get(old)!.session, { status: "expired", payment_status: "unpaid", payment_intent: null });
  assert.equal((await svc.verify(second.id, old)).state, "pending");
  assert.equal((await svc.attempt(second.id))!.state, "pending");
  // Its own session still pays.
  sessions.set(fresh, { account: ACCOUNT, session: paidSession(q, second.startKey, fresh) });
  assert.equal((await svc.verify(second.id, fresh)).state, "settled");
});

test("D1 timing: a 30-minute hold cannot start, 35 can, a resume always can", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const { card, svc, started, sessions } = await setup(t);
  const short = await started("short", 30);
  const r = await card.importSession(short.q, short.attempt.startKey, short.id);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.reason === "insufficient_time" && r.minimumMs === 31 * 60000 && r.remainingMs < r.minimumMs);
  // With no session and no time for one, reconciliation declines.
  assert.equal((await svc.reconcile(short.attempt.id)).state, "declined");
  // Already paid before the import: accepted whatever the time, then settles.
  const late = await started("late", 30);
  sessions.set(late.id, { account: ACCOUNT, session: paidSession(late.q, late.attempt.startKey, late.id) });
  assert.deepEqual(await card.importSession(late.q, late.attempt.startKey, late.id), { ok: true, resumed: false });
  assert.equal((await svc.verify(late.attempt.id, late.id)).state, "settled");
  const ok = await started("ok", 35);
  assert.equal((await svc.reconcile(ok.attempt.id)).state, "pending");
  assert.deepEqual(await card.importSession(ok.q, ok.attempt.startKey, ok.id), { ok: true, resumed: false });
  skew = 10 * 60000;
  assert.deepEqual(await card.importSession(ok.q, ok.attempt.startKey, ok.id), { ok: true, resumed: true });
});

test("a partial refund is never settled, on return or reconciliation, even before a receipt", async (t) => {
  const { card, svc, started, sessions, set } = await setup(t);
  const { q, attempt, id } = await started("partial-before-receipt");
  assert.deepEqual(await card.importSession(q, attempt.startKey, id), { ok: true, resumed: false });
  sessions.set(id, { account: ACCOUNT, session: paidSession(q, attempt.startKey, id) });
  // Stripe still reports refunded false; some of the captured amount came back
  // before we recorded a receipt.
  set(id, (s) => {
    const ch = s.payment_intent!.latest_charge!;
    ch.refunded = false;
    ch.amount_refunded = 1;
  });
  const returned = await svc.verify(attempt.id, id);
  assert.equal(returned.state, "pending");
  assert.equal(returned.receipt, null);
  assert.equal(await svc.receipt(q.quoteId), null);
  assert.equal((await svc.reconcile(attempt.id)).state, "rejected");
  assert.equal(await svc.receipt(q.quoteId), null);
});

test("manual capture never settles and never closes while payable; automatic and automatic_async settle", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const { card, svc, started, sessions, set } = await setup(t);
  const check = async (key: string, change: (s: StripeSession) => void) => {
    const { q, attempt, id } = await started(key);
    await card.importSession(q, attempt.startKey, id);
    sessions.set(id, { account: ACCOUNT, session: paidSession(q, attempt.startKey, id) });
    set(id, change);
    const returned = (await svc.verify(attempt.id, id)).state;
    if (returned !== "pending") return { state: returned, q, attempt, id };
    return { state: (await svc.reconcile(attempt.id)).state, q, attempt, id };
  };
  assert.equal((await check("automatic", () => {})).state, "settled");
  assert.equal(
    (await check("automatic_async", (s) => (s.payment_intent!.capture_method = "automatic_async"))).state,
    "settled",
  );
  assert.equal(
    (await check("manual", (s) => (s.payment_intent!.capture_method = "manual"))).state,
    "pending",
  );
  assert.equal(
    (await check("deferred", (s) => (s.payment_intent!.capture_method = "deferred"))).state,
    "pending",
  );
  // Authorized but not yet captured: still capturable, so the attempt stays
  // open and no replacement collection can start on the quote.
  const held = await check("manual-held", (s) => {
    s.payment_intent!.capture_method = "manual";
    s.payment_intent!.status = "requires_capture";
    Object.assign(s.payment_intent!.latest_charge!, { captured: false, amount_captured: 0 });
  });
  assert.equal(held.state, "pending");
  assert.equal((await svc.attempt(held.attempt.id))!.state, "pending");
  await assert.rejects(svc.begin(held.q.quoteId, "card", "manual-held-2"), /unresolved/);
  // Expired with nothing captured: closed, never settled.
  const lapsed = await check("manual-lapsed", (s) => {
    s.payment_intent!.capture_method = "manual";
    s.status = "expired";
    s.payment_status = "unpaid";
    s.payment_intent!.status = "canceled";
    s.payment_intent!.amount_received = 0;
    Object.assign(s.payment_intent!.latest_charge!, { captured: false, amount_captured: 0 });
  });
  assert.equal(lapsed.state, "rejected");
  // Authorized inside the hold, captured after it: Charge.created is still
  // the authorization time, so this would look on-time without the guard.
  const late = await started("manual-late");
  await card.importSession(late.q, late.attempt.startKey, late.id);
  sessions.set(late.id, { account: ACCOUNT, session: paidSession(late.q, late.attempt.startKey, late.id) });
  set(late.id, (s) => {
    s.payment_intent!.capture_method = "manual";
    s.payment_intent!.latest_charge!.created = Math.floor(Date.now() / 1000) - 5;
  });
  skew = late.q.expiresAtMs - realNow.call(Date) + 1000;
  assert.equal((await svc.verify(late.attempt.id, late.id)).state, "pending");
  assert.equal(await svc.receipt(late.q.quoteId), null);
  // Captured: never settled, but held open for an operator, not closed.
  assert.equal((await svc.reconcile(late.attempt.id)).state, "pending");
  assert.equal(await svc.receipt(late.q.quoteId), null);
  await assert.rejects(svc.begin(late.q.quoteId, "card", "manual-late-2"), /unresolved/);
});

test("a live manual-capture session stays pending and blocks a replacement", async (t) => {
  const { card, svc, started, sessions, set } = await setup(t);
  const hold = (
    s: StripeSession,
    status: string,
    sessionStatus: "open" | "complete",
  ) => {
    s.status = sessionStatus;
    s.payment_status = "unpaid";
    const prior = s.payment_intent;
    const ch = prior?.latest_charge;
    s.payment_intent = {
      id: prior?.id ?? "pi_" + s.id.slice(8),
      status,
      amount_received: 0,
      currency: "usd",
      capture_method: "manual",
      latest_charge:
        status === "requires_capture" && ch
          ? { ...ch, captured: false, amount_captured: 0, paid: true, status: "succeeded" }
          : null,
    };
  };
  for (const [key, status, sessionStatus] of [
    ["open", "requires_payment_method", "open"],
    ["hold", "requires_capture", "complete"],
    ["confirm", "requires_confirmation", "complete"],
    ["action", "requires_action", "complete"],
    ["processing", "processing", "complete"],
  ] as const) {
    const { q, attempt, id } = await started("manual-" + key);
    await card.importSession(q, attempt.startKey, id);
    if (sessionStatus === "complete")
      sessions.set(id, { account: ACCOUNT, session: paidSession(q, attempt.startKey, id) });
    set(id, (s) => hold(s, status, sessionStatus));
    assert.equal((await svc.verify(attempt.id, id)).state, "pending", status);
    assert.equal((await svc.reconcile(attempt.id)).state, "pending", status);
    assert.equal(await svc.receipt(q.quoteId), null, status);
    await assert.rejects(svc.begin(q.quoteId, "card", "replace-" + key), /unresolved/, status);
  }
  // Authorized, then the intent is canceled and the session expires: the
  // attempt closes so a replacement can start. A later capture never settles.
  const live = await started("manual-live");
  await card.importSession(live.q, live.attempt.startKey, live.id);
  sessions.set(live.id, { account: ACCOUNT, session: paidSession(live.q, live.attempt.startKey, live.id) });
  set(live.id, (s) => hold(s, "requires_capture", "complete"));
  assert.equal((await svc.reconcile(live.attempt.id)).state, "pending");
  await assert.rejects(svc.begin(live.q.quoteId, "card", "replace-live"), /unresolved/);
  set(live.id, (s) => {
    s.status = "expired";
    s.payment_status = "unpaid";
    s.payment_intent!.status = "canceled";
    s.payment_intent!.latest_charge = null;
  });
  assert.equal((await svc.reconcile(live.attempt.id)).state, "rejected");
  assert.equal(await svc.receipt(live.q.quoteId), null);
  const next = (await svc.begin(live.q.quoteId, "card", "after-cancel")).attempt;
  assert.equal(next.state, "started");
  const captured = await started("manual-captured-later");
  await card.importSession(captured.q, captured.attempt.startKey, captured.id);
  sessions.set(captured.id, {
    account: ACCOUNT,
    session: paidSession(captured.q, captured.attempt.startKey, captured.id),
  });
  set(captured.id, (s) => hold(s, "requires_capture", "complete"));
  assert.equal((await svc.reconcile(captured.attempt.id)).state, "pending");
  sessions.set(captured.id, {
    account: ACCOUNT,
    session: paidSession(captured.q, captured.attempt.startKey, captured.id),
  });
  set(captured.id, (s) => (s.payment_intent!.capture_method = "manual"));
  assert.equal((await svc.verify(captured.attempt.id, captured.id)).state, "pending");
  // The payer's money was captured: the attempt stays open for operator
  // review, so no replacement can charge them again.
  assert.equal((await svc.reconcile(captured.attempt.id)).state, "pending");
  assert.equal(await svc.receipt(captured.q.quoteId), null);
  await assert.rejects(svc.begin(captured.q.quoteId, "card", "after-capture"), /unresolved/);
});

test("one session serves one attempt, across a restarted worker", async (t) => {
  const { reader, started, dir } = await setup(t);
  const a = stripeAdapter({ account: ACCOUNT, reader, book: fileSessionBook(join(dir, "b")) });
  const b = stripeAdapter({ account: ACCOUNT, reader, book: fileSessionBook(join(dir, "b")) });
  const { q, attempt, id } = await started("restart");
  assert.deepEqual(await a.importSession(q, attempt.startKey, id), { ok: true, resumed: false });
  assert.deepEqual(await b.importSession(q, attempt.startKey, id), { ok: true, resumed: true });
  assert.deepEqual(await b.importSession(q, "mgk_another", id), { ok: false, reason: "mismatch" });
  assert.equal((await b.actions.verify!(q, id)).status, "pending");
});

test("the sandbox reader is read-only, test-keyed, pinned to the account and never redirected", async (t) => {
  assert.throws(() => stripeSandboxReader("sk_live_abc", ACCOUNT), /sandbox key/);
  assert.throws(() => stripeSandboxReader("sk_test_abc", "acct with space"));
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const reader = stripeSandboxReader("sk_test_abc", ACCOUNT, (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return Response.json({ id: "cs_test_1" });
  }) as typeof fetch);
  await reader.read("cs_test_1");
  await assert.rejects(reader.read("cs_live_1"));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.stripe.com/v1/checkout/sessions/cs_test_1?expand[]=payment_intent.latest_charge");
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[0].init.method, undefined);
  assert.equal(new Headers(seen[0].init.headers).get("Stripe-Account"), ACCOUNT);
  // An oversized or non-object response is refused before it is used.
  const big = stripeSandboxReader("sk_test_abc", ACCOUNT, (async () =>
    new Response(new ReadableStream({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(64 * 1024).fill(32));
        c.close();
      },
    }))) as typeof fetch);
  await assert.rejects(big.read("cs_test_1"), /too large/);
  const odd = stripeSandboxReader("sk_test_abc", ACCOUNT, (async () => Response.json([1])) as typeof fetch);
  await assert.rejects(odd.read("cs_test_1"), /not read/);
  const charge = {
    id: "ch_1",
    paid: true,
    captured: true,
    status: "succeeded",
    amount_captured: 5500,
    currency: "usd",
    refunded: false,
    amount_refunded: 0,
    disputed: false,
    created: 1,
    livemode: false,
  };
  const intent = {
    id: "pi_1",
    status: "succeeded",
    amount_received: 5500,
    currency: "usd",
    capture_method: "automatic",
    latest_charge: charge,
  };
  const body = { id: "cs_test_1", payment_intent: intent };
  const shaped = stripeSandboxReader("sk_test_abc", ACCOUNT, (async () => Response.json(body)) as typeof fetch);
  const got = await shaped.read("cs_test_1");
  assert.equal(got.session.payment_intent?.capture_method, "automatic");
  assert.equal(got.session.payment_intent?.latest_charge?.amount_refunded, 0);
  assert.equal(readStripeSession(body).payment_intent?.capture_method, "automatic");
  const partial = { ...body, payment_intent: { ...intent, latest_charge: { ...charge, amount_refunded: 1 } } };
  assert.equal(readStripeSession(partial).payment_intent?.latest_charge?.amount_refunded, 1);
  const manual = { ...body, payment_intent: { ...intent, capture_method: "manual" } };
  assert.equal(readStripeSession(manual).payment_intent?.capture_method, "manual");
  for (const [name, payload] of [
    ["no_amount_refunded", { ...body, payment_intent: { ...intent, latest_charge: { ...charge, amount_refunded: undefined } } }],
    ["negative_refund", { ...body, payment_intent: { ...intent, latest_charge: { ...charge, amount_refunded: -1 } } }],
    ["no_capture_method", { ...body, payment_intent: { ...intent, capture_method: undefined } }],
    ["capture_not_string", { ...body, payment_intent: { ...intent, capture_method: 1 } }],
  ] as const) {
    const bad = stripeSandboxReader("sk_test_abc", ACCOUNT, (async () => Response.json(payload)) as typeof fetch);
    await assert.rejects(bad.read("cs_test_1"), /not read/, name);
    assert.throws(() => readStripeSession(JSON.parse(JSON.stringify(payload))), /not read/, name);
  }
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => stripeSandboxReader("sk_test_abc", ACCOUNT), /production/);
    assert.throws(() => stripeAdapter({ account: ACCOUNT, reader }), /production/);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
  void t;
});

// PR #25 follow-up: a non-OK answer's body is cancelled, so the connection is
// released instead of left holding an unread error page.
test("the sandbox reader cancels the body of a non-OK response", async () => {
  for (const status of [401, 404, 500, 503]) {
    let cancelled = 0;
    const reader = stripeSandboxReader("sk_test_abc", ACCOUNT, (async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new TextEncoder().encode('{"error":{"message":"raw upstream text"}}'));
          },
          cancel() {
            cancelled++;
          },
        }, { highWaterMark: 0 }),
        { status },
      )) as typeof fetch);
    await assert.rejects(reader.read("cs_test_1"), /not read/);
    assert.equal(cancelled, 1, String(status));
  }
});
