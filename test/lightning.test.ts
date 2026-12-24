import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { Registry } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import { readQuote, type Quote } from "../src/sdk/core.js";
import { decodeInvoice, signedBy } from "../src/sdk/bolt11.js";
import {
  amountMsat,
  fileInvoiceBook,
  lightningAdapter,
  memoryInvoiceBook,
  type InvoiceBook,
  type LightningNode,
  type LightningOptions,
  type Rate,
} from "../src/sdk/lightning.js";
import {
  compressedKey,
  encodeInvoice,
  simulatedLightningNode,
  type SimulatedNode,
} from "../src/testing.js";

// MG-43: Lightning L402 on simulated regtest nodes. No real network.
const SECRET = "test-only-lightning-secret-0123456789";
const realNow = Date.now;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const freshRate = (centsPerBtc = 654321000): (() => Promise<Rate>) => async () => ({
  source: "fixed-test-rate",
  centsPerBtc,
  atMs: Date.now(),
});
const destination = {
  method: "lightning",
  payeeRef: "host-7-ln",
  network: "regtest",
  asset: "BTC",
  conversion: "invoice-rate",
};
async function setup(
  t: import("node:test").TestContext,
  overrides: Partial<LightningOptions> = {},
  node: LightningNode = simulatedLightningNode(),
) {
  const dir = mkdtempSync(join(tmpdir(), "mg-ln-"));
  const store = await sqliteStore(join(dir, "merchant.sqlite"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const ln = lightningAdapter({
    network: "regtest",
    secret: SECRET,
    payees: { "host-7-ln": { kind: "node" } },
    rate: freshRate(),
    node,
    ...overrides,
  });
  const svc = await merchantService(
    async () => ({
      billerId: "parking-test",
      environment: "demo",
      retryBase: "https://parking.example/checkouts/",
      destinations: [destination],
    }),
    store,
    new Registry([ln]),
    100,
    { providerTimeoutMs: 2000, reconcileBaseMs: 1, maxReconcileRetries: 3 },
  );
  let n = 0;
  const quote = (ttlMs = 30 * 60000, amountMinor = 5500) =>
    svc.issue(
      {
        resourceId: "checkout-" + ++n,
        currency: "USD",
        amountMinor,
        expiresAtMs: Date.now() + ttlMs,
      },
      "issue-" + n,
    );
  return { ln, svc, quote, dir, node };
}

test("BOLT11 reader matches the spec vector and refuses malformed invoices", () => {
  // From the BOLT 11 specification's examples (mainnet, 2500 µBTC, 60 s).
  const spec =
    "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";
  const key = "03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad";
  const inv = decodeInvoice(spec);
  assert.equal(inv.network, "mainnet");
  assert.equal(inv.amountMsat, 250000000n);
  assert.equal(inv.expirySec, 60);
  assert.equal(
    inv.paymentHash,
    "0001020304050607080900010203040506070809000102030405060708090102",
  );
  assert.ok(signedBy(inv, key));
  assert.equal(signedBy(inv, "02" + key.slice(2)), false);
  assert.throws(() => decodeInvoice(spec.slice(0, -1) + "q"), /checksum/);
  assert.throws(() => decodeInvoice(spec.toUpperCase().slice(0, 9) + spec.slice(9)));
  assert.throws(() => decodeInvoice(spec.replace("lnbc2500u", "lnbc")));
  assert.throws(() => decodeInvoice("x".repeat(5000)));
});

test("conversion rounds up to the whole satoshi and live Lightning stays off", () => {
  // $55.00 at $6,543,210.00 per BTC is 840.56 sats: charged 841.
  assert.equal(amountMsat(5500, 654321000), 841000n);
  assert.equal(amountMsat(1, 100000000), 1000n);
  const base = {
    secret: SECRET,
    payees: {},
    rate: freshRate(),
  };
  assert.throws(
    () => lightningAdapter({ ...base, network: "mainnet" as never }),
    /Live Lightning disabled/,
  );
  assert.throws(() => lightningAdapter({ ...base, network: "regtest", secret: "short" }));
  assert.throws(() =>
    lightningAdapter({ ...base, network: "regtest", payees: { a: { kind: "node" } } }),
  );
  assert.throws(() =>
    lightningAdapter({
      ...base,
      network: "regtest",
      payees: { a: { kind: "address", address: "pay@host.example", pubkey: "nope" } },
    }),
  );
  assert.throws(() =>
    lightningAdapter({ ...base, network: "regtest", node: simulatedLightningNode("testnet") }),
  );
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => lightningAdapter({ ...base, network: "regtest" }), /production/);
    assert.throws(() => simulatedLightningNode(), /production/);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
});

test("node payee: one bound invoice per attempt, preimage proof settles once", async (t) => {
  const node = simulatedLightningNode();
  const { ln, svc, quote } = await setup(t, {}, node);
  const q = await quote();
  const { attempt } = await svc.begin(q.quoteId, "lightning", "approve-1");
  assert.equal((await svc.initiate(attempt.id)).state, "pending");
  // A retried start gets the same invoice, never a second one.
  assert.equal((await ln.actions.initiate!(q, attempt.startKey)).status, "pending");
  assert.equal(node.invoices(), 1);
  const ch = (await ln.challenge(attempt.startKey))!;
  assert.match(ch.header, /^L402 macaroon="[^"]+", invoice="lnbcrt[^"]+"$/);
  const inv = decodeInvoice(ch.invoice);
  assert.equal(inv.network, "regtest");
  assert.equal(inv.amountMsat, 841000n);
  assert.equal(ch.amountMsat, "841000");
  assert.ok(inv.expiresAtMs <= q.expiresAtMs);
  assert.ok(signedBy(inv, node.pubkey));
  assert.equal(ch.rate.source, "fixed-test-rate");
  assert.equal(ch.rate.centsPerBtc, 654321000);
  assert.equal(ch.rounding, "ceil-sat");
  // An open invoice blocks every other attempt on the quote (MG-41).
  await assert.rejects(svc.begin(q.quoteId, "lightning", "approve-2"), /unresolved/);

  const preimage = node.pay(ch.invoice);
  const proof = ch.token + ":" + preimage;
  assert.ok(proof.length <= 2048);
  assert.equal((await ln.checkProof(q, proof)).ok, true);
  const first = await svc.verify(attempt.id, proof);
  assert.equal(first.state, "settled");
  assert.equal(first.receipt!.transactionId, inv.paymentHash);
  // The same proof again changes nothing.
  const again = await svc.verify(attempt.id, proof);
  assert.deepEqual(again.receipt, first.receipt);
  assert.equal((await svc.deliveries(10)).length, 1);
  assert.equal(await svc.compensation(q.quoteId), null);
});

test("proof checks reject wrong token, checkout, hash, amount, network and payee", async (t) => {
  const node = simulatedLightningNode();
  const book = memoryInvoiceBook();
  const { ln, svc, quote } = await setup(t, { book }, node);
  const q1 = await quote();
  const q2 = await quote();
  const a1 = (await svc.begin(q1.quoteId, "lightning", "k1")).attempt;
  const a2 = (await svc.begin(q2.quoteId, "lightning", "k2")).attempt;
  await svc.initiate(a1.id);
  await svc.initiate(a2.id);
  const c1 = (await ln.challenge(a1.startKey))!;
  const c2 = (await ln.challenge(a2.startKey))!;
  // Tokens from other signers and records, taken while the invoice is open.
  const other = lightningAdapter({
    network: "regtest",
    secret: "another-secret-another-secret-0000",
    payees: { "host-7-ln": { kind: "node" } },
    rate: freshRate(),
    node,
    book,
  });
  const otherToken = (await other.challenge(a1.startKey))!.token;
  const r1 = (await book.get(a1.startKey)) as Exclude<
    Awaited<ReturnType<InvoiceBook["get"]>>,
    "void" | null
  >;
  const skewed: InvoiceBook = {
    ...book,
    get: async (k) => (k === a1.startKey ? { ...r1, amountMsat: "842000" } : book.get(k)),
  };
  const priced = lightningAdapter({
    network: "regtest",
    secret: SECRET,
    payees: { "host-7-ln": { kind: "node" } },
    rate: freshRate(),
    node,
    book: skewed,
  });
  const pricedToken = (await priced.challenge(a1.startKey))!.token;
  const p1 = node.pay(c1.invoice);
  // A paid invoice is never offered again (MG-8 gate 8c).
  assert.equal(await ln.challenge(a1.startKey), null);
  const problem = async (q: Quote, proof: string) => {
    const r = await ln.checkProof(q, proof);
    return r.ok ? "ok" : r.problem;
  };
  assert.equal(await problem(q1, c1.token + ":" + p1), "ok");
  assert.equal(await problem(q1, "garbage"), "format");
  assert.equal(await problem(q1, c1.token + ":" + p1.toUpperCase()), "format");
  assert.equal(await problem(q1, "a".repeat(2049)), "format");
  // Altered claims or another secret: the token's signature fails.
  const [body, mac] = c1.token.split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  const forged =
    Buffer.from(JSON.stringify({ ...claims, m: "1000" })).toString("base64url") + "." + mac;
  assert.equal(await problem(q1, forged + ":" + p1), "token");
  assert.equal(await problem(q1, otherToken + ":" + p1), "token");
  // Another checkout's token, and the right token with the wrong preimage.
  assert.equal(await problem(q1, c2.token + ":" + p1), "checkout");
  assert.equal(await problem(q1, c1.token + ":" + randomBytes(32).toString("hex")), "hash");
  // The frozen offer changed under the token: network and payee.
  const moved = readQuote({ ...q1, offers: [{ ...q1.offers[0], network: "testnet" }] });
  assert.equal(await problem(moved, c1.token + ":" + p1), "network");
  const payee = readQuote({ ...q1, offers: [{ ...q1.offers[0], payeeRef: "host-8-ln" }] });
  assert.equal(await problem(payee, c1.token + ":" + p1), "payee");
  // A record whose amount no longer matches the frozen price.
  assert.equal(await problem(q1, pricedToken + ":" + p1), "amount");
  // A bad proof never resolves the attempt: the invoice can still be paid.
  assert.equal((await svc.verify(a1.id, c2.token + ":" + p1)).state, "pending");
  assert.equal((await svc.verify(a1.id, c1.token + ":" + p1)).state, "settled");
});

test("invoices that do not match the frozen offer are never offered", async (t) => {
  const real = simulatedLightningNode();
  const stranger = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const cases: Record<string, (i: Parameters<LightningNode["addInvoice"]>[0]) => string> = {
    amount: (i) => craft(i, { amountMsat: i.amountMsat - 1000n }),
    network: (i) => craft(i, { network: "testnet" }),
    mainnet: (i) => craft(i, { network: "mainnet" }),
    expiry: (i) => craft(i, { expirySec: 3 * 3600 }),
    hash: (i) => craft(i, { paymentHash: sha(randomBytes(32)) }),
    description: (i) => craft(i, { descriptionHash: sha("other") }),
    signer: (i) =>
      encodeInvoice(fields(i, {}), stranger.privateKey),
    payee: (i) =>
      encodeInvoice(
        { ...fields(i, {}), payee: compressedKey(stranger.publicKey) },
        real.privateKey,
      ),
  };
  function fields(i: Parameters<LightningNode["addInvoice"]>[0], change: object) {
    return {
      network: "regtest" as const,
      amountMsat: i.amountMsat,
      timestampSec: Math.floor(Date.now() / 1000),
      expirySec: i.expirySec,
      paymentHash: sha(i.preimage),
      descriptionHash: i.descriptionHash.toString("hex"),
      payee: real.pubkey,
      ...change,
    };
  }
  const craft = (i: Parameters<LightningNode["addInvoice"]>[0], change: object) =>
    encodeInvoice(fields(i, change), real.privateKey);
  for (const [name, make] of Object.entries(cases)) {
    const node: LightningNode = {
      ...real,
      network: "regtest",
      pubkey: real.pubkey,
      addInvoice: async (i) => ({ bolt11: make(i) }),
      lookupInvoice: (h) => real.lookupInvoice(h),
      cancelInvoice: (h) => real.cancelInvoice(h),
    };
    const { ln, svc, quote } = await setup(t, {}, node);
    const q = await quote();
    const { attempt } = await svc.begin(q.quoteId, "lightning", "k-" + name);
    assert.equal((await svc.initiate(attempt.id)).state, "rejected", name);
    assert.equal(await ln.challenge(attempt.startKey), null, name);
  }
});

test("a stale rate makes no invoice, and reconciliation frees the quote for a fallback", async (t) => {
  let rate = async (): Promise<Rate> => ({
    source: "fixed-test-rate",
    centsPerBtc: 654321000,
    atMs: Date.now() - 120000,
  });
  const node = simulatedLightningNode();
  const { ln, svc, quote } = await setup(t, { rate: () => rate() }, node);
  const q = await quote();
  const { attempt } = await svc.begin(q.quoteId, "lightning", "k1");
  assert.equal((await svc.initiate(attempt.id)).state, "unavailable");
  assert.equal(node.invoices(), 0);
  // Nothing was ever offered: the lookup voids the key and declines.
  assert.equal((await svc.reconcile(attempt.id)).state, "declined");
  rate = freshRate();
  assert.equal((await ln.actions.initiate!(q, attempt.startKey)).status, "declined");
  assert.equal(node.invoices(), 0);
  const next = await svc.begin(q.quoteId, "lightning", "k2");
  assert.equal((await svc.initiate(next.attempt.id)).state, "pending");
});

test("a lookup that wins the race against a slow start leaves nothing payable", async (t) => {
  const real = simulatedLightningNode();
  let release!: () => void;
  const gate = new Promise<void>((ok) => (release = ok));
  const node: LightningNode = {
    network: "regtest",
    pubkey: real.pubkey,
    addInvoice: async (i) => {
      await gate;
      return real.addInvoice(i);
    },
    lookupInvoice: (h) => real.lookupInvoice(h),
    cancelInvoice: (h) => real.cancelInvoice(h),
  };
  const { ln, quote } = await setup(t, {}, node);
  const q = await quote();
  const start = ln.actions.initiate!(q, "mgk_race");
  assert.deepEqual(await ln.actions.lookup!(q, "mgk_race"), { status: "declined" });
  release();
  assert.deepEqual(await start, { status: "declined" });
  const hash = sha(
    (await import("node:crypto"))
      .createHmac(
        "sha256",
        (await import("node:crypto"))
          .createHmac("sha256", SECRET)
          .update("minutegate-ln|preimage")
          .digest(),
      )
      .update("mgk_race")
      .digest(),
  );
  assert.equal((await real.lookupInvoice(hash))?.state, "canceled");
  assert.equal(await ln.challenge("mgk_race"), null);
});

test("invoice timeout, a payer who paid without a proof, and the fallback guard", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const node = simulatedLightningNode();
  const { ln, svc, quote } = await setup(t, {}, node);

  // Paid, but the payer never came back: reconciliation finds the payment.
  const paidQ = await quote();
  const paid = (await svc.begin(paidQ.quoteId, "lightning", "p1")).attempt;
  await svc.initiate(paid.id);
  node.pay((await ln.challenge(paid.startKey))!.invoice);
  assert.deepEqual(await ln.withdraw(paid.startKey), { state: "paid" });
  const found = await svc.reconcile(paid.id);
  assert.equal(found.state, "settled");
  assert.ok(found.receipt);

  // Withdrawn before payment: nothing can be paid, so a fallback is safe.
  const wq = await quote();
  const w = (await svc.begin(wq.quoteId, "lightning", "w1")).attempt;
  await svc.initiate(w.id);
  const wch = (await ln.challenge(w.startKey))!;
  assert.deepEqual(await ln.withdraw(w.startKey), { state: "withdrawn" });
  assert.throws(() => node.pay(wch.invoice), /canceled/);
  assert.equal((await svc.reconcile(w.id)).state, "declined");
  await svc.begin(wq.quoteId, "lightning", "w2");

  // Unpaid until the invoice expires: open, then declined, then a new attempt.
  const tq = await quote();
  const timed = (await svc.begin(tq.quoteId, "lightning", "t1")).attempt;
  await svc.initiate(timed.id);
  const tch = (await ln.challenge(timed.startKey))!;
  assert.equal((await svc.reconcile(timed.id)).state, "pending");
  skew = tch.expiresAtMs - realNow.call(Date) + 1000;
  assert.throws(() => node.pay(tch.invoice), /expired/);
  assert.equal(await ln.challenge(timed.startKey), null);
  assert.equal((await svc.reconcile(timed.id)).state, "declined");
  assert.equal((await svc.initiate((await svc.begin(tq.quoteId, "lightning", "t2")).attempt.id)).state, "pending");
});

