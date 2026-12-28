import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { tenantKey, transactionScope } from "../src/sdk/store.js";
import { Registry, type Settlement } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import { openStates, readQuote, type Destination, type Quote } from "../src/sdk/core.js";
import { lightningAdapter } from "../src/sdk/lightning.js";
import {
  BASE_SEPOLIA,
  canonical,
  decodeHeader,
  encodeHeader,
  fileUsdcBook,
  memoryUsdcBook,
  usdcAdapter,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type UsdcOptions,
} from "../src/sdk/usdc.js";
import {
  RAW_PROVIDER_TEXT,
  simulatedBase,
  simulatedLightningNode,
} from "../src/testing.js";

// MG-46 (USDC on Base Sepolia via x402 v2) and MG-8 gate 8. No real network.
const SECRET = "test-only-usdc-binding-secret-01234567";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const HOST = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
const realNow = Date.now;
const usdcOffer: Destination = {
  method: "usdc",
  payeeRef: "host-7-base",
  network: "base-test",
  asset: "USDC",
  conversion: "usd-1-1",
};
const lnOffer: Destination = {
  method: "lightning",
  payeeRef: "host-7-ln",
  network: "regtest",
  asset: "BTC",
  conversion: "invoice-rate",
};
async function setup(
  t: import("node:test").TestContext,
  overrides: Partial<UsdcOptions> = {},
  destinations: Destination[] = [usdcOffer],
) {
  const dir = mkdtempSync(join(tmpdir(), "mg-usdc-"));
  const store = await sqliteStore(join(dir, "merchant.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const base = simulatedBase(USDC);
  const usdc = usdcAdapter({
    network: BASE_SEPOLIA,
    asset: USDC,
    secret: SECRET,
    payees: { "host-7-base": HOST },
    facilitator: base.facilitator,
    chain: base.chain,
    ...overrides,
  });
  const node = simulatedLightningNode();
  const ln = lightningAdapter({
    network: "regtest",
    secret: SECRET,
    payees: { "host-7-ln": { kind: "node" } },
    rate: async () => ({ source: "fixed-test-rate", centsPerBtc: 654321000, atMs: Date.now() }),
    node,
  });
  const svc = await merchantService(
    async () => ({
      billerId: "parking-test",
      environment: "demo",
      retryBase: "https://parking.example/checkouts/",
      destinations,
    }),
    store,
    new Registry([usdc, ln]),
    100,
    { providerTimeoutMs: 2000, reconcileBaseMs: 1, maxReconcileRetries: 3 },
  );
  let n = 0;
  const quote = () =>
    svc.issue(
      {
        resourceId: "checkout-" + ++n,
        currency: "USD",
        amountMinor: 5500,
        expiresAtMs: Date.now() + 30 * 60000,
      },
      "issue-" + n,
    );
  async function started(key: string) {
    const q = await quote();
    const { attempt } = await svc.begin(q.quoteId, "usdc", key);
    assert.equal((await svc.initiate(attempt.id)).state, "pending");
    const ch = (await usdc.challenge(attempt.startKey))!;
    return { q, attempt, ch };
  }
  return { usdc, ln, node, base, svc, quote, started, dir, store };
}
const leaks = (value: unknown) => JSON.stringify(value ?? null).includes("10.0.0.5");

test("x402 v2 fixtures round-trip and the challenge pins chain, asset, recipient, window and units", async (t) => {
  const fx = JSON.parse(readFileSync("contracts/x402-v2.json", "utf8"));
  for (const value of [fx.paymentRequired, fx.paymentSignature, fx.paymentResponse]) {
    const header = encodeHeader(value);
    assert.deepEqual(decodeHeader(header), value);
    assert.equal(encodeHeader(decodeHeader(header)), header);
  }
  const { usdc, base, started } = await setup(t);
  const { q, ch } = await started("k1");
  const body = decodeHeader(ch.header) as PaymentRequired;
  assert.deepEqual(body, ch.body);
  assert.deepEqual(Object.keys(body).sort(), Object.keys(fx.paymentRequired).sort());
  const req = body.accepts[0];
  assert.deepEqual(Object.keys(req).sort(), Object.keys(fx.paymentRequired.accepts[0]).sort());
  assert.equal(req.network, "eip155:84532");
  assert.equal(req.asset, USDC);
  assert.equal(req.payTo, HOST);
  assert.equal(req.amount, "55000000");
  assert.ok(req.maxTimeoutSeconds <= 300);
  assert.equal(body.resource.url, q.retryUrl);
  const proof = base.payer("fan").pay(ch.header);
  assert.ok(proof.length <= 8192);
  const paid = decodeHeader(proof) as PaymentPayload;
  assert.deepEqual(Object.keys(paid).sort(), Object.keys(fx.paymentSignature).sort());
  assert.equal(canonical(paid.accepted), canonical(req));
  const res = decodeHeader(usdc.paymentResponse("0x" + "a".repeat(64), base.payer("fan").address));
  assert.deepEqual(Object.keys(res as object).sort(), Object.keys(fx.paymentResponse).sort());
});

test("gate 8a: Base mainnet and any other chain are never configured or advertised", async (t) => {
  const base = simulatedBase(USDC);
  const opts = {
    asset: USDC,
    secret: SECRET,
    payees: { "host-7-base": HOST },
    facilitator: base.facilitator,
  };
  assert.throws(
    () => usdcAdapter({ ...opts, network: "eip155:8453", chain: simulatedBase(USDC, "eip155:8453").chain }),
    /Live USDC disabled/,
  );
  assert.throws(() => usdcAdapter({ ...opts, network: BASE_SEPOLIA, chain: simulatedBase(USDC, "eip155:1").chain }));
  assert.throws(() => usdcAdapter({ ...opts, network: BASE_SEPOLIA, chain: base.chain, secret: "short" }));
  assert.throws(() =>
    usdcAdapter({ ...opts, network: BASE_SEPOLIA, chain: base.chain, payees: { x: "host" } }),
  );
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => usdcAdapter({ ...opts, network: BASE_SEPOLIA, chain: base.chain }), /production/);
    assert.throws(() => simulatedBase(USDC), /production/);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
  // An offer naming Base mainnet makes no challenge.
  const { svc, usdc, quote } = await setup(t, {}, [{ ...usdcOffer, network: "base" }]);
  const q = await quote();
  const { attempt } = await svc.begin(q.quoteId, "usdc", "k1");
  assert.equal((await svc.initiate(attempt.id)).state, "rejected");
  assert.equal(await usdc.challenge(attempt.startKey), null);
});

test("settles once on chain; a replayed proof changes nothing", async (t) => {
  const { svc, base, started, usdc } = await setup(t);
  const { q, attempt, ch } = await started("k1");
  const proof = base.payer("fan").pay(ch.header);
  const first = await svc.verify(attempt.id, proof);
  // The settlement names its attempt, so it can never settle another (MG-43).
  const named = await usdc.actions.lookup!(q, attempt.startKey);
  assert.equal(named.status === "settled" && named.startKey, attempt.startKey);
  assert.equal(first.state, "settled");
  assert.equal(first.receipt!.transactionId, base.transfers()[0].transaction);
  const again = await svc.verify(attempt.id, proof);
  assert.deepEqual(again.receipt, first.receipt);
  assert.equal(base.facilitator.settles, 1);
  assert.equal(base.transfers().length, 1);
  assert.equal(await svc.compensation(q.quoteId), null);
});

test("x402 v2 proofs with the optional resource and extensions fields are accepted", async (t) => {
  // Vercel Agent Review on PR #23.
  const { svc, usdc, base, started } = await setup(t);
  const { q, attempt, ch } = await started("k-ext");
  const payer = base.payer("fan");
  const problem = async (proof: string) => {
    const r = await usdc.checkProof(q, proof);
    return r.ok ? "ok" : r.problem;
  };
  const extra = (x: PaymentPayload) =>
    Object.assign(x, {
      resource: { url: "https://parking.example/api/agent/v1/checkouts/checkout-001" },
      extensions: { note: {} },
    });
  assert.equal(await problem(payer.pay(ch.header, (x) => void Object.assign(x, { extensions: "x" }))), "format");
  assert.equal(await problem(payer.pay(ch.header, (x) => void Object.assign(x, { resource: [] }))), "format");
  assert.equal(await problem(payer.pay(ch.header, (x) => void Object.assign(x, { other: {} }))), "format");
  const proof = payer.pay(ch.header, (x) => void extra(x));
  assert.equal(await problem(proof), "ok");
  const out = await svc.verify(attempt.id, proof);
  assert.equal(out.state, "settled");
  assert.equal(base.transfers().length, 1);
});

test("the same signed payment sent twice at once is submitted once", async (t) => {
  const base = simulatedBase(USDC);
  // Both checks pass before either settles, so only the claim can stop a resubmit.
  let arrived = 0;
  let open!: () => void;
  const both = new Promise<void>((ok) => (open = ok));
  const facilitator = {
    async verify(p: PaymentPayload, r: PaymentRequirements) {
      const v = await base.facilitator.verify(p, r);
      if (++arrived === 2) open();
      await both;
      return v;
    },
    settle: (p: PaymentPayload, r: PaymentRequirements) => base.facilitator.settle(p, r),
  };
  const { svc, usdc, started } = await setup(t, { facilitator, chain: base.chain });
  const { q, attempt, ch } = await started("k1");
  const same = base.payer("fan").pay(ch.header);
  const [x, y] = await Promise.all([
    usdc.actions.verify!(q, same),
    usdc.actions.verify!(q, same),
  ]);
  assert.equal(base.facilitator.settles, 1);
  assert.equal(base.transfers().length, 1);
  assert.ok([x.status, y.status].includes("settled"));
  void svc;
  void attempt;
});

test("gate 8b: verification alone, a lying facilitator or a forged proof never make a receipt", async (t) => {
  const { svc, usdc, base, started } = await setup(t);
  for (const mode of ["reject", "lie"] as const) {
    base.facilitator.mode = mode;
    const { q, attempt, ch } = await started("k-" + mode);
    const out = await svc.verify(attempt.id, base.payer("fan").pay(ch.header));
    assert.notEqual(out.state, "settled", mode);
    assert.equal(await svc.receipt(q.quoteId), null, mode);
    assert.equal(base.transfers().length, 0, mode);
  }
  base.facilitator.mode = "ok";
  const { q, attempt, ch } = await started("k-forged");
  const p = decodeHeader(base.payer("fan").pay(ch.header)) as PaymentPayload;
  p.payload.signature = "0x" + "1".repeat(130);
  const settlesBefore = base.facilitator.settles;
  assert.equal((await svc.verify(attempt.id, encodeHeader(p))).state, "pending");
  assert.equal(base.facilitator.settles, settlesBefore);
  assert.equal(await svc.receipt(q.quoteId), null);
  const problem = async (proof: string, quote = q) => {
    const r = await usdc.checkProof(quote, proof);
    return r.ok ? "ok" : r.problem;
  };
  const payer = base.payer("fan");
  assert.equal(await problem(payer.pay(ch.header)), "ok");
  assert.equal(await problem("%%%"), "format");
  assert.equal(await problem(payer.pay(ch.header, (x) => (x.accepted.payTo = "0x" + "9".repeat(40)))), "requirements");
  assert.equal(await problem(payer.pay(ch.header, (x) => (x.accepted.network = "eip155:8453"))), "requirements");
  assert.equal(await problem(payer.pay(ch.header, (x) => (x.accepted.asset = "0x" + "8".repeat(40)))), "requirements");
  assert.equal(await problem(payer.pay(ch.header, (x) => (x.payload.authorization.to = "0x" + "9".repeat(40)))), "recipient");
  assert.equal(await problem(payer.pay(ch.header, (x) => (x.payload.authorization.value = "54999999"))), "amount");
  assert.equal(
    await problem(payer.pay(ch.header, (x) => (x.payload.authorization.validBefore = String(Math.floor(Date.now() / 1000) + 3600)))),
    "window",
  );
  assert.equal(
    await problem(payer.pay(ch.header, (x) => (x.accepted.extra.mg = x.accepted.extra.mg.slice(0, -2) + "AA"))),
    "binding",
  );
  // Another checkout's challenge does not pay this one.
  const other = await started("k-other");
  assert.equal(await problem(payer.pay(other.ch.header)), "binding");
  // The offer moved under the challenge: fails closed.
  const moved = readQuote({ ...q, offers: [{ ...q.offers[0], payeeRef: "host-8-base" }] });
  assert.equal(await problem(payer.pay(ch.header), moved), "requirements");
});

test("timeout after submission is recovered from the chain before any new attempt", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const { svc, base, started } = await setup(t);
  base.facilitator.mode = "lose-response";
  const lost = await started("k-lost");
  assert.equal((await svc.verify(lost.attempt.id, base.payer("fan").pay(lost.ch.header))).state, "unavailable");
  await assert.rejects(svc.begin(lost.q.quoteId, "usdc", "k-again"), /unresolved/);
  const found = await svc.reconcile(lost.attempt.id);
  assert.equal(found.state, "settled");
  assert.equal(found.receipt!.transactionId, base.transfers()[0].transaction);

  // Never submitted: open until the authorization can no longer execute.
  base.facilitator.mode = "fail-before";
  const never = await started("k-never");
  const proof = base.payer("fan").pay(never.ch.header);
  assert.equal((await svc.verify(never.attempt.id, proof)).state, "unavailable");
  assert.equal((await svc.reconcile(never.attempt.id)).state, "pending");
  const until = Number((decodeHeader(proof) as PaymentPayload).payload.authorization.validBefore) * 1000;
  skew = until - realNow.call(Date) + 1000;
  assert.equal((await svc.reconcile(never.attempt.id)).state, "declined");
  await svc.begin(never.q.quoteId, "usdc", "k-next");
  assert.equal(base.transfers().length, 1);
});

