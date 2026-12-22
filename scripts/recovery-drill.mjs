// MG-44 restart recovery drill. Runs the SDK through its package exports
// (this repository's build, or an installed archive) against a deterministic
// file-backed provider, with two independent billers and real worker crashes.
//
//   node scripts/recovery-drill.mjs [--engine sqlite|postgres]
//
// PostgreSQL needs MG_TEST_POSTGRES pointing at a disposable database; the
// drill creates and drops its own randomly named schema. Output is redacted:
// no quote IDs, start keys, proofs or transaction IDs. Every receipt here is
// simulated settlement evidence, never a live booking.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { merchantService } from "minutegate/server";
import { Registry } from "minutegate/adapters";
import { ledgerProvider, readLedger } from "minutegate/testing";

const self = fileURLToPath(import.meta.url);
const BILLERS = {
  // The shared $55 parking quote and a distinct API-access quote.
  parking: { billerId: "parking-test", amountMinor: 5500, payee: "host-7-sim" },
  api: { billerId: "api-test", amountMinor: 125, payee: "api-test-wallet" },
};
const METHODS = ["sim", "alt"];

// Per docs/sdk-0.2.md, migrations run once on the coordinator; workers open
// PostgreSQL with migrate:false so DDL never races live transactions.
async function openStore(ctx, migrate = true) {
  if (ctx.engine === "postgres") {
    const { Pool } = await import("pg");
    const pool = new Pool({
      connectionString: ctx.postgres,
      options: "-c search_path=" + ctx.schema,
    });
    const { postgresStore } = await import("minutegate/stores/postgres");
    const store = await postgresStore(pool, { migrate });
    return { store, close: () => pool.end() };
  }
  const { sqliteStore } = await import("minutegate/stores/sqlite");
  const store = await sqliteStore(ctx.sqlite);
  return { store, close: async () => store.close() };
}
async function service(ctx, biller, store, hooks = {}) {
  const b = BILLERS[biller];
  const registry = new Registry(
    METHODS.map((method) =>
      ledgerProvider({ method, file: ctx.ledger, ...hooks }),
    ),
  );
  return merchantService(
    async () => ({
      billerId: b.billerId,
      environment: "demo",
      retryBase: "https://" + biller + ".example/checkouts/",
      destinations: METHODS.map((method) => ({
        method,
        payeeRef: b.payee + "-" + method,
        network: "loopback",
        asset: "USD",
        conversion: "identity",
      })),
    }),
    store,
    registry,
    1000,
    { providerTimeoutMs: 2000, maxAttempts: 10 },
  );
}
// Terms must be identical on every retry, so the deadline is fixed per drill.
let deadline = Date.now() + 600000;
const terms = (biller, resourceId, expiresAtMs = deadline) => ({
  resourceId,
  currency: "USD",
  amountMinor: BILLERS[biller].amountMinor,
  expiresAtMs,
});

