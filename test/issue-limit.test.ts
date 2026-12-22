// Per-client limit on new references: one client cannot fill maxReferences and
// lock every new payer out. Mock mode only: stand-in PayPal, loopback HTTP only.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MinuteGate, ClientIssueLimitError, ReferenceCapacityError, createGateServer, type GateOptions } from "../src/server.js";
import { PayPalError, type PayPalSandboxClient } from "../src/paypal.js";
import { formatProof, PROOF_HEADER, type PaymentRequired } from "../src/protocol.js";

const notFound = {
  getOrder: async () => {
    throw new PayPalError("not found", 404, "");
  },
} as unknown as PayPalSandboxClient;

function gate(opts: Partial<GateOptions> = {}): MinuteGate {
  return new MinuteGate({ paypal: notFound, ...opts });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/resource`;
}

test("a client gets maxReferences new references per window, then ClientIssueLimitError", () => {
  let clock = 1_000_000;
  const g = gate({ now: () => clock, clientIssueLimit: { maxReferences: 3, windowSeconds: 60 } });
  for (let i = 0; i < 3; i++) g.paymentRequired(undefined, "a");
  assert.throws(
    () => g.paymentRequired(undefined, "a"),
    (e: unknown) => e instanceof ClientIssueLimitError && e.retryAfter === 60,
  );
  assert.equal(g.stats().references, 3, "the refused call stored nothing");
  // Other clients and callers that pass no client are not affected.
  g.paymentRequired(undefined, "b");
  g.paymentRequired();
  // The window ends and the client can get references again.
  clock += 59_500;
  assert.throws(() => g.paymentRequired(undefined, "a"), (e: unknown) => e instanceof ClientIssueLimitError && e.retryAfter === 1);
  clock += 500;
  g.paymentRequired(undefined, "a");
});

test("repeating a usable reference after a failed check does not count; a new one does", () => {
  const g = gate({ clientIssueLimit: { maxReferences: 1 } });
  const ref = g.paymentRequired(undefined, "a").reference;
  for (let i = 0; i < 5; i++) assert.equal(g.paymentRequiredFor(ref, "not_captured", "a").reference, ref);
  assert.throws(() => g.paymentRequiredFor(ref, "reference_used", "a"), ClientIssueLimitError);
});

test("a full gate does not use up the client's references", () => {
  const g = gate({ maxReferences: 1, clientIssueLimit: { maxReferences: 2 } });
  g.paymentRequired();
  for (let i = 0; i < 5; i++) assert.throws(() => g.paymentRequired(undefined, "a"), ReferenceCapacityError);
  assert.equal(g.stats().issuingClients, 0);
});

test("sweep drops expired issuing-client windows from stats().issuingClients", () => {
  let clock = 1_000_000;
  const g = gate({
    now: () => clock,
    clientIssueLimit: { maxReferences: 1, windowSeconds: 60 },
    sweepIntervalMs: 1e12,
  });
  g.paymentRequired(undefined, "a");
  assert.equal(g.stats().issuingClients, 1);
  clock += 60_000;
  g.sweep();
  assert.equal(g.stats().issuingClients, 0);
});

test("clientIssueLimit: false turns the limit off", () => {
  const g = gate({ clientIssueLimit: false });
  for (let i = 0; i < 100; i++) g.paymentRequired(undefined, "a");
  assert.equal(g.stats().issuingClients, 0);
});

test("createGateServer answers 429 once a client has used up its new references, and others still get a 402", async (t) => {
  const g = gate({ maxReferences: 50, clientIssueLimit: { maxReferences: 5, windowSeconds: 60 } });
  const server = createGateServer(g, { trustForwardedFor: true });
  t.after(() => server.close());
  const url = await listen(server);

  const statuses: number[] = [];
  for (let i = 0; i < 100; i++) {
    const r = await fetch(url, { headers: { "x-forwarded-for": "198.51.100.7" } });
    statuses.push(r.status);
    if (r.status === 429) assert.ok(Number(r.headers.get("retry-after")) >= 1);
    await r.arrayBuffer();
  }
  assert.equal(statuses.filter((s) => s === 402).length, 5);
  assert.equal(statuses.filter((s) => s === 429).length, 95);
  assert.equal(g.stats().references, 5, "one client cannot fill the gate");

  // A different client still gets a reference and its terms.
  const other = await fetch(url, { headers: { "x-forwarded-for": "203.0.113.9" } });
  assert.equal(other.status, 402);
  assert.match(((await other.json()) as PaymentRequired).reference, /^mg_/);
});

test("over the limit, a failed proof that needs a new reference gets 429, and one that repeats its reference still gets 402", async (t) => {
  const g = gate({ clientIssueLimit: { maxReferences: 1 } });
  const server = createGateServer(g);
  t.after(() => server.close());
  const url = await listen(server);

  const first = (await (await fetch(url)).json()) as PaymentRequired;
  // order_not_found repeats the same, still-usable reference: no new one needed.
  const again = await fetch(url, { headers: { [PROOF_HEADER]: formatProof({ reference: first.reference, orderId: "NOPE1" }) } });
  assert.equal(again.status, 402);
  assert.equal(((await again.json()) as PaymentRequired).reference, first.reference);
  // A proof for an unknown reference needs a new one, and this client has none left.
  const unknown = await fetch(url, { headers: { [PROOF_HEADER]: formatProof({ reference: "mg_unknownreference1", orderId: "NOPE2" }) } });
  assert.equal(unknown.status, 429);
  assert.deepEqual(await unknown.json(), { error: "too_many_requests" });
});
