import assert from "node:assert/strict";
import { test } from "node:test";
import { makeQuote, verifyPayment } from "../src/payment-adapter.js";
import type { Quote, PaymentAdapter, SettledPayment } from "../src/payment-adapter.js";

const api: Quote = {
  id: "quote-api", billerId: "api", payeeId: "api-payee", resourceId: "api-access",
  currency: "USD", amountMinor: 100, expiresAt: 2000, methods: ["mock", "stub"],
};
const parking: Quote = {
  ...api, id: "quote-parking", billerId: "parking", payeeId: "parking-payee",
  resourceId: "parking-space", amountMinor: 200,
};

const settle = (q: Quote, method: string): SettledPayment => ({
  status: "settled", transactionId: q.id, quoteId: q.id, billerId: q.billerId,
  payeeId: q.payeeId, resourceId: q.resourceId, method, currency: q.currency,
  amountMinor: q.amountMinor, settledAt: 1500,
});

test("quote is an immutable snapshot with an exact positive amount", () => {
  const methods = ["mock"];
  const q = makeQuote({ ...api, methods });
  methods.push("stub");
  assert.deepEqual(q.methods, ["mock"]);
  assert.ok(Object.isFrozen(q));
  assert.ok(Object.isFrozen(q.methods));
  for (const amountMinor of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => makeQuote({ ...api, amountMinor }), TypeError);
  }
  assert.throws(() => makeQuote({ ...api, methods: ["mock", "mock"] }), TypeError);
});

test("two billers and a second deterministic adapter use the same verification contract", async () => {
  const mock: PaymentAdapter = { verify: async () => settle(api, "mock") };
  const stub: PaymentAdapter = { verify: async () => settle(parking, "stub") };
  const adapters = new Map([["mock", mock], ["stub", stub]]);
  assert.equal((await verifyPayment(api, "mock", "test", adapters, 1750)).status, "settled");
  assert.equal((await verifyPayment(parking, "stub", "test", adapters, 1750)).status, "settled");
  assert.equal((await verifyPayment(parking, "mock", "test", adapters, 1750)).status, "rejected");
});

test("settlement must bind every expected field to the stored quote", async () => {
  const overrides: Array<Partial<SettledPayment>> = [
    { billerId: "wrong" }, { payeeId: "wrong" }, { resourceId: "wrong" },
    { amountMinor: 101 }, { currency: "EUR" }, { method: "stub" }, { settledAt: 2000 },
  ];
  for (const fields of overrides) {
    const adapters = new Map([["mock", { verify: async () => ({ ...settle(api, "mock"), ...fields }) }]]);
    assert.equal((await verifyPayment(api, "mock", "test", adapters, 2250)).status, "rejected");
  }
});

test("disabled methods and missing proofs cannot verify; pending expiry permits timely reconciliation", async () => {
  const pending: PaymentAdapter = { verify: async () => ({ status: "pending" }) };
  const paid: PaymentAdapter = { verify: async () => settle(api, "mock") };
  assert.deepEqual(await verifyPayment(api, "unlisted", "test", new Map(), 1750),
    { status: "rejected", reason: "method_not_offered" });
  assert.deepEqual(await verifyPayment(api, "mock", "test", new Map(), 1750),
    { status: "rejected", reason: "method_disabled" });
  assert.equal((await verifyPayment(api, "mock", "", new Map([["mock", paid]]), 1750)).status, "rejected");
  assert.equal((await verifyPayment(api, "mock", "test", new Map([["mock", pending]]), 1750)).status, "pending");
  assert.deepEqual(await verifyPayment(api, "mock", "test", new Map([["mock", pending]]), 2250),
    { status: "rejected", reason: "quote_expired" });
  assert.equal((await verifyPayment(api, "mock", "test", new Map([["mock", paid]]), 2250)).status, "settled");
});