test("Lightning Address bounds both response streams before decoding JSON", async (t) => {
  const host = simulatedLightningNode();
  const metadata = JSON.stringify([["text/plain", "Parking é🙂"]]);
  const pay = {
    tag: "payRequest",
    callback: "https://pay.host.example/cb/host7",
    minSendable: 1000,
    maxSendable: 100000000000,
    metadata,
  };
  const { ln, quote } = await setup(t, {
    node: undefined,
    payees: {
      "host-7-ln": { kind: "address", address: "host7@pay.host.example", pubkey: host.pubkey },
    },
  });
  const limit = 64 * 1024;
  const cases = [
    { name: "below limit", bytes: 1024, chunkSize: 127, pending: true },
    { name: "UTF-8 BOM", bytes: 1024, chunkSize: 127, pending: true, bom: true },
    { name: "exact limit with split UTF-8", bytes: limit, chunkSize: 1, pending: true },
    { name: "one byte over in one chunk", bytes: limit + 1, chunkSize: limit + 1 },
    { name: "over limit despite Content-Length", bytes: limit + 8192, chunkSize: 4096, declaredLength: true },
    { name: "UTF-8 bytes exceed limit, not character count", unicode: true, chunkSize: 4096 },
    { name: "cancel failure still refuses response", bytes: limit + 8192, chunkSize: 4096, cancelFails: true },
  ];
  for (const stage of ["metadata", "invoice"]) {
    for (const c of cases) {
      await t.test(`${stage}: ${c.name}`, async () => {
        let canceled = false;
        let reads = 0;
        let calls = 0;
        let streamed: Response | undefined;
        let expectedReads = 0;
        t.mock.method(globalThis, "fetch", async (input: URL) => {
          calls++;
          const url = new URL(input);
          const isMetadata = url.pathname.startsWith("/.well-known/");
          const body = isMetadata ? pay : {
            pr: host.hostInvoice({
              amountMsat: BigInt(url.searchParams.get("amount")!),
              expirySec: 600,
              descriptionHash: createHash("sha256").update(metadata).digest(),
            }),
          };
          if ((stage === "metadata") !== isMetadata) return Response.json(body);
          const json = (c.bom ? "\uFEFF" : "") + JSON.stringify({
            ...body, padding: c.unicode ? "é".repeat(33000) : "é🙂",
          });
          const bytes = Buffer.from(json + " ".repeat(c.bytes ? c.bytes - Buffer.byteLength(json) : 0));
          if (c.bytes) assert.equal(bytes.length, c.bytes);
          if (c.unicode) {
            assert.ok(json.length <= limit);
            assert.ok(bytes.length > limit);
          }
          // No prefetch: cancellation must stop reads at the first crossing chunk,
          // rather than consume the rest of the body and check afterward.
          expectedReads = Math.floor(limit / c.chunkSize) + 1;
          let offset = 0;
          streamed = new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              reads++;
              if (offset === bytes.length) {
                controller.close();
                return;
              }
              const end = Math.min(offset + c.chunkSize, bytes.length);
              controller.enqueue(bytes.subarray(offset, end));
              offset = end;
            },
            cancel() {
              canceled = true;
              if (c.cancelFails) throw new Error("cancel failed");
            },
          }, { highWaterMark: 0 }), {
            // A misleading declared length must not bypass the streaming limit.
            headers: c.declaredLength ? { "Content-Length": "1" } : {},
          });
          return streamed;
        });
        const q = await quote();
        const key = `${stage}-${c.name}`.replace(/[^a-zA-Z0-9-]/g, "-");
        const result = await ln.actions.initiate!(q, key);
        assert.equal(result.status, c.pending ? "pending" : "unavailable");
        assert.equal(canceled, !c.pending);
        assert.equal(streamed!.body!.locked, false);
        assert.equal(calls, stage === "metadata" && !c.pending ? 1 : 2);
        if (c.pending) {
          assert.ok(await ln.challenge(key));
        } else {
          assert.equal(reads, expectedReads);
          assert.equal(await ln.challenge(key), null);
        }
      });
    }
  }
});

