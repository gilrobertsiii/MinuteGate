// MG-27 / MG-29 (S-MG-3, S-MG-9): bounded PayPal lookups, not-found cache,
// per-client failure limit, eviction preference, production base URL check and
// the minutegate/testing subpath. Mock mode only: no credentials, loopback only.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MinuteGate, createGateServer, clientKey, type GateOptions } from "../src/server.js";
import { PayPalError, PayPalSandboxClient, PAYPAL_SANDBOX_BASE, type Order } from "../src/paypal.js";
import { formatProof, PROOF_HEADER } from "../src/protocol.js";
import { syntheticMockPayments } from "../src/sandbox-gate.js";
import { makeQuote } from "../src/payment-adapter.js";
import { startMockPayPal } from "../src/mock-paypal.js";

/** Stand-in PayPal client: counts lookups and answers with `answer`. */
function stubPayPal(answer: (id: string) => Promise<Order>): { paypal: PayPalSandboxClient; calls: () => number } {
  let n = 0;
  const paypal = {
    getOrder: (id: string) => {
      n++;
      return answer(id);
    },
  } as unknown as PayPalSandboxClient;
  return { paypal, calls: () => n };
}

/** An order tagged with `reference` that the buyer approved but nobody captured. */
function uncaptured(id: string, reference: string): Order {
  return { id, status: "APPROVED", purchase_units: [{ custom_id: reference, amount: { currency_code: "USD", value: "1.00" } }] };
}

function captured(id: string, reference: string): Order {
  return {
    id,
    status: "COMPLETED",
    purchase_units: [
      {
        custom_id: reference,
        amount: { currency_code: "USD", value: "1.00" },
        payments: { captures: [{ id: `CAP-${id}`, status: "COMPLETED", amount: { currency_code: "USD", value: "1.00" } }] },
      },
    ],
  };
}

const notFound = async (): Promise<Order> => {
  throw new PayPalError("not found", 404, null);
};

function gateWith(paypal: PayPalSandboxClient, extra: Partial<GateOptions> = {}): MinuteGate {
  return new MinuteGate({ paypal, sweepIntervalMs: 1e12, ...extra });
}

// ---- per-reference lookup cap ----

test("a reference gets at most maxLookupsPerReference PayPal lookups (default 3)", async () => {
  const stub = stubPayPal(async (id) => uncaptured(id, ref));
  const gate = gateWith(stub.paypal);
  const ref = gate.paymentRequired().reference;
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: `ORD${i}` })), { ok: false, code: "not_captured" });
  }
  for (let i = 3; i < 10; i++) {
    assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: `ORD${i}` })), { ok: false, code: "reference_used" });
  }
  assert.equal(stub.calls(), 3);

  // Other references are unaffected.
  const other = gate.paymentRequired().reference;
  assert.equal((await gate.check(formatProof({ reference: other, orderId: "ORDX" }))).ok, false);
  assert.equal(stub.calls(), 4);
});

test("maxLookupsPerReference is configurable, and a payer inside the cap still unlocks", async () => {
  let ref = "";
  let capturedYet = false;
  const stub = stubPayPal(async (id) => (capturedYet ? captured(id, ref) : uncaptured(id, ref)));
  const gate = gateWith(stub.paypal, { maxLookupsPerReference: 2 });
  ref = gate.paymentRequired().reference;
  assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: "ORD1" })), { ok: false, code: "not_captured" });
  capturedYet = true;
  assert.equal((await gate.check(formatProof({ reference: ref, orderId: "ORD1" }))).ok, true);

  ref = gate.paymentRequired().reference;
  const ref2 = ref;
  capturedYet = false;
  assert.deepEqual(await gate.check(formatProof({ reference: ref2, orderId: "ORD2" })), { ok: false, code: "not_captured" });
  assert.deepEqual(await gate.check(formatProof({ reference: ref2, orderId: "ORD2" })), { ok: false, code: "not_captured" });
  capturedYet = true;
  assert.deepEqual(await gate.check(formatProof({ reference: ref2, orderId: "ORD2" })), { ok: false, code: "reference_used" });
  assert.equal(stub.calls(), 4);
});