test("YAR-227 race: two different signed payments for one attempt settle once", async (t) => {
  const { svc, base, started } = await setup(t);
  const { q, attempt, ch } = await started("k1");
  const a = base.payer("fan-a").pay(ch.header);
  const b = base.payer("fan-b").pay(ch.header);
  const [x, y] = await Promise.all([svc.verify(attempt.id, a), svc.verify(attempt.id, b)]);
  assert.equal(base.facilitator.settles, 1);
  assert.equal(base.transfers().length, 1);
  assert.ok([x.state, y.state].includes("settled"));
  const receipt = await svc.receipt(q.quoteId);
  assert.equal(receipt!.transactionId, base.transfers()[0].transaction);
  assert.equal(await svc.compensation(q.quoteId), null);
});

test("gate 8d: raw facilitator and chain error text never reaches a result", async (t) => {
  const book = memoryUsdcBook();
  const { svc, usdc, base, started } = await setup(t, { book });
  const outcomes: unknown[] = [];
  for (const mode of ["reject", "fail-before", "lose-response", "lie"] as const) {
    base.facilitator.mode = mode;
    const { q, attempt, ch } = await started("k-" + mode);
    const proof = base.payer("fan").pay(ch.header);
    outcomes.push(await svc.verify(attempt.id, proof));
    outcomes.push(await svc.reconcile(attempt.id));
    outcomes.push(await usdc.checkProof(q, proof));
  }
  const broken = usdcAdapter({
    network: BASE_SEPOLIA,
    asset: USDC,
    secret: SECRET,
    payees: { "host-7-base": HOST },
    book,
    facilitator: {
      verify: async () => {
        throw new Error(RAW_PROVIDER_TEXT);
      },
      settle: async () => {
        throw new Error(RAW_PROVIDER_TEXT);
      },
    },
    chain: {
      network: BASE_SEPOLIA,
      authorization: async () => {
        throw new Error(RAW_PROVIDER_TEXT);
      },
    },
  });
  const { q, ch, attempt } = await started("k-broken");
  const proof = base.payer("fan").pay(ch.header);
  const thrown = await broken.actions.verify!(q, proof);
  assert.equal(thrown.status, "unavailable");
  outcomes.push(thrown);
  // A chain that throws during reconciliation: still only a status.
  const later = await broken.actions.lookup!(q, attempt.startKey);
  assert.equal(later.status, "pending");
  outcomes.push(later);
  for (const o of outcomes) assert.equal(leaks(o), false, JSON.stringify(o));
  const problems = ["format", "binding", "requirements", "recipient", "amount", "window", "signature"];
  for (const o of outcomes as Array<{ ok?: boolean; problem?: string }>)
    if (o && o.ok === false) assert.ok(problems.includes(o.problem!));
});