test("Lightning Address payee: pinned key, metadata hash, same-host callback, D3 on a missing proof", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const host = simulatedLightningNode();
  const metadata = JSON.stringify([["text/plain", "Parking at host 7"]]);
  let serve: { callback?: string; key?: SimulatedNode; metadata?: string } = {};
  const seen: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    seen.push(init);
    const url = new URL(input);
    if (url.pathname === "/.well-known/lnurlp/host7")
      return Response.json({
        tag: "payRequest",
        callback: serve.callback ?? "https://pay.host.example/cb/host7",
        minSendable: 1000,
        maxSendable: 100000000000,
        metadata,
      });
    if (url.pathname === "/cb/host7") {
      const msat = BigInt(url.searchParams.get("amount")!);
      const signer = serve.key ?? host;
      return Response.json({
        pr: signer.hostInvoice({
          amountMsat: msat,
          expirySec: 600,
          descriptionHash: createHash("sha256").update(serve.metadata ?? metadata).digest(),
        }),
      });
    }
    return new Response("not found", { status: 404 });
  });
  const { ln, svc, quote } = await setup(
    t,
    {
      node: undefined,
      payees: {
        "host-7-ln": { kind: "address", address: "host7@pay.host.example", pubkey: host.pubkey },
      },
    },
  );
  const q = await quote();
  const a = (await svc.begin(q.quoteId, "lightning", "a1")).attempt;
  assert.equal((await svc.initiate(a.id)).state, "pending");
  assert.ok(seen.every((i) => i.redirect === "error" && i.credentials === "omit"));
  const ch = (await ln.challenge(a.startKey))!;
  const proof = ch.token + ":" + host.pay(ch.invoice);
  const first = await svc.verify(a.id, proof);
  assert.equal(first.state, "settled");
  assert.ok(first.receipt!.settledAtMs <= Date.now());

  // Untrusted answers make no invoice.
  for (const [name, change] of [
    ["callback", { callback: "https://evil.example/cb/host7" }],
    ["signer", { key: simulatedLightningNode() }],
    ["metadata", { metadata: "[]" }],
  ] as const) {
    serve = change;
    const bq = await quote();
    const b = (await svc.begin(bq.quoteId, "lightning", "b-" + name)).attempt;
    assert.notEqual((await svc.initiate(b.id)).state, "pending", name);
    assert.equal(await ln.challenge(b.startKey), null, name);
  }
  serve = {};

  // The payer pays the host but never sends the preimage (D3).
  const dq = await quote();
  const d = (await svc.begin(dq.quoteId, "lightning", "d1")).attempt;
  await svc.initiate(d.id);
  const dch = (await ln.challenge(d.startKey))!;
  const kept = host.pay(dch.invoice);
  assert.deepEqual(await ln.withdraw(d.startKey), { state: "wait", expiresAtMs: dch.expiresAtMs });
  assert.equal((await svc.reconcile(d.id)).state, "pending");
  skew = dch.expiresAtMs - realNow.call(Date) + 1000;
  assert.equal((await svc.reconcile(d.id)).state, "declined");
  // The attempt stays unpaid; support can still confirm the payer's preimage.
  assert.equal((await svc.verify(d.id, dch.token + ":" + kept)).state, "declined");
  assert.equal(await svc.receipt(dq.quoteId), null);
  const evidence = await ln.checkProof(dq, dch.token + ":" + kept);
  assert.ok(evidence.ok && evidence.record.paymentHash === decodeInvoice(dch.invoice).paymentHash);
});

