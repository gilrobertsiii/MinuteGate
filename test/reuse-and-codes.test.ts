// MG-27 item 1 and S-MG-8: a failed check offers the same reference again while
// it is usable, and a client cannot tell a missing order from someone else's.
// Mock mode only: stand-in PayPal clients, loopback HTTP only.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MinuteGate, createGateServer, type GateOptions } from "../src/server.js";
import { PayPalError, type Order, type PayPalSandboxClient } from "../src/paypal.js";
import { formatProof, PROOF_HEADER, type PaymentRequired } from "../src/protocol.js";

type Answer = (id: string) => Promise<Order>;

function stubPayPal(answer: Answer): { paypal: PayPalSandboxClient; calls: () => number; set: (a: Answer) => void } {
  let n = 0;
  let current = answer;
  const paypal = {
    getOrder: (id: string) => {
      n++;
      return current(id);
    },
  } as unknown as PayPalSandboxClient;
  return { paypal, calls: () => n, set: (a) => (current = a) };
}

function order(id: string, reference: string | undefined, opts: { captured?: boolean; value?: string; units?: number } = {}): Order {
  const value = opts.value ?? "1.00";
  const unit = {
    custom_id: reference,
    amount: { currency_code: "USD", value },
    ...(opts.captured
      ? { payments: { captures: [{ id: `CAP-${id}`, status: "COMPLETED", amount: { currency_code: "USD", value } }] } }
      : {}),
  };
  return {
    id,
    status: opts.captured ? "COMPLETED" : "APPROVED",
    purchase_units: Array.from({ length: opts.units ?? 1 }, () => unit),
  } as Order;
}

const notFound: Answer = async () => {
  throw new PayPalError("not found", 404, null);
};
const outage: Answer = async () => {
  throw new PayPalError("down", 503, null);
};

function gateWith(paypal: PayPalSandboxClient, extra: Partial<GateOptions> = {}): MinuteGate {
  return new MinuteGate({ paypal, sweepIntervalMs: 1e12, clientFailureLimit: false, ...extra });
}

const terms = (b: PaymentRequired) => ({
  minutegate: b.minutegate,
  amount: b.amount,
  currency: b.currency,
  rate: b.rate,
  reference: b.reference,
  expiresAt: b.expiresAt,
  methods: b.methods,
  proofHeader: b.proofHeader,
  description: b.description,
});

// ---- reference reuse (MG-27 item 1) ----

test("an order-level failure offers the same reference with its original terms while it is usable", async () => {
  let clock = 10_000_000;
  const stub = stubPayPal(async (id) => order(id, ref));
  const gate = gateWith(stub.paypal, {
    now: () => clock,
    currency: "USD",
    rate: { unit: "minute", price: "0.50", quantity: 2 },
  });
  const first = gate.paymentRequired();
  const ref = first.reference;
  clock += 5_000; // terms are not re-dated

  const r = await gate.check(formatProof({ reference: ref, orderId: "ORD1" }));
  assert.deepEqual(r, { ok: false, code: "not_captured" });
  const again = gate.paymentRequiredFor(ref, "not_captured");
  assert.deepEqual(terms(again), terms(first));
  assert.equal(again.error, "not_captured");
  assert.equal(gate.stats().references, 1, "no new reference minted");

  // The payer captures and retries the same reference.
  stub.set(async (id) => order(id, ref, { captured: true }));
  assert.equal((await gate.check(formatProof({ reference: ref, orderId: "ORD1" }))).ok, true);
});

test("reusable codes repeat a usable reference; mismatches and reference-level codes never do", () => {
  const gate = gateWith(stubPayPal(notFound).paypal);
  const ref = gate.paymentRequired().reference;
  for (const code of ["order_not_found", "not_captured", "paypal_unavailable"] as const) {
    assert.equal(gate.paymentRequiredFor(ref, code).reference, ref, code);
  }
  assert.equal(gate.paymentRequiredFor(ref).reference, ref, "no code");
  // A corrected order needs a new create-order request id, so a mismatch mints.
  for (const code of ["amount_mismatch", "currency_mismatch", "malformed_proof", "unknown_reference", "reference_expired", "reference_used"] as const) {
    const body = gate.paymentRequiredFor(ref, code);
    assert.notEqual(body.reference, ref, code);
    assert.equal(body.error, code);
  }
  // paymentRequired() still always mints.
  assert.notEqual(gate.paymentRequired("not_captured").reference, ref);
});

test("paypal_unavailable keeps the reference usable and offered again, however often it happens", async () => {
  let ref = "";
  const stub = stubPayPal(outage);
  const gate = gateWith(stub.paypal);
  ref = gate.paymentRequired().reference;
  for (let i = 0; i < 6; i++) {
    const r = await gate.check(formatProof({ reference: ref, orderId: "ORD1" }));
    assert.deepEqual(r, { ok: false, code: "paypal_unavailable" });
    assert.equal(gate.paymentRequiredFor(ref, "paypal_unavailable").reference, ref);
  }
  stub.set(async (id) => order(id, ref, { captured: true }));
  assert.equal((await gate.check(formatProof({ reference: ref, orderId: "ORD1" }))).ok, true);
});