test("gate 8c: a Lightning attempt must be withdrawn and resolved before USDC is offered", async (t) => {
  const { svc, ln, node, usdc, base, quote } = await setup(t, {}, [lnOffer, usdcOffer]);
  const q = await quote();
  const first = (await svc.begin(q.quoteId, "lightning", "k-ln")).attempt;
  await svc.initiate(first.id);
  const invoice = (await ln.challenge(first.startKey))!.invoice;
  await assert.rejects(svc.begin(q.quoteId, "usdc", "k-usdc"), /unresolved/);
  assert.deepEqual(await ln.withdraw(first.startKey), { state: "withdrawn" });
  assert.equal((await svc.reconcile(first.id)).state, "declined");
  // Nothing of the Lightning attempt is left payable or shown.
  assert.equal(await ln.challenge(first.startKey), null);
  assert.throws(() => node.pay(invoice), /canceled/);
  const next = (await svc.begin(q.quoteId, "usdc", "k-usdc")).attempt;
  await svc.initiate(next.id);
  const ch = (await usdc.challenge(next.startKey))!;
  assert.equal((await svc.verify(next.id, base.payer("fan").pay(ch.header))).state, "settled");
});

test("a closed payment window refuses a late proof; unoffered methods fail closed", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const { svc, usdc, base, started, dir } = await setup(t);
  const { q, attempt, ch } = await started("k1");
  const proof = base.payer("fan").pay(ch.header);
  skew = (ch.body.accepts[0].maxTimeoutSeconds + 1) * 1000;
  assert.equal((await svc.reconcile(attempt.id)).state, "declined");
  assert.equal(await usdc.challenge(attempt.startKey), null);
  skew = 0;
  assert.equal((await usdc.actions.verify!(q, proof)).status, "declined");
  assert.equal(base.facilitator.settles, 0);
  await assert.rejects(svc.dispatch(q.quoteId, "lightning", "verify", proof), /not offered/);
  // The file book gives a restarted worker the same answers.
  const opts = {
    network: BASE_SEPOLIA,
    asset: USDC,
    secret: SECRET,
    payees: { "host-7-base": HOST },
    facilitator: base.facilitator,
    chain: base.chain,
  };
  const before = usdcAdapter({ ...opts, book: fileUsdcBook(join(dir, "book")) });
  const after = usdcAdapter({ ...opts, book: fileUsdcBook(join(dir, "book")) });
  const q2 = readQuote(await svc.issue({ resourceId: "restart", currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 600000 }, "restart"));
  assert.equal((await before.actions.initiate!(q2, "mgk_restart")).status, "pending");
  const c1 = (await after.challenge("mgk_restart"))!;
  assert.deepEqual(c1, await before.challenge("mgk_restart"));
  base.facilitator.mode = "lose-response";
  assert.equal((await before.actions.verify!(q2, base.payer("fan").pay(c1.header))).status, "unavailable");
  assert.equal((await after.actions.lookup!(q2, "mgk_restart")).status, "settled");
});