test("a restarted worker shares invoices through the file book", async (t) => {
  const node = simulatedLightningNode();
  const { quote, dir } = await setup(t, {}, node);
  const bookDir = join(dir, "book");
  const opts = {
    network: "regtest" as const,
    secret: SECRET,
    payees: { "host-7-ln": { kind: "node" as const } },
    rate: freshRate(),
    node,
  };
  const before = lightningAdapter({ ...opts, book: fileInvoiceBook(bookDir) });
  const after = lightningAdapter({ ...opts, book: fileInvoiceBook(bookDir) });
  const q = await quote();
  assert.equal((await before.actions.initiate!(q, "mgk_restart")).status, "pending");
  const c1 = (await before.challenge("mgk_restart"))!;
  const c2 = (await after.challenge("mgk_restart"))!;
  assert.deepEqual(c2, c1);
  const preimage = node.pay(c1.invoice);
  const s1 = await after.actions.verify!(q, c1.token + ":" + preimage);
  const s2 = await before.actions.verify!(q, c1.token + ":" + preimage);
  assert.equal(s1.status, "settled");
  assert.deepEqual(s2, s1);
  assert.deepEqual(await after.actions.lookup!(q, "mgk_voided"), { status: "declined" });
  assert.deepEqual(await before.actions.initiate!(q, "mgk_voided"), { status: "declined" });
});