test("a new reference once the old one is exhausted, expired, used, unknown or the proof is malformed", async () => {
  let clock = 20_000_000;
  let ref = "";
  const stub = stubPayPal(async (id) => order(id, ref));
  const gate = gateWith(stub.paypal, { now: () => clock, ttlSeconds: 60 });

  // Exhausted: the third order check spends the default budget of 3.
  ref = gate.paymentRequired().reference;
  for (let i = 0; i < 2; i++) {
    await gate.check(formatProof({ reference: ref, orderId: `ORD${i}` }));
    assert.equal(gate.paymentRequiredFor(ref, "not_captured").reference, ref);
  }
  await gate.check(formatProof({ reference: ref, orderId: "ORD2" }));
  assert.notEqual(gate.paymentRequiredFor(ref, "not_captured").reference, ref);

  // Expired, including exactly at expiresAt (the client refuses it there too).
  ref = gate.paymentRequired().reference;
  clock += 60_000;
  assert.notEqual(gate.paymentRequiredFor(ref, "not_captured").reference, ref);
  clock += 1;
  assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: "ORD9" })), { ok: false, code: "reference_expired" });
  assert.notEqual(gate.paymentRequiredFor(ref, "reference_expired").reference, ref);

  // Used.
  ref = gate.paymentRequired().reference;
  stub.set(async (id) => order(id, ref, { captured: true }));
  assert.equal((await gate.check(formatProof({ reference: ref, orderId: "PAID" }))).ok, true);
  assert.notEqual(gate.paymentRequiredFor(ref, "order_not_found").reference, ref);

  // Unknown, and no reference at all (malformed proof).
  const unknown = gate.paymentRequiredFor("mg_notissuedbythisserver", "order_not_found");
  assert.notEqual(unknown.reference, "mg_notissuedbythisserver");
  assert.equal(unknown.error, "order_not_found");
  assert.match(gate.paymentRequiredFor(undefined, "malformed_proof").reference, /^mg_/);
});

test("a reference with another check in flight is not offered again", async () => {
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let ref = "";
  const gate = gateWith(
    stubPayPal(async (id) => {
      await hold;
      return order(id, ref);
    }).paypal,
  );
  ref = gate.paymentRequired().reference;
  const inFlight = gate.check(formatProof({ reference: ref, orderId: "ORD1" }));
  assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: "ORD1" })), { ok: false, code: "reference_used" });
  assert.notEqual(gate.paymentRequiredFor(ref, "not_captured").reference, ref);
  release();
  assert.deepEqual(await inFlight, { ok: false, code: "not_captured" });
  assert.equal(gate.paymentRequiredFor(ref, "not_captured").reference, ref);
});