test("gate 8b: a chain transfer to another recipient or for another amount never settles", async (t) => {
  for (const change of [{ to: "0x" + "9".repeat(40) }, { value: "54990000" }, { success: false }]) {
    const base = simulatedBase(USDC);
    const chain = {
      network: BASE_SEPOLIA,
      async authorization(asset: string, from: string, nonce: string) {
        const real = await base.chain.authorization(asset, from, nonce);
        return real ? { ...real, ...change } : null;
      },
    };
    const { svc, started } = await setup(t, { facilitator: base.facilitator, chain });
    const { q, attempt, ch } = await started("k1");
    const out = await svc.verify(attempt.id, base.payer("fan").pay(ch.header));
    assert.notEqual(out.state, "settled", JSON.stringify(change));
    assert.equal(await svc.receipt(q.quoteId), null);
  }
});

const ALIAS_A = "host-7-base";
const ALIAS_B = "host-8-base";
function quoteWithPayee(payeeRef: string, method = "usdc"): Quote {
  return readQuote({
    version: "0.2",
    quoteId: "mg_" + payeeRef.replaceAll("-", ""),
    billerId: "parking-test",
    environment: "demo",
    resourceId: "scope-" + payeeRef,
    amountMinor: 5500,
    currency: "USD",
    expiresAtMs: Date.now() + 60000,
    retryUrl: "https://parking.example/checkouts/scope",
    offers: [
      {
        method,
        payeeRef,
        network: method === "usdc" ? "base-test" : "test",
        asset: method === "usdc" ? "USDC" : "USD",
        conversion: method === "usdc" ? "usd-1-1" : "identity",
      },
    ],
  });
}
async function aliasPair(t: import("node:test").TestContext, race = false) {
  const dir = mkdtempSync(join(tmpdir(), "mg-usdc-alias-"));
  const store = await sqliteStore(join(dir, "merchant.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const base = simulatedBase(USDC);
  const book = memoryUsdcBook();
  // x402 verify checks the signature; nonce consumption is a settle/on-chain
  // fact. A facilitator may still call an already-executed authorization valid.
  let arrived = 0;
  let release!: () => void;
  const gate = race ? new Promise<void>((ok) => (release = ok)) : null;
  const facilitator = {
    async verify(p: PaymentPayload, r: PaymentRequirements) {
      const v = await base.facilitator.verify(p, r);
      let out = v;
      if (!v.isValid) {
        const a = p.payload.authorization;
        const used = await base.chain.authorization(p.accepted.asset, a.from, a.nonce);
        if (
          used?.success &&
          used.to.toLowerCase() === a.to.toLowerCase() &&
          used.value === a.value
        )
          out = { isValid: true, payer: a.from };
      }
      if (gate) {
        if (++arrived === 2) release();
        await gate;
      }
      return out;
    },
    settle: (p: PaymentPayload, r: PaymentRequirements) => base.facilitator.settle(p, r),
  };
  const usdc = usdcAdapter({
    network: BASE_SEPOLIA,
    asset: USDC,
    secret: SECRET,
    payees: { [ALIAS_A]: HOST, [ALIAS_B]: HOST },
    facilitator,
    chain: base.chain,
    book,
  });
  const registry = new Registry([usdc]);
  const connect = (payeeRef: string) =>
    merchantService(
      async () => ({
        billerId: "parking-test",
        environment: "demo",
        retryBase: "https://parking.example/checkouts/",
        destinations: [{ ...usdcOffer, payeeRef }],
      }),
      store,
      registry,
      100,
      { providerTimeoutMs: 2000, reconcileBaseMs: 1, maxReconcileRetries: 3 },
    );
  const svcA = await connect(ALIAS_A);
  const svcB = await connect(ALIAS_B);
  async function start(svc: Awaited<ReturnType<typeof connect>>, key: string) {
    const q = await svc.issue(
      {
        resourceId: "checkout-" + key,
        currency: "USD",
        amountMinor: 5500,
        expiresAtMs: Date.now() + 30 * 60000,
      },
      "issue-" + key,
    );
    const { attempt } = await svc.begin(q.quoteId, "usdc", key);
    assert.equal((await svc.initiate(attempt.id)).state, "pending");
    const ch = (await usdc.challenge(attempt.startKey))!;
    return { q, attempt, ch };
  }
  const replay = (header: string, original: PaymentPayload) =>
    base.payer("fan").pay(header, (p) => {
      p.payload.authorization = { ...original.payload.authorization };
    });
  return { base, usdc, svcA, svcB, start, replay, store, book };
}
function executedAlsoValid(base: ReturnType<typeof simulatedBase>) {
  return {
    async verify(p: PaymentPayload, r: PaymentRequirements) {
      const v = await base.facilitator.verify(p, r);
      if (v.isValid) return v;
      const a = p.payload.authorization;
      const used = await base.chain.authorization(p.accepted.asset, a.from, a.nonce);
      if (
        used?.success &&
        used.to.toLowerCase() === a.to.toLowerCase() &&
        used.value === a.value
      )
        return { isValid: true, payer: a.from };
      return v;
    },
    settle: (p: PaymentPayload, r: PaymentRequirements) =>
      base.facilitator.settle(p, r),
  };
}
function replayProof(
  base: ReturnType<typeof simulatedBase>,
  header: string,
  original: PaymentPayload,
) {
  return base.payer("fan").pay(header, (p) => {
    p.payload.authorization = { ...original.payload.authorization };
  });
}

test("transaction uniqueness keys USDC by recipient wallet, not payeeRef alias", () => {
  const wallet = HOST.toLowerCase();
  const a = quoteWithPayee(ALIAS_A);
  const b = quoteWithPayee(ALIAS_B);
  const tx = "0x" + "ab".repeat(32);
  const scope = transactionScope as (
    quote: Quote,
    method: string,
    transactionId: string,
    account?: string,
  ) => string;
  assert.equal(scope(a, "usdc", tx, wallet), scope(b, "usdc", tx, wallet));
  assert.notEqual(transactionScope(a, "usdc", tx), transactionScope(b, "usdc", tx));
  const cardA = quoteWithPayee("acct_one", "card");
  const cardB = quoteWithPayee("acct_two", "card");
  assert.notEqual(transactionScope(cardA, "card", "pi_1"), transactionScope(cardB, "card", "pi_1"));
});

test("one signed authorization cannot pay two equal-price checkouts that alias the same wallet", async (t) => {
  // Vercel Security Review 01MAJXWEQM2TR1VRZA8PA396XE / MinuteGate/3.
  const { base, svcA, svcB, start, replay } = await aliasPair(t);
  const first = await start(svcA, "k-alias-1");
  const second = await start(svcB, "k-alias-2");
  assert.equal(first.ch.body.accepts[0].payTo, second.ch.body.accepts[0].payTo);
  assert.equal(first.ch.body.accepts[0].amount, second.ch.body.accepts[0].amount);
  assert.notEqual(first.q.offers[0].payeeRef, second.q.offers[0].payeeRef);
  const paid = base.payer("fan").pay(first.ch.header);
  const original = decodeHeader(paid) as PaymentPayload;
  const stolen = replay(second.ch.header, original);

  const won = await svcA.verify(first.attempt.id, paid);
  assert.equal(won.state, "settled");
  assert.ok(await svcA.receipt(first.q.quoteId));
  const replayed = await svcB.verify(second.attempt.id, stolen);
  assert.notEqual(replayed.state, "settled");
  assert.equal(await svcB.receipt(second.q.quoteId), null);
  const looked = await svcB.reconcile(second.attempt.id);
  assert.notEqual(looked.state, "settled");
  assert.equal(await svcB.receipt(second.q.quoteId), null);
  assert.equal(base.transfers().length, 1);
  assert.equal(await svcA.compensation(first.q.quoteId), null);
});

test("a racing replay of one authorization onto a payee alias cannot mark both checkouts paid", async (t) => {
  // Vercel Security Review 01MAJXWEQM2TR1VRZA8PA396XE concurrent race.
  const { base, svcA, svcB, start, replay } = await aliasPair(t, true);
  const first = await start(svcA, "k-race-1");
  const second = await start(svcB, "k-race-2");
  const paid = base.payer("fan").pay(first.ch.header);
  const stolen = replay(second.ch.header, decodeHeader(paid) as PaymentPayload);
  const [x, y] = await Promise.all([
    svcA.verify(first.attempt.id, paid),
    svcB.verify(second.attempt.id, stolen),
  ]);
  const states = [x.state, y.state];
  assert.equal(states.filter((s) => s === "settled").length, 1);
  const receipts = [await svcA.receipt(first.q.quoteId), await svcB.receipt(second.q.quoteId)];
  assert.equal(receipts.filter(Boolean).length, 1);
  assert.equal(base.transfers().length, 1);
  await svcA.reconcile(first.attempt.id);
  await svcB.reconcile(second.attempt.id);
  assert.equal(
    [await svcA.receipt(first.q.quoteId), await svcB.receipt(second.q.quoteId)].filter(Boolean).length,
    1,
  );
});

test("a chain-read error does not decline after validBefore or release the open attempt", async (t) => {
  // Vercel Security Review 01MAHTH1K6TC33QDSYSH2CVCP4 / MinuteGate/2.
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const base = simulatedBase(USDC);
  let fail = false;
  const chain = {
    network: BASE_SEPOLIA,
    async authorization(asset: string, from: string, nonce: string) {
      if (fail) throw new Error(RAW_PROVIDER_TEXT);
      return base.chain.authorization(asset, from, nonce);
    },
  };
  const { svc, started } = await setup(t, { facilitator: base.facilitator, chain });
  base.facilitator.mode = "lose-response";
  const lost = await started("k-rpc");
  const proof = base.payer("fan").pay(lost.ch.header);
  assert.equal((await svc.verify(lost.attempt.id, proof)).state, "unavailable");
  assert.equal(base.transfers().length, 1);

  fail = true;
  const before = await svc.reconcile(lost.attempt.id);
  assert.notEqual(before.state, "declined");
  assert.ok(openStates.includes(before.state));
  assert.equal(leaks(before), false);
  await assert.rejects(svc.begin(lost.q.quoteId, "usdc", "k-rpc-again"), /unresolved/);

  const until =
    Number((decodeHeader(proof) as PaymentPayload).payload.authorization.validBefore) * 1000;
  skew = until - realNow.call(Date) + 1000;
  const after = await svc.reconcile(lost.attempt.id);
  assert.notEqual(after.state, "declined");
  assert.ok(openStates.includes(after.state));
  assert.equal(leaks(after), false);
  await assert.rejects(svc.begin(lost.q.quoteId, "usdc", "k-rpc-later"), /unresolved/);

  fail = false;
  const found = await svc.reconcile(lost.attempt.id);
  assert.equal(found.state, "settled");
  assert.equal(found.receipt!.transactionId, base.transfers()[0].transaction);
  assert.equal(base.transfers().length, 1);
  const retried = await svc.begin(lost.q.quoteId, "usdc", "k-rpc-done");
  assert.deepEqual(retried.receipt, found.receipt);
});

test("a confirmed missing transfer after validBefore is still declined", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const { svc, base, started } = await setup(t);
  base.facilitator.mode = "fail-before";
  const never = await started("k-absent");
  const proof = base.payer("fan").pay(never.ch.header);
  assert.equal((await svc.verify(never.attempt.id, proof)).state, "unavailable");
  const until =
    Number((decodeHeader(proof) as PaymentPayload).payload.authorization.validBefore) * 1000;
  skew = until - realNow.call(Date) + 1000;
  assert.equal((await svc.reconcile(never.attempt.id)).state, "declined");
  await svc.begin(never.q.quoteId, "usdc", "k-absent-next");
  assert.equal(base.transfers().length, 0);
});

test("a replayed authorization owned by another checkout does not reject an in-flight USDC payment", async (t) => {
  // Vercel Security Review 01MAK1GS19KTBECXGZ5NBZ27QP / MinuteGate/4.
  const simulator = simulatedBase(USDC);
  const { svc, started } = await setup(t, {
    facilitator: executedAlsoValid(simulator),
    chain: simulator.chain,
  });
  simulator.facilitator.mode = "lose-response";
  const victim = await started("k-held");
  const victimPaid = simulator.payer("fan").pay(victim.ch.header);
  assert.equal((await svc.verify(victim.attempt.id, victimPaid)).state, "unavailable");
  assert.equal(simulator.transfers().length, 1);
  const victimTx = simulator.transfers()[0].transaction;
  await assert.rejects(svc.begin(victim.q.quoteId, "usdc", "k-held-again"), /unresolved/);

  simulator.facilitator.mode = "ok";
  const other = await started("k-other-auth");
  const otherPaid = simulator.payer("fan").pay(other.ch.header);
  assert.equal((await svc.verify(other.attempt.id, otherPaid)).state, "settled");

  const stolen = replayProof(
    simulator,
    victim.ch.header,
    decodeHeader(otherPaid) as PaymentPayload,
  );
  const replayed = await svc.verify(victim.attempt.id, stolen);
  assert.notEqual(replayed.state, "rejected");
  assert.notEqual(replayed.state, "declined");
  assert.equal(simulator.transfers().length, 2);
  if (replayed.state === "settled") {
    assert.equal(replayed.receipt!.transactionId, victimTx);
  } else {
    assert.ok(openStates.includes(replayed.state));
    await assert.rejects(svc.begin(victim.q.quoteId, "usdc", "k-held-stolen"), /unresolved/);
  }
  const found = await svc.reconcile(victim.attempt.id);
  assert.equal(found.state, "settled");
  assert.equal(found.receipt!.transactionId, victimTx);
  assert.equal(simulator.transfers().length, 2);
  const retried = await svc.begin(victim.q.quoteId, "usdc", "k-held-done");
  assert.deepEqual(retried.receipt, found.receipt);
});

test("a legacy payeeRef-scoped USDC transaction still unique-checks a wallet-scoped settlement", async (t) => {
  // Vercel Security Review 01MAK1H5012QQ803KZK81N5645 / MinuteGate/5.
  const { svc, store, started } = await setup(t);
  const tenant = tenantKey("parking-test", "demo");
  const first = await started("k-legacy-scope");
  const tx = "0x" + "cd".repeat(32);
  const legacy: Settlement = {
    status: "settled",
    quoteId: first.q.quoteId,
    payeeRef: usdcOffer.payeeRef,
    amountMinor: 5500,
    currency: "USD",
    transactionId: tx,
    settledAtMs: Date.now() - 1,
    startKey: first.attempt.startKey,
  };
  assert.equal((await store.record(tenant, first.attempt.id, legacy, Date.now())).state, "settled");
  const upgraded = await store.record(
    tenant,
    first.attempt.id,
    { ...legacy, account: HOST.toLowerCase() },
    Date.now(),
  );
  assert.equal(upgraded.state, "settled");
  assert.equal(upgraded.receipt!.id, first.attempt.id);
  assert.equal(upgraded.receipt!.transactionId, tx);
  assert.equal(await svc.compensation(first.q.quoteId), null);

  const second = await started("k-legacy-replay");
  const replayed = await store.record(
    tenant,
    second.attempt.id,
    {
      status: "settled",
      quoteId: second.q.quoteId,
      payeeRef: usdcOffer.payeeRef,
      amountMinor: 5500,
      currency: "USD",
      transactionId: tx,
      settledAtMs: Date.now() - 1,
      startKey: second.attempt.startKey,
      account: HOST.toLowerCase(),
    },
    Date.now(),
  );
  assert.equal(replayed.state, "rejected");
  assert.equal(replayed.receipt, null);
  assert.equal(await svc.receipt(second.q.quoteId), null);
  assert.equal((await svc.receipt(first.q.quoteId))!.transactionId, tx);
});

test("a concurrent foreign authorization replay does not reject an attempt before its payment submits", async (t) => {
  // Vercel Security Review 01MAK2715FRNJC63HJWP058TNJ / MinuteGate/6.
  const simulator = simulatedBase(USDC);
  let holdNonce: string | undefined;
  let releaseLegit!: () => void;
  const hold = new Promise<void>((ok) => (releaseLegit = ok));
  t.after(() => releaseLegit());
  let signalEntered!: () => void;
  const entered = new Promise<void>((ok) => (signalEntered = ok));
  const inner = executedAlsoValid(simulator);
  const { svc, started } = await setup(t, {
    facilitator: {
      async verify(p: PaymentPayload, r: PaymentRequirements) {
        if (holdNonce && p.payload.authorization.nonce.toLowerCase() === holdNonce) {
          signalEntered();
          await hold;
        }
        return inner.verify(p, r);
      },
      settle: (p, r) => inner.settle(p, r),
    },
    chain: simulator.chain,
  });
  const victim = await started("k-concurrent-auth");
  const other = await started("k-foreign-first");
  const otherPaid = simulator.payer("fan").pay(other.ch.header);
  assert.equal((await svc.verify(other.attempt.id, otherPaid)).state, "settled");
  const victimPaid = simulator.payer("fan").pay(victim.ch.header);
  holdNonce = (
    decodeHeader(victimPaid) as PaymentPayload
  ).payload.authorization.nonce.toLowerCase();
  const stolen = replayProof(
    simulator,
    victim.ch.header,
    decodeHeader(otherPaid) as PaymentPayload,
  );
  const legit = svc.verify(victim.attempt.id, victimPaid);
  await entered;
  const replayed = await svc.verify(victim.attempt.id, stolen);
  assert.notEqual(replayed.state, "rejected");
  assert.notEqual(replayed.state, "declined");
  assert.notEqual(replayed.state, "settled");
  assert.ok(openStates.includes(replayed.state));
  await assert.rejects(svc.begin(victim.q.quoteId, "usdc", "k-concurrent-again"), /unresolved/);
  releaseLegit();
  const won = await legit;
  assert.equal(won.state, "settled");
  assert.equal(won.receipt!.transactionId, simulator.transfers()[1].transaction);
  assert.equal(simulator.transfers().length, 2);
  assert.ok(await svc.receipt(other.q.quoteId));
  assert.equal((await svc.receipt(victim.q.quoteId))!.transactionId, won.receipt!.transactionId);
});

test("a legacy USDC transfer under one payee alias cannot settle another alias of the same wallet", async (t) => {
  // Vercel Security Review 01MAK27M31ZYT6FQY30B3QP1K5 / MinuteGate/7.
  const { store, svcA, svcB, start } = await aliasPair(t);
  const tenant = tenantKey("parking-test", "demo");
  const first = await start(svcA, "k-alias-legacy");
  const tx = "0x" + "11".repeat(32);
  const recorded = await store.record(
    tenant,
    first.attempt.id,
    {
      status: "settled",
      quoteId: first.q.quoteId,
      payeeRef: ALIAS_A,
      amountMinor: 5500,
      currency: "USD",
      transactionId: tx,
      settledAtMs: Date.now() - 1,
      startKey: first.attempt.startKey,
    },
    Date.now(),
  );
  assert.equal(recorded.state, "settled");
  const second = await start(svcB, "k-alias-replay");
  const replayed = await store.record(
    tenant,
    second.attempt.id,
    {
      status: "settled",
      quoteId: second.q.quoteId,
      payeeRef: ALIAS_B,
      amountMinor: 5500,
      currency: "USD",
      transactionId: tx,
      settledAtMs: Date.now() - 1,
      startKey: second.attempt.startKey,
      account: HOST.toLowerCase(),
    },
    Date.now(),
  );
  assert.equal(replayed.state, "rejected");
  assert.equal(replayed.receipt, null);
  assert.equal(await svcB.receipt(second.q.quoteId), null);
  assert.equal((await svcA.receipt(first.q.quoteId))!.transactionId, tx);
  assert.equal(await svcA.compensation(first.q.quoteId), null);
});

// Follow-ups to PR #23 review notes (Debug).
test("split books: two adapters with their own books still cannot both take one transfer (Settlement.account)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mg-usdc-split-"));
  const store = await sqliteStore(join(dir, "merchant.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const base = simulatedBase(USDC);
  // Separate workers that do not share an authorization book: only the
  // store's wallet-scoped transaction key can stop the second receipt.
  const connect = async (payeeRef: string) => {
    const usdc = usdcAdapter({
      network: BASE_SEPOLIA,
      asset: USDC,
      secret: SECRET,
      payees: { [ALIAS_A]: HOST, [ALIAS_B]: HOST },
      facilitator: executedAlsoValid(base),
      chain: base.chain,
      book: memoryUsdcBook(),
    });
    const svc = await merchantService(
      async () => ({
        billerId: "parking-test",
        environment: "demo",
        retryBase: "https://parking.example/checkouts/",
        destinations: [{ ...usdcOffer, payeeRef }],
      }),
      store,
      new Registry([usdc]),
      100,
      { providerTimeoutMs: 2000, reconcileBaseMs: 1, maxReconcileRetries: 3 },
    );
    return { usdc, svc };
  };
  const A = await connect(ALIAS_A);
  const B = await connect(ALIAS_B);
  const start = async (side: typeof A, key: string) => {
    const q = await side.svc.issue(
      { resourceId: "split-" + key, currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 30 * 60000 },
      "issue-" + key,
    );
    const { attempt } = await side.svc.begin(q.quoteId, "usdc", key);
    assert.equal((await side.svc.initiate(attempt.id)).state, "pending");
    return { q, attempt, ch: (await side.usdc.challenge(attempt.startKey))! };
  };
  const first = await start(A, "k-split-1");
  const second = await start(B, "k-split-2");
  const paid = base.payer("fan").pay(first.ch.header);
  assert.equal((await A.svc.verify(first.attempt.id, paid)).state, "settled");
  const stolen = replayProof(base, second.ch.header, decodeHeader(paid) as PaymentPayload);
  const replayed = await B.svc.verify(second.attempt.id, stolen);
  // B's own book let it claim and read the transfer; the store refused it.
  assert.equal(replayed.state, "rejected");
  assert.equal(await B.svc.receipt(second.q.quoteId), null);
  assert.notEqual((await B.svc.reconcile(second.attempt.id)).state, "settled");
  assert.equal(await B.svc.receipt(second.q.quoteId), null);
  assert.ok(await A.svc.receipt(first.q.quoteId));
  assert.equal(base.transfers().length, 1);
  const tenant = tenantKey("parking-test", "demo");
  assert.equal((await store.settlements(tenant, second.q.quoteId)).length, 0);
});

