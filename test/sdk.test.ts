import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { readQuote, type Quote } from "../src/sdk/core.js";
import { approve, inspect } from "../src/sdk/client.js";
import { Registry, type Adapter } from "../src/sdk/adapters.js";
const read = (name: string) =>
  JSON.parse(readFileSync("contracts/" + name + ".json", "utf8"));
const { parking, api, invalid } = read("fixtures");
const q = readQuote({ ...parking, expiresAtMs: Date.now() + 60000 });
const policy = {
  origin: "https://parking.example",
  environment: q.environment,
  billerId: q.billerId,
  networks: ["base-test", "regtest"],
};
test("J1 contract fixtures validate across merchants", () => {
  const ajv = new Ajv();
  const validate = ajv.compile(read("quote.schema"));
  const terms = ajv.compile(read("terms.schema"));
  for (const row of [parking, api]) {
    assert.ok(validate(row));
    assert.deepEqual(readQuote(row), row);
    const { amountMinor, currency, resourceId, expiresAtMs } = row as Quote;
    assert.ok(terms({ amountMinor, currency, resourceId, expiresAtMs }));
  }
  for (const row of invalid) {
    assert.equal(validate(row), false);
    assert.throws(() => readQuote(row));
  }
});
test("approval pins terms and retry origin, blocks redirects and preserves attempt key", async (t) => {
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, q.retryUrl);
    assert.equal(init.redirect, "error");
    calls.push(init);
    return new Response(null, { status: 200 });
  });
  for (const bad of [
    { ...q, retryUrl: "https://foreign.example/pay" },
    { ...q, version: "1" },
    { ...q, offers: [{ ...q.offers[0], network: "mainnet" }] },
    { ...q, expiresAtMs: 1 },
  ])
    assert.throws(() => inspect(bad, policy));
  await assert.rejects(approve(q, "absent", policy, "id", async () => true));
  await assert.rejects(approve(q, "usdc", policy, "id", async () => false));
  for (const method of ["lightning", "usdc"]) {
    const retry = await approve(q, method, policy, "key", async () => true);
    const proof =
      method === "usdc"
        ? Buffer.from(
            JSON.stringify({
              signature: "f".repeat(130),
              payload: "a".repeat(740),
            }),
          ).toString("base64")
        : Buffer.from("x".repeat(480)).toString("base64") +
          ":" +
          "a".repeat(64);
    assert.equal(proof.length, method === "usdc" ? 1200 : 705);
    for (const change of [
      { amountMinor: 9000 },
      { resourceId: "changed" },
      { offers: q.offers.map((o) => ({ ...o, payeeRef: "new" })) },
    ])
      await assert.rejects(
        retry({ ...q, ...change }, proof, "grant"),
        /approval/,
      );
    await assert.rejects(
      retry(q, "a".repeat(method === "usdc" ? 8193 : 2049), "grant"),
    );
    await retry(q, proof, "grant");
    await retry(q, proof, "grant");
  }
  assert.equal(calls.length, 4);
  for (const c of calls)
    assert.equal(new Headers(c.headers).get("Idempotency-Key"), "key");
});
test("adapter conformance: offered methods, verified account, replay and explicit unsupported results", async () => {
  const adapter: Adapter = {
    method: "lightning",
    actions: {
      verify: async (q, ref) => {
        if (ref === "timeout") throw Error();
        if (ref === "pending" || ref === "declined") return { status: ref };
        return {
          status: "settled",
          quoteId: q.quoteId,
          payeeRef: ref === "wrong" ? "other" : q.offers[0].payeeRef,
          amountMinor: q.amountMinor,
          currency: "USD",
          transactionId: "tx",
          settledAtMs: 100,
        };
      },
    },
  };
  const r = new Registry([adapter]);
  const verify = (proof: string) => r.run("verify", q, "lightning", proof);
  for (const [proof, status] of [
    ["timeout", "unavailable"],
    ["pending", "pending"],
    ["declined", "declined"],
    ["wrong", "rejected"],
    ["valid", "settled"],
  ])
    assert.equal((await verify(proof)).status, status);
  assert.deepEqual(await verify("valid"), await verify("valid"));
  await assert.rejects(r.run("capture", q, "not-offered", "id"));
  assert.deepEqual(await r.run("refund", q, "lightning", "id"), {
    status: "unsupported",
  });
});
test("Registry is refused when NODE_ENV names production, ignoring case and space", () => {
  const adapter: Adapter = {
    method: "lightning",
    actions: { verify: async () => ({ status: "pending" }) },
  };
  const saved = process.env.NODE_ENV;
  try {
    for (const value of ["Production", " production ", "PRODUCTION"]) {
      process.env.NODE_ENV = value;
      assert.throws(() => new Registry([adapter]), /Test providers disabled in production/);
    }
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
});