// One worker process: approve and pay a resource, optionally crashing.
async function worker(ctx) {
  deadline = ctx.deadline;
  // The connection string comes from the environment, never from argv.
  ctx.postgres = process.env.MG_TEST_POSTGRES;
  const crash = () => process.exit(137);
  const { store, close } = await openStore(ctx, false);
  const svc = await service(ctx, ctx.biller, store, {
    behaviour: () => ctx.mode ?? "settle",
    afterCharge: ctx.crash === "after-provider" ? crash : undefined,
  });
  const q = await svc.issue(terms(ctx.biller, ctx.resource), ctx.resource);
  const { attempt, receipt } = await svc.begin(q.quoteId, "sim", ctx.resource + ":" + ctx.key);
  if (!receipt) {
    if (ctx.crash === "before-provider") crash();
    await svc.initiate(attempt.id);
    if (ctx.crash === "after-record") crash();
  }
  await close();
}
function runWorker(ctx) {
  return new Promise((resolve, reject) => {
    const { postgres: _secret, ...args } = ctx;
    const child = spawn(process.execPath, [self, "--worker", JSON.stringify(args)], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
  });
}

// The merchant's retry path after a restart: same approval key, then
// reconcile anything still open. Returns the receipt, if any.
async function recover(svc, biller, resource, key) {
  const q = await svc.issue(terms(biller, resource), resource);
  let { attempt, receipt } = await svc.begin(q.quoteId, "sim", resource + ":" + key);
  if (!receipt) receipt = (await svc.reconcile(attempt.id)).receipt;
  return { q, attempt, receipt };
}

let unexplained = -1;
async function drill(engine) {
  const dir = mkdtempSync(join(tmpdir(), "mg-drill-"));
  const ctx = {
    engine,
    sqlite: join(dir, "merchant.sqlite"),
    ledger: join(dir, "provider.jsonl"),
    postgres: process.env.MG_TEST_POSTGRES,
    schema: "mg_drill_" + randomUUID().replaceAll("-", ""),
    deadline,
  };
  let admin;
  if (engine === "postgres") {
    assert.ok(ctx.postgres, "Set MG_TEST_POSTGRES to a disposable database");
    const { Pool } = await import("pg");
    admin = new Pool({ connectionString: ctx.postgres });
    await admin.query("CREATE SCHEMA " + ctx.schema);
  }
  const results = [];
  const deliveries = new Map();
  // A fake delivery consumer: one effect per resource, however often called.
  const deliver = (biller, resource, receipt) => {
    const k = biller + "/" + resource;
    if (!deliveries.has(k)) deliveries.set(k, receipt.id);
    assert.equal(deliveries.get(k), receipt.id);
  };
  const charges = (biller, resource) =>
    readLedger(ctx.ledger).filter(
      (e) =>
        e.kind === "charge" &&
        e.billerId === BILLERS[biller].billerId &&
        e.resourceId === resource,
    ).length;
  const { store, close } = await openStore(ctx);
  try {
    const svc = {};
    for (const b of Object.keys(BILLERS)) svc[b] = await service(ctx, b, store);
    const check = async (scenario, biller, resource, expected) => {
      const q = await svc[biller].issue(terms(biller, resource), resource);
      const receipt = await svc[biller].receipt(q.quoteId);
      const n = charges(biller, resource);
      assert.equal(n, expected, scenario + " collections");
      assert.equal(!!receipt, expected === 1, scenario + " receipt");
      if (receipt) deliver(biller, resource, receipt);
      results.push({
        engine,
        biller,
        scenario,
        collections: n,
        receipts: receipt ? 1 : 0,
        deliveries: receipt ? 1 : 0,
        result: "pass",
      });
    };
    for (const biller of Object.keys(BILLERS)) {
      // 1. Crash after the claim, before any provider call.
      let r = biller + "-crash-before";
      assert.equal(await runWorker({ ...ctx, biller, resource: r, key: "k1", crash: "before-provider" }), 137);
      let rec = await recover(svc[biller], biller, r, "k1");
      assert.equal(rec.receipt, null);
      assert.equal((await svc[biller].attempt(rec.attempt.id)).state, "declined");
      // The provider voided the key, so the merchant asks the payer again.
      const fresh = await svc[biller].begin(rec.q.quoteId, "sim", r + ":k2");
      await svc[biller].initiate(fresh.attempt.id);
      await check("crash before provider call, then pay again", biller, r, 1);

      // 2. Crash after provider success, before the result is recorded.
      r = biller + "-crash-after-provider";
      assert.equal(await runWorker({ ...ctx, biller, resource: r, key: "k1", crash: "after-provider" }), 137);
      rec = await recover(svc[biller], biller, r, "k1");
      assert.ok(rec.receipt);
      await check("crash after provider success", biller, r, 1);

      // 3. Crash after the receipt is recorded.
      r = biller + "-crash-after-record";
      assert.equal(await runWorker({ ...ctx, biller, resource: r, key: "k1", crash: "after-record" }), 137);
      rec = await recover(svc[biller], biller, r, "k1");
      assert.ok(rec.receipt);
      await check("crash after receipt recorded", biller, r, 1);

      // 4. Lost response: the provider charges, the answer never arrives.
      r = biller + "-lost-response";
      const lossy = await service(ctx, biller, store, { behaviour: () => "lose-response" });
      const lq = await lossy.issue(terms(biller, r), r);
      const lost = await lossy.begin(lq.quoteId, "sim", r + ":k1");
      assert.equal((await lossy.initiate(lost.attempt.id)).state, "unavailable");
      await assert.rejects(svc[biller].begin(lq.quoteId, "alt", r + ":k2"), /unresolved/);
      rec = await recover(svc[biller], biller, r, "k1");
      assert.ok(rec.receipt);
      await check("lost provider response", biller, r, 1);

      // 5. Duplicate: two workers race the same approval.
      r = biller + "-duplicate";
      const codes = await Promise.all([
        runWorker({ ...ctx, biller, resource: r, key: "k1" }),
        runWorker({ ...ctx, biller, resource: r, key: "k1" }),
      ]);
      assert.deepEqual(codes, [0, 0]);
      await check("two workers, same approval", biller, r, 1);

      // 6. Pending, then a restarted worker completes the same attempt.
      r = biller + "-pending";
      assert.equal(await runWorker({ ...ctx, biller, resource: r, key: "k1", mode: "pending" }), 0);
      const pq = await svc[biller].issue(terms(biller, r), r);
      const pend = await svc[biller].begin(pq.quoteId, "sim", r + ":k1");
      assert.equal(pend.attempt.state, "pending");
      assert.equal(await runWorker({ ...ctx, biller, resource: r, key: "k1" }), 0);
      await check("pending, then completed after restart", biller, r, 1);

      // 7. Expired before payment: no attempt, no collection.
      r = biller + "-expired";
      const eq = await svc[biller].issue(terms(biller, r, Date.now() + 300), r);
      await new Promise((ok) => setTimeout(ok, 400));
      await assert.rejects(svc[biller].begin(eq.quoteId, "sim", r + ":k1"), /Expired/);
      results.push({ engine, biller, scenario: "expired before payment", collections: charges(biller, r), receipts: 0, deliveries: 0, result: "pass" });
      assert.equal(charges(biller, r), 0);
    }
    // 8. Isolation: one biller cannot see or settle the other's records.
    const pq = await svc.parking.issue(terms("parking", "parking-duplicate"), "parking-duplicate");
    const paid = await svc.parking.receipt(pq.quoteId);
    assert.equal(await svc.api.get(pq.quoteId), null);
    assert.equal(await svc.api.receipt(pq.quoteId), null);
    assert.equal(await svc.api.attempt(paid.id), null);
    await assert.rejects(svc.api.reconcile(paid.id), /Unknown attempt/);
    await assert.rejects(svc.api.begin(pq.quoteId, "sim", "k9"), /Unknown quote/);
    results.push({ engine, biller: "both", scenario: "cross-merchant isolation", collections: 0, receipts: 0, deliveries: 0, result: "pass" });
    // Every collection in the ledger is explained by exactly one receipt.
    const total = readLedger(ctx.ledger).filter((e) => e.kind === "charge").length;
    unexplained = total - deliveries.size;
    assert.equal(unexplained, 0);
  } finally {
    await close();
    if (admin) {
      await admin.query("DROP SCHEMA " + ctx.schema + " CASCADE");
      await admin.end();
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

const args = process.argv.slice(2);
if (args[0] === "--worker") {
  await worker(JSON.parse(args[1]));
} else {
  const i = args.indexOf("--engine");
  const engine = i >= 0 ? args[i + 1] : "sqlite";
  assert.ok(["sqlite", "postgres"].includes(engine), "Unknown engine");
  const results = await drill(engine);
  for (const row of results) console.log(JSON.stringify(row));
  console.log(
    JSON.stringify({
      engine,
      scenarios: results.length,
      collections: results.reduce((n, r) => n + r.collections, 0),
      receipts: results.reduce((n, r) => n + r.receipts, 0),
      unexplained,
      note: "simulated provider; receipts are settlement evidence, not bookings",
    }),
  );
}