test("lookup never credits a transfer whose authorization another checkout owns, even with a claim on file", async (t) => {
  const { base, svcA, svcB, start, book } = await aliasPair(t);
  const first = await start(svcA, "k-own-1");
  const second = await start(svcB, "k-own-2");
  const paid = base.payer("fan").pay(first.ch.header);
  assert.equal((await svcA.verify(first.attempt.id, paid)).state, "settled");
  // A settlement claim on B for A's authorization, written without B owning
  // the authorization slot (data from before the slot existed).
  const a = (decodeHeader(paid) as PaymentPayload).payload.authorization;
  await book.claim(second.attempt.startKey, {
    id: "claim-legacy",
    from: a.from.toLowerCase(),
    nonce: a.nonce.toLowerCase(),
    validBeforeMs: Number(a.validBefore) * 1000,
    digest: "00",
  });
  // The guard answers before the chain is read: open, not rejected, no receipt.
  const looked = await svcB.reconcile(second.attempt.id);
  assert.equal(looked.state, "pending");
  assert.equal(await svcB.receipt(second.q.quoteId), null);
  assert.equal(await svcB.compensation(second.q.quoteId), null);
});

test("a malformed chain read is unavailable, never 'no payment', even after validBefore", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const base = simulatedBase(USDC);
  let garble: ((t: Record<string, unknown>) => unknown) | null = null;
  const chain = {
    network: BASE_SEPOLIA,
    async authorization(asset: string, from: string, nonce: string) {
      const t = await base.chain.authorization(asset, from, nonce);
      return garble ? (garble({ ...(t ?? {}) }) as never) : t;
    },
  };
  const { svc, started } = await setup(t, { facilitator: base.facilitator, chain });
  base.facilitator.mode = "lose-response";
  const lost = await started("k-garbled");
  const proof = base.payer("fan").pay(lost.ch.header);
  assert.equal((await svc.verify(lost.attempt.id, proof)).state, "unavailable");
  const until = Number((decodeHeader(proof) as PaymentPayload).payload.authorization.validBefore) * 1000;
  skew = until - realNow.call(Date) + 1000;
  const garbles: Array<[string, (t: Record<string, unknown>) => unknown]> = [
    ["not an object", () => "ok"],
    ["no success flag", (t) => ({ ...t, success: "yes" })],
    ["bad transaction", (t) => ({ ...t, transaction: "0x1234" })],
    ["bad recipient", (t) => ({ ...t, to: 42 })],
    ["bad value", (t) => ({ ...t, value: "55.00" })],
    ["bad timestamp", (t) => ({ ...t, timestampMs: "now" })],
    ["zero timestamp", (t) => ({ ...t, timestampMs: 0 })],
    // A failed transfer still needs its timestamp (docs/mg-46-usdc.md).
    ["failed transfer without a timestamp", (t) => ({ ...t, success: false, timestampMs: undefined })],
  ];
  for (const [name, change] of garbles) {
    garble = change;
    const out = await svc.reconcile(lost.attempt.id);
    assert.ok(openStates.includes(out.state), name + ": " + out.state);
    assert.equal(await svc.receipt(lost.q.quoteId), null, name);
  }
  await assert.rejects(svc.begin(lost.q.quoteId, "usdc", "k-garbled-again"), /unresolved/);
  // A clean read of the same transfer settles it.
  garble = null;
  assert.equal((await svc.reconcile(lost.attempt.id)).state, "settled");
});