test("lookups that end in paypal_unavailable do not use up the reference", async () => {
  let ref = "";
  let outage = 5;
  const stub = stubPayPal(async (id) => {
    if (outage-- > 0) throw new PayPalError("down", 503, null);
    return captured(id, ref);
  });
  const gate = gateWith(stub.paypal);
  ref = gate.paymentRequired().reference;
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await gate.check(formatProof({ reference: ref, orderId: "ORD1" })), { ok: false, code: "paypal_unavailable" });
  }
  assert.equal((await gate.check(formatProof({ reference: ref, orderId: "ORD1" }))).ok, true);
});

// ---- not-found cache ----

test("an order id PayPal reported as not found is refused without a new lookup until the TTL passes", async () => {
  let clock = 1_000_000;
  const stub = stubPayPal(notFound);
  const gate = gateWith(stub.paypal, { now: () => clock, notFoundTtlSeconds: 30, maxLookupsPerReference: 10 });
  const a = gate.paymentRequired().reference;
  assert.deepEqual(await gate.check(formatProof({ reference: a, orderId: "GHOST" })), { ok: false, code: "order_not_found" });
  assert.equal(stub.calls(), 1);
  assert.equal(gate.stats().notFoundOrders, 1);

  // Same id, other references: no PayPal call. Each cached answer still counts
  // as an order check for its reference (see the S-MG-8 tests).
  for (let i = 0; i < 5; i++) {
    const r = gate.paymentRequired().reference;
    assert.deepEqual(await gate.check(formatProof({ reference: r, orderId: "GHOST" })), { ok: false, code: "order_not_found" });
  }
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await gate.check(formatProof({ reference: a, orderId: "GHOST" })), { ok: false, code: "order_not_found" });
  }
  assert.equal(stub.calls(), 1);

  // After the TTL the id is looked up again.
  clock += 30_001;
  assert.deepEqual(await gate.check(formatProof({ reference: a, orderId: "GHOST" })), { ok: false, code: "order_not_found" });
  assert.equal(stub.calls(), 2);

  // sweep() drops expired entries.
  clock += 30_001;
  gate.sweep();
  assert.equal(gate.stats().notFoundOrders, 0);
});

test("the not-found cache is bounded and can be disabled", async () => {
  const stub = stubPayPal(notFound);
  const gate = gateWith(stub.paypal, { maxNotFoundEntries: 3 });
  for (let i = 0; i < 20; i++) {
    await gate.check(formatProof({ reference: gate.paymentRequired().reference, orderId: `GHOST${i}` }));
  }
  assert.equal(gate.stats().notFoundOrders, 3);
  // The newest ids are the ones kept.
  await gate.check(formatProof({ reference: gate.paymentRequired().reference, orderId: "GHOST19" }));
  assert.equal(stub.calls(), 20);
  await gate.check(formatProof({ reference: gate.paymentRequired().reference, orderId: "GHOST0" }));
  assert.equal(stub.calls(), 21);

  const off = stubPayPal(notFound);
  const disabled = gateWith(off.paypal, { notFoundTtlSeconds: 0 });
  for (let i = 0; i < 3; i++) {
    await disabled.check(formatProof({ reference: disabled.paymentRequired().reference, orderId: "GHOST" }));
  }
  assert.equal(off.calls(), 3);
  assert.equal(disabled.stats().notFoundOrders, 0);
});

