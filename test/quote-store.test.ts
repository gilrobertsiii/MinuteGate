import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Quote, SettledPayment } from "../src/payment-adapter.js";
import { QuoteStore } from "../src/quote-store.js";

const quote: Quote = {
  id: "quote-parking", billerId: "parking", payeeId: "parking-payee", resourceId: "space",
  currency: "USD", amountMinor: 100, expiresAt: 2000, methods: ["mock"],
};

const settle = (q: Quote): SettledPayment => ({
  status: "settled", transactionId: "test-payment", quoteId: q.id, billerId: q.billerId,
  payeeId: q.payeeId, resourceId: q.resourceId, method: "mock", currency: q.currency,
  amountMinor: q.amountMinor, settledAt: 1500,
});

test("separate store handles and a restart see the same entitlement", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mg-store-"));
  const path = join(dir, "quotes.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = new QuoteStore(path);
  const b = new QuoteStore(path);
  let receipt;
  let attempt;
  let checkoutStart;
  try {
    a.issue(quote);
    assert.deepEqual(b.get(quote.id), quote);
    checkoutStart = a.recordCheckoutStart(quote.id, quote.billerId, "mock", "idem-key-1");
    assert.deepEqual(b.getCheckoutStart(quote.id, quote.billerId, "mock"), checkoutStart);
    assert.deepEqual(b.recordCheckoutStart(quote.id, quote.billerId, "mock", "idem-key-1"), checkoutStart);
    assert.throws(() => b.recordCheckoutStart(quote.id, quote.billerId, "mock", "idem-key-2"), { code: "attempt_conflict" });
    attempt = a.recordAttempt(quote.id, "mock", "test-session", 1900);
    assert.deepEqual(b.recordAttempt(quote.id, "mock", "test-session", 1900), attempt);
    assert.throws(() => b.recordAttempt(quote.id, "mock", "second-session", 1900), { code: "attempt_conflict" });
    receipt = a.fulfill(settle(quote));
    assert.deepEqual(b.fulfill(settle(quote)), receipt);
  } finally {
    b.close();
    a.close();
  }
  const c = new QuoteStore(path);
  try {
    assert.deepEqual(c.lookupReceipt(quote.id), receipt);
    assert.deepEqual(c.getAttempt(quote.id, "mock"), attempt);
    assert.deepEqual(c.getCheckoutStart(quote.id, quote.billerId, "mock"), checkoutStart);
  } finally {
    c.close();
  }
});

test("settlement isolation and transaction uniqueness preserve a single entitlement", (t) => {
  const store = new QuoteStore(":memory:");
  t.after(() => store.close());
  const second = { ...quote, id: "quote-api", billerId: "api", payeeId: "api-payee", resourceId: "api" };
  store.issue(quote);
  store.issue(second);
  assert.throws(() => store.fulfill({ ...settle(quote), quoteId: second.id }), { code: "settlement_mismatch" });
  assert.equal(store.lookupReceipt(second.id), undefined);
  store.fulfill(settle(quote));
  assert.throws(() => store.fulfill(settle(second)), { code: "payment_already_used" });
  assert.throws(() => store.fulfill({ ...settle(quote), transactionId: "another-payment" }),
    { code: "quote_already_fulfilled" });
});

test("capacity rejects new quotes without dropping unresolved payments", (t) => {
  const store = new QuoteStore(":memory:", 1);
  t.after(() => store.close());
  store.issue(quote);
  assert.throws(() => store.issue(quote), { code: "duplicate_quote" });
  assert.throws(() => store.issue({ ...quote, id: "other-quote" }), { code: "capacity" });
  assert.deepEqual(store.get(quote.id), quote);
  assert.equal(store.fulfill(settle(quote)).quoteId, quote.id);
});