test("checkProof looks payees up as own properties: a removed 'constructor' payee is a requirements problem", async (t) => {
  const book = memoryUsdcBook();
  const base = simulatedBase(USDC);
  const offer = { ...usdcOffer, payeeRef: "constructor" };
  const { svc, usdc } = await setup(t, { payees: { constructor: HOST }, book }, [offer]);
  const q = await svc.issue(
    { resourceId: "proto", currency: "USD", amountMinor: 5500, expiresAtMs: Date.now() + 30 * 60000 },
    "proto",
  );
  const { attempt } = await svc.begin(q.quoteId, "usdc", "k-proto");
  assert.equal((await svc.initiate(attempt.id)).state, "pending");
  const ch = (await usdc.challenge(attempt.startKey))!;
  const proof = base.payer("fan").pay(ch.header);
  // The same worker after the payee was removed from its configuration.
  const removed = usdcAdapter({
    network: BASE_SEPOLIA,
    asset: USDC,
    secret: SECRET,
    payees: {},
    facilitator: base.facilitator,
    chain: base.chain,
    book,
  });
  assert.deepEqual(await removed.checkProof(q, proof), { ok: false, problem: "requirements" });
  assert.deepEqual(await removed.actions.initiate!(q, "k-proto-2"), { status: "rejected" });
});