// Vercel Agent Review on PR #22.
test("a start that loses a race at another rate keeps the attempt pending; a refused invoice is cancelled", async (t) => {
  const real = simulatedLightningNode();
  let cents = 654321000;
  const inner = memoryInvoiceBook();
  let stale = false;
  const book: InvoiceBook = {
    ...inner,
    // The second start read the book before the first one stored its invoice.
    get: async (k) => {
      if (stale) {
        stale = false;
        return null;
      }
      return inner.get(k);
    },
  };
  const { ln, quote } = await setup(
    t,
    { book, rate: async () => ({ source: "fixed-test-rate", centsPerBtc: cents, atMs: Date.now() }) },
    real,
  );
  const q = await quote();
  assert.deepEqual(await ln.actions.initiate!(q, "mgk_two"), { status: "pending" });
  const first = (await ln.challenge("mgk_two"))!;
  cents *= 2; // about 420 sats instead of 841
  stale = true;
  // The node hands back the first invoice (same hash, first rate's amount).
  assert.deepEqual(await ln.actions.initiate!(q, "mgk_two"), { status: "pending" });
  assert.equal(real.invoices(), 1);
  const again = (await ln.challenge("mgk_two"))!;
  assert.equal(again.invoice, first.invoice);
  assert.equal((await real.lookupInvoice(first.paymentHash))?.state, "open");

  // With no competing start, an invoice that fails the checks is cancelled
  // at the node before the attempt is refused.
  const node: LightningNode = {
    network: "regtest",
    pubkey: real.pubkey,
    addInvoice: async (i) => {
      await real.addInvoice(i);
      return {
        bolt11: encodeInvoice(
          {
            network: "regtest",
            amountMsat: i.amountMsat - 1000n,
            timestampSec: Math.floor(Date.now() / 1000),
            expirySec: i.expirySec,
            paymentHash: sha(i.preimage),
            descriptionHash: i.descriptionHash.toString("hex"),
            payee: real.pubkey,
          },
          real.privateKey,
        ),
      };
    },
    lookupInvoice: (h) => real.lookupInvoice(h),
    cancelInvoice: (h) => real.cancelInvoice(h),
  };
  const bad = await setup(t, {}, node);
  const bq = await bad.quote();
  assert.deepEqual(await bad.ln.actions.initiate!(bq, "mgk_bad"), { status: "rejected" });
  const crypto = await import("node:crypto");
  const hash = sha(
    crypto
      .createHmac(
        "sha256",
        crypto.createHmac("sha256", SECRET).update("minutegate-ln|preimage").digest(),
      )
      .update("mgk_bad")
      .digest(),
  );
  assert.equal((await real.lookupInvoice(hash))?.state, "canceled");

  // A lookup that voids the key while a failing start waits: declined, and
  // the invoice the start made is cancelled.
  let release!: () => void;
  const gate = new Promise<void>((ok) => (release = ok));
  const slow: LightningNode = {
    ...node,
    addInvoice: async (i) => {
      const r = await node.addInvoice(i);
      await gate;
      return r;
    },
  };
  const late = await setup(t, {}, slow);
  const vq = await late.quote();
  const start = late.ln.actions.initiate!(vq, "mgk_void");
  await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual(await late.ln.actions.lookup!(vq, "mgk_void"), { status: "declined" });
  release();
  assert.deepEqual(await start, { status: "declined" });
  const vhash = sha(
    crypto
      .createHmac(
        "sha256",
        crypto.createHmac("sha256", SECRET).update("minutegate-ln|preimage").digest(),
      )
      .update("mgk_void")
      .digest(),
  );
  assert.equal((await real.lookupInvoice(vhash))?.state, "canceled");

  // A node error with no competing start leaves the outcome unknown.
  const down: LightningNode = {
    ...node,
    addInvoice: async () => {
      throw new Error("node down");
    },
  };
  const off = await setup(t, {}, down);
  const oq = await off.quote();
  assert.deepEqual(await off.ln.actions.initiate!(oq, "mgk_down"), { status: "unavailable" });
});