// ---- HTTP ----

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/resource`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function get(url: string, proof?: string): Promise<{ status: number; body: PaymentRequired }> {
  const res = await fetch(url, proof === undefined ? {} : { headers: { [PROOF_HEADER]: proof } });
  return { status: res.status, body: (await res.json()) as PaymentRequired };
}

test("HTTP: the 402 after a failed check repeats a usable reference and mints otherwise", async () => {
  let ref = "";
  const stub = stubPayPal(async (id) => order(id, ref));
  const gate = gateWith(stub.paypal);
  const server = createGateServer(gate);
  const url = await listen(server);
  try {
    const first = await get(url);
    ref = first.body.reference;

    for (let i = 0; i < 2; i++) {
      const r = await get(url, formatProof({ reference: ref, orderId: "ORD1" }));
      assert.equal(r.status, 402);
      assert.equal(r.body.error, "not_captured");
      assert.deepEqual(terms(r.body), terms(first.body));
    }
    // The third check spends the budget: a new reference.
    const third = await get(url, formatProof({ reference: ref, orderId: "ORD1" }));
    assert.equal(third.body.error, "not_captured");
    assert.notEqual(third.body.reference, ref);

    const used = await get(url, formatProof({ reference: ref, orderId: "ORD1" }));
    assert.equal(used.body.error, "reference_used");
    assert.notEqual(used.body.reference, ref);

    const malformed = await get(url, "garbage");
    assert.equal(malformed.body.error, "malformed_proof");
    assert.match(malformed.body.reference, /^mg_/);

    const unknown = await get(url, formatProof({ reference: "mg_notissuedbythisserver", orderId: "ORD1" }));
    assert.equal(unknown.body.error, "unknown_reference");
    assert.notEqual(unknown.body.reference, "mg_notissuedbythisserver");

    // Pay against a reference that was offered again.
    ref = (await get(url)).body.reference;
    const retry = await get(url, formatProof({ reference: ref, orderId: "ORD2" }));
    assert.equal(retry.body.reference, ref);
    stub.set(async (id) => order(id, ref, { captured: true }));
    const paid = await fetch(url, { headers: { [PROOF_HEADER]: formatProof({ reference: retry.body.reference, orderId: "ORD2" }) } });
    assert.equal(paid.status, 200);
    await paid.json();
  } finally {
    await close(server);
  }
});

// ---- one code for missing and mismatched orders (S-MG-8) ----

test("a missing order and orders that exist but cannot unlock this reference all get order_not_found", async () => {
  let owner = "";
  const answers: Record<string, Answer> = {
    MISSING: notFound,
    BADREQ: async () => {
      throw new PayPalError("bad request", 400, null);
    },
    OTHERREF: async (id) => order(id, owner, { captured: true }),
    NOREF: async (id) => order(id, undefined, { captured: true }),
    TWOUNITS: async (id) => order(id, probe, { captured: true, units: 2 }),
    USED: async (id) => order(id, owner, { captured: true }),
  };
  let probe = "";
  const gate = gateWith(stubPayPal(async (id) => answers[id](id)).paypal);

  // USED unlocked the owner's reference; OTHERREF is tagged with it too.
  owner = gate.paymentRequired().reference;
  assert.equal((await gate.check(formatProof({ reference: owner, orderId: "USED" }))).ok, true);

  const bodies: PaymentRequired[] = [];
  for (const id of Object.keys(answers)) {
    probe = gate.paymentRequired().reference;
    const r = await gate.check(formatProof({ reference: probe, orderId: id }));
    assert.deepEqual(r, { ok: false, code: "order_not_found" }, id);
    const body = gate.paymentRequiredFor(probe, "order_not_found");
    assert.equal(body.reference, probe, `${id}: reference offered again`);
    bodies.push(body);
  }
  assert.equal(new Set(bodies.map((b) => b.error)).size, 1);
});

test("repeat probes of a missing order and of someone else's order look the same: codes, budget and PayPal calls", async () => {
  let victim = "";
  const stub = stubPayPal(async (id) => (id === "GHOST" ? notFound(id) : order(id, victim, { captured: true })));
  const gate = gateWith(stub.paypal);
  victim = gate.paymentRequired().reference;

  const trace = async (orderId: string) => {
    const before = stub.calls();
    const ref = gate.paymentRequired().reference;
    const steps: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await gate.check(formatProof({ reference: ref, orderId }));
      const reused = gate.paymentRequiredFor(ref, r.ok ? undefined : r.code).reference === ref;
      steps.push(`${r.ok ? "ok" : r.code}/${reused ? "same" : "new"}`);
    }
    // A second probing reference, after the first has cached the answer.
    const ref2 = gate.paymentRequired().reference;
    const r2 = await gate.check(formatProof({ reference: ref2, orderId }));
    steps.push(r2.ok ? "ok" : r2.code);
    return { steps, calls: stub.calls() - before };
  };

  const missing = await trace("GHOST");
  const existing = await trace("VICTIMORDER");
  assert.deepEqual(existing, missing);
  assert.deepEqual(missing.steps, [
    "order_not_found/same",
    "order_not_found/same",
    "order_not_found/new",
    "reference_used/new",
    "reference_used/new",
    "order_not_found",
  ]);
  assert.equal(missing.calls, 1, "one PayPal lookup, then the cached answer");
});

test("a third party's probe does not block the order's owner, even while it is cached", async () => {
  let owner = "";
  const stub = stubPayPal(async (id) => order(id, owner, { captured: true }));
  const gate = gateWith(stub.paypal);
  owner = gate.paymentRequired().reference;
  const attacker = gate.paymentRequired().reference;

  assert.deepEqual(await gate.check(formatProof({ reference: attacker, orderId: "OWNED" })), { ok: false, code: "order_not_found" });
  assert.equal(gate.stats().notFoundOrders, 1);
  assert.equal(stub.calls(), 1);

  // The owner's proof bypasses the cache entry and unlocks.
  assert.equal((await gate.check(formatProof({ reference: owner, orderId: "OWNED" }))).ok, true);
  assert.equal(stub.calls(), 2);

  // Afterwards the order cannot unlock anything else.
  const later = gate.paymentRequired().reference;
  assert.deepEqual(await gate.check(formatProof({ reference: later, orderId: "OWNED" })), { ok: false, code: "order_not_found" });
});

test("the owner's own uncaptured or wrong-amount order is not cached, so it can be fixed and retried", async () => {
  let ref = "";
  const stub = stubPayPal(async (id) => order(id, ref));
  const gate = gateWith(stub.paypal);
  ref = gate.paymentRequired().reference;
  assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: "MINE" })), { ok: false, code: "not_captured" });
  stub.set(async (id) => order(id, ref, { captured: true, value: "0.01" }));
  assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: "MINE" })), { ok: false, code: "amount_mismatch" });
  assert.equal(gate.stats().notFoundOrders, 0);
  stub.set(async (id) => order(id, ref, { captured: true }));
  assert.equal((await gate.check(formatProof({ reference: ref, orderId: "MINE" }))).ok, true);
  assert.equal(stub.calls(), 3);
});