// ---- per-client failure limit ----

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/resource`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("a client over the failure limit gets 429 with Retry-After until its window ends", async () => {
  let clock = 2_000_000;
  const stub = stubPayPal(notFound);
  const gate = gateWith(stub.paypal, { now: () => clock, clientFailureLimit: { maxFailures: 3, windowSeconds: 60 } });
  const server = createGateServer(gate);
  const url = await listen(server);
  try {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(url, { headers: { [PROOF_HEADER]: "garbage" } });
      assert.equal(res.status, 402);
      assert.equal(((await res.json()) as { error: string }).error, "malformed_proof");
    }
    const blocked = await fetch(url, { headers: { [PROOF_HEADER]: "garbage" } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "60");
    assert.deepEqual(await blocked.json(), { error: "too_many_requests" });
    const refsBefore = gate.stats().references;

    // A request with no proof still gets a 402; the blocked proof minted no reference.
    const plain = await fetch(url);
    assert.equal(plain.status, 402);
    await plain.json();
    assert.equal(gate.stats().references, refsBefore + 1);

    clock += 30_000;
    const still = await fetch(url, { headers: { [PROOF_HEADER]: "garbage" } });
    assert.equal(still.status, 429);
    assert.equal(still.headers.get("retry-after"), "30");
    await still.json();

    clock += 30_000;
    const again = await fetch(url, { headers: { [PROOF_HEADER]: "garbage" } });
    assert.equal(again.status, 402);
    await again.json();
    assert.equal(stub.calls(), 0);
  } finally {
    await close(server);
  }
});

test("the failure limit can be disabled", async () => {
  // Each garbage proof needs a new reference, so the new-reference limit is off too.
  const gate = gateWith(stubPayPal(notFound).paypal, { clientFailureLimit: false, clientIssueLimit: false });
  const server = createGateServer(gate);
  const url = await listen(server);
  try {
    for (let i = 0; i < 100; i++) {
      const res = await fetch(url, { headers: { [PROOF_HEADER]: "garbage" } });
      assert.equal(res.status, 402);
      await res.json();
    }
    assert.equal(gate.stats().clients, 0);
  } finally {
    await close(server);
  }
});

test("X-Forwarded-For is ignored unless trustForwardedFor is set", async () => {
  const opts: Partial<GateOptions> = { clientFailureLimit: { maxFailures: 2 } };
  const spoof = (i: number) => ({ [PROOF_HEADER]: "garbage", "x-forwarded-for": `198.51.100.${i}` });

  const plainGate = gateWith(stubPayPal(notFound).paypal, opts);
  const plain = createGateServer(plainGate);
  const plainUrl = await listen(plain);
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await fetch(plainUrl, { headers: spoof(i) });
      statuses.push(res.status);
      await res.json();
    }
    // Every request is keyed on the socket address, so the third is refused.
    assert.deepEqual(statuses, [402, 402, 429, 429]);
  } finally {
    await close(plain);
  }

  const proxiedGate = gateWith(stubPayPal(notFound).paypal, opts);
  const proxied = createGateServer(proxiedGate, { trustForwardedFor: true });
  const proxiedUrl = await listen(proxied);
  try {
    for (let i = 0; i < 4; i++) {
      const res = await fetch(proxiedUrl, { headers: spoof(i) });
      assert.equal(res.status, 402);
      await res.json();
    }
    assert.equal(proxiedGate.stats().clients, 4);
  } finally {
    await close(proxied);
  }
});

test("clientKey uses the socket address, or the last X-Forwarded-For entry when trusted", () => {
  const req = {
    headers: { "x-forwarded-for": "203.0.113.9, 198.51.100.7" },
    socket: { remoteAddress: "10.0.0.2" },
  } as unknown as IncomingMessage;
  assert.equal(clientKey(req), "10.0.0.2");
  assert.equal(clientKey(req, { trustForwardedFor: true }), "198.51.100.7");
  const bare = { headers: {}, socket: { remoteAddress: "10.0.0.3" } } as unknown as IncomingMessage;
  assert.equal(clientKey(bare, { trustForwardedFor: true }), "10.0.0.3");
});

test("tracked clients are bounded, swept with their window, and outages are not counted", async () => {
  let clock = 3_000_000;
  let down = false;
  const stub = stubPayPal(async () => {
    if (down) throw new PayPalError("down", 503, null);
    throw new PayPalError("nf", 404, null);
  });
  const gate = gateWith(stub.paypal, {
    now: () => clock,
    clientFailureLimit: { maxFailures: 2, windowSeconds: 10, maxClients: 5 },
  });
  for (let i = 0; i < 50; i++) await gate.check("garbage", `client-${i}`);
  assert.equal(gate.stats().clients, 5);
  assert.equal(gate.clientRetryAfter("client-0"), 0, "the oldest windows were dropped");

  down = true;
  for (let i = 0; i < 5; i++) {
    const r = await gate.check(formatProof({ reference: gate.paymentRequired().reference, orderId: `O${i}` }), "payer");
    assert.deepEqual(r, { ok: false, code: "paypal_unavailable" });
  }
  assert.equal(gate.clientRetryAfter("payer"), 0);

  await gate.check("garbage", "payer");
  await gate.check("garbage", "payer");
  assert.equal(gate.clientRetryAfter("payer"), 10);

  clock += 10_000;
  gate.sweep();
  assert.equal(gate.stats().clients, 0);
  assert.equal(gate.clientRetryAfter("payer"), 0);
});

/**
 * PayPal stub whose lookups hang until `release()` answers each with a captured
 * order; `refs` maps each order id to the reference it should carry.
 */
function hangingPayPal(): {
  paypal: PayPalSandboxClient;
  calls: () => number;
  release: () => void;
  refs: Map<string, string>;
} {
  const waiting: Array<() => void> = [];
  const refs = new Map<string, string>();
  const stub = stubPayPal(
    (id) => new Promise<Order>((resolve) => waiting.push(() => resolve(captured(id, refs.get(id) ?? "")))),
  );
  return {
    paypal: stub.paypal,
    calls: stub.calls,
    release: () => {
      for (const answer of waiting.splice(0)) answer();
    },
    refs,
  };
}

test("in-flight checks count toward the client failure limit, so a burst cannot outrun it", async () => {
  const stub = hangingPayPal();
  const gate = gateWith(stub.paypal, { clientFailureLimit: { maxFailures: 3, windowSeconds: 60 } });

  // Eight overlapping proofs for distinct issued references from one client,
  // each gated the way createGateServer gates it: clientRetryAfter, then check.
  const started: Array<Promise<Awaited<ReturnType<MinuteGate["check"]>>>> = [];
  let refused = 0;
  for (let i = 0; i < 8; i++) {
    const reference = gate.paymentRequired().reference;
    stub.refs.set(`BURST-${i}`, reference);
    if (gate.clientRetryAfter("burst") > 0) {
      refused++;
      continue;
    }
    started.push(gate.check(formatProof({ reference, orderId: `BURST-${i}` }), "burst"));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 3);
  assert.equal(refused, 5);
  assert.equal(stub.calls(), 3, "at most maxFailures checks reach PayPal");
  assert.ok(gate.clientRetryAfter("burst") > 0, "the client is held while its checks are in flight");

  // They all succeed: the provisional counts are given back.
  stub.release();
  const results = await Promise.all(started);
  assert.ok(results.every((r) => r.ok));
  assert.equal(gate.clientRetryAfter("burst"), 0);
  assert.equal(gate.stats().clients, 0, "a window with only successes is not kept");
});

test("createGateServer answers 429 to a burst of overlapping proofs beyond the limit", async () => {
  const stub = hangingPayPal();
  const gate = gateWith(stub.paypal, { clientFailureLimit: { maxFailures: 3, windowSeconds: 60 } });
  const server = createGateServer(gate);
  const url = await listen(server);
  try {
    const requests = Array.from({ length: 6 }, (_, i) => {
      const reference = gate.paymentRequired().reference;
      stub.refs.set(`HTTP-${i}`, reference);
      return fetch(url, { headers: { [PROOF_HEADER]: formatProof({ reference, orderId: `HTTP-${i}` }) } });
    });
    // Wait until every request has been either refused or has reached PayPal.
    const statuses: number[] = [];
    const settled = requests.map((p) =>
      p.then(async (res) => {
        statuses.push(res.status);
        await res.json();
      }),
    );
    for (let i = 0; i < 200 && statuses.length + stub.calls() < 6; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(stub.calls(), 3);
    assert.deepEqual(statuses, [429, 429, 429]);
    assert.equal(gate.stats().clients, 1, "the client's window holds its in-flight checks");

    stub.release();
    await Promise.all(settled);
    assert.deepEqual(statuses.slice(3), [200, 200, 200]);
    assert.equal(gate.stats().clients, 0);
  } finally {
    await close(server);
  }
});

// ---- eviction preference ----

test("a checked reference survives saturation", async () => {
  let target = "";
  let capturedYet = false;
  const stub = stubPayPal(async (id) => (capturedYet ? captured(id, target) : uncaptured(id, target)));
  const gate = gateWith(stub.paypal, { maxReferences: 5 });
  target = gate.paymentRequired().reference;
  // The payer retried before capturing: the check started and failed.
  assert.deepEqual(await gate.check(formatProof({ reference: target, orderId: "PAYER" })), { ok: false, code: "not_captured" });

  // A flood of fresh 402s does not push the checked reference out.
  for (let i = 0; i < 4; i++) gate.paymentRequired();
  for (let i = 0; i < 100; i++) assert.throws(() => gate.paymentRequired(), /capacity/);
  assert.ok(gate.stats().references <= 5);
  capturedYet = true;
  assert.equal((await gate.check(formatProof({ reference: target, orderId: "PAYER" }))).ok, true);
});

test("the reference cap still holds when every reference has started a check", async () => {
  const stub = stubPayPal(async (id) => uncaptured(id, "mg_somethingelse"));
  const gate = gateWith(stub.paypal, { maxReferences: 5 });
  for (let i = 0; i < 5; i++) {
    const ref = gate.paymentRequired().reference;
    await gate.check(formatProof({ reference: ref, orderId: `O${i}` }));
  }
  assert.throws(() => gate.paymentRequired(), /capacity/);
  assert.ok(gate.stats().references <= 5, `references=${gate.stats().references}`);
});

// ---- production base URL check ----

test("a plain-http PayPal base URL is refused when NODE_ENV=production", () => {
  const saved = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(
      () => new PayPalSandboxClient({ clientId: "x", clientSecret: "y", baseUrl: "http://127.0.0.1:9" }),
      /NODE_ENV=production/,
    );
    assert.throws(
      () => new PayPalSandboxClient({ clientId: "x", clientSecret: "y", baseUrl: "http://localhost:9" }),
      /NODE_ENV=production/,
    );
    // The sandbox itself is still accepted in production.
    assert.equal(new PayPalSandboxClient({ clientId: "x", clientSecret: "y" }).baseUrl, PAYPAL_SANDBOX_BASE);

    for (const value of ["Production", " production ", "PRODUCTION"]) {
      process.env.NODE_ENV = value;
      assert.throws(
        () => new PayPalSandboxClient({ clientId: "x", clientSecret: "y", baseUrl: "http://127.0.0.1:9" }),
        /NODE_ENV=production/,
      );
    }

    for (const value of ["test", "development"]) {
      process.env.NODE_ENV = value;
      assert.equal(
        new PayPalSandboxClient({ clientId: "x", clientSecret: "y", baseUrl: "http://127.0.0.1:9" }).baseUrl,
        "http://127.0.0.1:9",
      );
    }
    delete process.env.NODE_ENV;
    assert.equal(
      new PayPalSandboxClient({ clientId: "x", clientSecret: "y", baseUrl: "http://localhost:9/" }).baseUrl,
      "http://localhost:9",
    );
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
});

test("startMockPayPal is refused when NODE_ENV names production, ignoring case and space", async () => {
  const saved = process.env.NODE_ENV;
  try {
    for (const value of ["Production", " production ", "PRODUCTION"]) {
      process.env.NODE_ENV = value;
      await assert.rejects(() => startMockPayPal(), /disabled in production/);
    }
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
});

// ---- minutegate/testing subpath ----

test("minutegate/testing resolves through package exports and isolates the mock from the main entry", async () => {
  // Variable specifiers so tsc does not try to resolve the package's own name.
  const testingSpecifier = "minutegate/testing";
  const mainSpecifier = "minutegate";
  const testing = (await import(testingSpecifier)) as typeof import("../src/testing.js");
  const main = (await import(mainSpecifier)) as typeof import("../src/index.js");
  assert.equal(typeof testing.startMockPayPal, "function");
  assert.deepEqual(testing.MOCK_CREDENTIALS, { clientId: "mock-client-id", clientSecret: "mock-client-secret" });
  assert.equal("startMockPayPal" in main, false);
  assert.equal("MOCK_CREDENTIALS" in main, false);
  assert.equal(typeof main.MinuteGate, "function");

  const mock = await testing.startMockPayPal();
  try {
    const paypal = new PayPalSandboxClient({ ...mock.credentials, baseUrl: mock.baseUrl });
    const order = await paypal.createOrder({ amount: "1.00", currency: "USD", reference: "mg_testingsubpath" });
    assert.equal(order.status, "CREATED");
  } finally {
    await mock.close();
  }
});

// ---- synthetic mock payments ----

test("syntheticMockPayments keeps at most maxTransactions settled payments", async () => {
  const payments = syntheticMockPayments({ maxTransactions: 2 });
  const quote = (n: number) =>
    makeQuote({
      id: `mg_00000000-0000-4000-8000-00000000000${n}`,
      billerId: "sample-api",
      payeeId: "sample-api-payee",
      resourceId: "api-access",
      amountMinor: 125,
      currency: "USD",
      expiresAt: Date.now() + 900_000,
      methods: ["mock"],
    });
  const quotes = [quote(1), quote(2), quote(3)];
  const ids = quotes.map((q) => payments.settle(q));
  assert.equal(payments.size(), 2);
  const adapter = payments.adapters.get("mock")!;
  assert.deepEqual(await adapter.verify(quotes[0], ids[0]), { status: "pending" });
  assert.equal((await adapter.verify(quotes[2], ids[2])).status, "settled");
});