test("Lightning Address: a lost verify answer still settles on reconcile; another attempt's proof never settles this one", async (t) => {
  let skew = 0;
  t.mock.method(Date, "now", () => realNow.call(Date) + skew);
  const host = simulatedLightningNode();
  const metadata = JSON.stringify([["text/plain", "Parking at host 7"]]);
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    const url = new URL(input);
    if (url.pathname === "/.well-known/lnurlp/host7")
      return Response.json({
        tag: "payRequest",
        callback: "https://pay.host.example/cb/host7",
        minSendable: 1000,
        maxSendable: 100000000000,
        metadata,
      });
    if (url.pathname === "/cb/host7")
      return Response.json({
        pr: host.hostInvoice({
          amountMsat: BigInt(url.searchParams.get("amount")!),
          expirySec: 600,
          descriptionHash: createHash("sha256").update(metadata).digest(),
        }),
      });
    return new Response("not found", { status: 404 });
  });
  const { ln, svc, quote } = await setup(t, {
    node: undefined,
    payees: {
      "host-7-ln": { kind: "address", address: "host7@pay.host.example", pubkey: host.pubkey },
    },
  });

  // The adapter saw a valid preimage, but the answer never reached the store.
  const lq = await quote();
  const lost = (await svc.begin(lq.quoteId, "lightning", "lost-1")).attempt;
  await svc.initiate(lost.id);
  const lch = (await ln.challenge(lost.startKey))!;
  const lproof = lch.token + ":" + host.pay(lch.invoice);
  assert.equal((await ln.actions.verify!(lq, lproof)).status, "settled");
  assert.equal(await svc.receipt(lq.quoteId), null);
  skew = lch.expiresAtMs - realNow.call(Date) + 1000;
  const found = await svc.reconcile(lost.id);
  assert.equal(found.state, "settled");
  assert.equal(found.receipt!.transactionId, decodeInvoice(lch.invoice).paymentHash);
  assert.ok(found.receipt!.settledAtMs < lch.expiresAtMs);
  skew = 0;

  // Attempt A is declined (no preimage by expiry); attempt B opens on the
  // same quote. A's delayed proof sent against B leaves B open and unpaid.
  const q = await quote(60 * 60000);
  const a = (await svc.begin(q.quoteId, "lightning", "old-1")).attempt;
  await svc.initiate(a.id);
  const ach = (await ln.challenge(a.startKey))!;
  const aPreimage = host.pay(ach.invoice);
  skew = ach.expiresAtMs - realNow.call(Date) + 1000;
  assert.equal((await svc.reconcile(a.id)).state, "declined");
  const b = (await svc.begin(q.quoteId, "lightning", "new-1")).attempt;
  assert.equal((await svc.initiate(b.id)).state, "pending");
  const late = await svc.verify(b.id, ach.token + ":" + aPreimage);
  assert.equal(late.state, "pending");
  assert.equal(late.receipt, null);
  assert.equal(await svc.receipt(q.quoteId), null);
  assert.ok(await ln.challenge(b.startKey));
  // B's own proof still settles B.
  const bch = (await ln.challenge(b.startKey))!;
  const own = await svc.verify(b.id, bch.token + ":" + host.pay(bch.invoice));
  assert.equal(own.state, "settled");
  assert.equal(own.receipt!.transactionId, decodeInvoice(bch.invoice).paymentHash);
});

test("both invoice books remember when a preimage was first seen", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mg-ln-paid-"));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const [name, make] of [
    ["memory", () => memoryInvoiceBook()],
    ["file", () => fileInvoiceBook(join(dir, "book"))],
  ] as const) {
    const book = make();
    assert.equal(await book.paidAt("mgk_p"), null, name);
    assert.equal(await book.paid("mgk_p", 1000), 1000, name);
    assert.equal(await book.paid("mgk_p", 2000), 1000, name);
    assert.equal(await book.paidAt("mgk_p"), 1000, name);
  }
  // A second process sees the same answer.
  assert.equal(await fileInvoiceBook(join(dir, "book")).paidAt("mgk_p"), 1000);
});
