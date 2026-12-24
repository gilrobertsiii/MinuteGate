import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { Pool } from "pg";
import { sqliteStore } from "../src/sdk/sqlite.js";
import { postgresStore } from "../src/sdk/postgres.js";
import { tenantKey, type Store } from "../src/sdk/store.js";
import { Registry, type Result } from "../src/sdk/adapters.js";
import { merchantService } from "../src/sdk/server.js";
import type { Quote } from "../src/sdk/core.js";

// MG-41: durable attempts, one provider start key per logical attempt,
// scoped transaction uniqueness, timeouts that block and conflict evidence.
const postgres = process.env.MG_TEST_POSTGRES;
type Behaviour = (q: Quote, ref: string) => Promise<Result>;
const settled =
  (transactionId: string, method = "card"): Behaviour =>
  async (q) => ({
    status: "settled",
    quoteId: q.quoteId,
    payeeRef: q.offers.find((o) => o.method === method)!.payeeRef,
    amountMinor: q.amountMinor,
    currency: "USD",
    transactionId,
    settledAtMs: Date.now() - 1,
  });

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    engine + " attempt claims, transaction scope, timeouts and conflicts",
    {
      // A lock held across a provider call would deadlock step 2.
      timeout: 30000,
      skip:
        engine === "postgres" && !postgres
          ? "Set MG_TEST_POSTGRES to a disposable database"
          : false,
    },
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "mg-attempt-"));
      const path = join(dir, "merchant.sqlite");
      const schema = "mg_" + randomUUID().replaceAll("-", "");
      const sql = new Database(path);
      const admin = new Pool({ connectionString: postgres });
      const pool = new Pool({
        connectionString: postgres,
        options: "-c search_path=" + schema,
      });
      const handles: Array<{ close(): void }> = [];
      t.after(async () => {
        handles.forEach((h) => h.close());
        sql.close();
        rmSync(dir, { recursive: true });
        await pool.end();
        if (engine === "postgres")
          await admin.query("DROP SCHEMA " + schema + " CASCADE");
        await admin.end();
      });
      if (engine === "postgres") await admin.query("CREATE SCHEMA " + schema);
      async function open(): Promise<Store> {
        if (engine === "postgres") return postgresStore(pool);
        const store = await sqliteStore(path);
        handles.push(store);
        return store;
      }
      async function count(table: string, tenant: string, quoteId: string) {
        const statement =
          "SELECT COUNT(*) AS n FROM " + table + " WHERE tenant=? AND quote_id=?";
        if (engine === "postgres")
          return Number(
            (
              await pool.query(statement.replace("?", "$1").replace("?", "$2"), [
                tenant,
                quoteId,
              ])
            ).rows[0].n,
          );
        return Number(
          (sql.prepare(statement).get(tenant, quoteId) as { n: number }).n,
        );
      }

      async function rawInsert(statement: string, params: string[]) {
        if (engine === "postgres") {
          let i = 0;
          await pool.query(statement.replace(/\?/g, () => "$" + ++i), params);
        } else sql.prepare(statement).run(...params);
      }
      // Each method's behaviour is switched per step; calls are counted.
      const behaviour: Record<string, Behaviour> = {};
      const calls: Record<string, string[]> = { card: [], wallet: [] };
      const adapter = (method: string) => ({
        method,
        actions: {
          verify: async (q: Quote, ref: string) => {
            calls[method].push("verify:" + ref);
            return behaviour[method](q, ref);
          },
          lookup: async (q: Quote, ref: string) => {
            calls[method].push("lookup:" + ref);
            return behaviour[method](q, ref);
          },
          initiate: async (q: Quote, ref: string) => {
            calls[method].push("initiate:" + ref);
            return { status: "pending" as const };
          },
        },
      });
      const registry = new Registry([adapter("card"), adapter("wallet")]);
      const destinations = ["card", "wallet"].map((method) => ({
        method,
        payeeRef: "acct_" + method,
        network: "test",
        asset: "USD",
        conversion: "identity",
      }));
      const connect = (
        s: Store,
        billerId = "first",
        environment: "demo" | "test" = "demo",
      ) =>
        merchantService(
          async () => ({
            billerId,
            environment,
            retryBase: "https://example.org/checkout/",
            destinations,
          }),
          s,
          registry,
          50,
          { providerTimeoutMs: 200, maxAttempts: 5 },
        );
      const a = await open(),
        b = await open();
      const first = await connect(a),
        worker = await connect(b);
      const tenant = tenantKey("first", "demo");
      const terms = (resourceId: string) => ({
        resourceId,
        currency: "USD" as const,
        amountMinor: 5500,
        expiresAtMs: Date.now() + 120000,
      });

      // 1. Two workers racing the same request get one attempt and start key.
      const q = await first.issue(terms("race"), "race");
      const [x, y] = await Promise.all([
        first.begin(q.quoteId, "card", "approve-1"),
        worker.begin(q.quoteId, "card", "approve-1"),
      ]);
      assert.equal(x.attempt.id, y.attempt.id);
      assert.equal(x.attempt.startKey, y.attempt.startKey);
      assert.equal(x.attempt.state, "started");
      assert.equal(await count("mg_attempts", tenant, q.quoteId), 1);
      // The partial unique index refuses a second open attempt on its own,
      // even if application checks were bypassed (QA 18266).
      await assert.rejects(
        rawInsert(
          "INSERT INTO mg_attempts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
          [tenant, "mga_direct", q.quoteId, "pending", "{}", "1"],
        ),
      );
      await assert.rejects(
        first.begin(q.quoteId, "wallet", "approve-1"),
        /Request key conflict/,
      );
      // A second key, even for another method, waits behind the open attempt.
      const raced = await Promise.allSettled([
        first.begin(q.quoteId, "wallet", "approve-2"),
        worker.begin(q.quoteId, "card", "approve-3"),
      ]);
      assert.ok(raced.every((r) => r.status === "rejected"));
      assert.equal(await count("mg_attempts", tenant, q.quoteId), 1);
      // initiate hands the provider the same start key every time.
      await first.initiate(x.attempt.id);
      await worker.initiate(x.attempt.id);
      assert.deepEqual(calls.card, [
        "initiate:" + x.attempt.startKey,
        "initiate:" + x.attempt.startKey,
      ]);

      // 2. No database lock is held across the provider call: the provider
      // itself reaches the same tenant's store while its call is in flight.
      behaviour.card = async (quote) => {
        await worker.issue(terms("during-call"), "during-call");
        await worker.get(quote.quoteId);
        return settled("tx-race")(quote, "");
      };
      const done = await first.verify(x.attempt.id, "proof");
      assert.equal(done.state, "settled");
      assert.equal(done.receipt?.id, x.attempt.id);
      assert.equal(done.receipt?.transactionId, "tx-race");
      // Replayed verification and a retried approval return the original receipt.
      assert.deepEqual(await worker.verify(x.attempt.id, "proof"), done);
      const retried = await worker.begin(q.quoteId, "card", "approve-1");
      assert.deepEqual(retried.receipt, done.receipt);
      const fresh = await worker.begin(q.quoteId, "wallet", "approve-9");
      assert.deepEqual(fresh.receipt, done.receipt);
      assert.equal(await count("mg_receipts", tenant, q.quoteId), 1);
      assert.equal(await count("mg_settlements", tenant, q.quoteId), 1);

      behaviour.card = settled("tx-race");
      // 3. A transaction cannot satisfy two quotes. Uniqueness is scoped by
      // environment, provider, network and account, not by biller.
      const q2 = await first.issue(terms("reuse"), "reuse");
      const reuse = await first.begin(q2.quoteId, "card", "reuse");
      const reused = await first.verify(reuse.attempt.id, "proof");
      assert.equal(reused.state, "rejected");
      assert.equal(reused.receipt, null);
      assert.equal(await count("mg_provider_events", tenant, q2.quoteId), 1);
      // Seeing the same reuse again adds no new evidence rows (Debug 18263).
      await first.reconcile(reuse.attempt.id);
      await first.reconcile(reuse.attempt.id);
      assert.equal(await count("mg_provider_events", tenant, q2.quoteId), 1);
      const other = await connect(b, "second");
      const q3 = await other.issue(terms("reuse"), "reuse");
      const cross = await other.begin(q3.quoteId, "card", "reuse");
      assert.equal((await other.verify(cross.attempt.id, "proof")).state, "rejected");
      // Another environment is another scope.
      const sandbox = await connect(b, "first", "test");
      const q4 = await sandbox.issue(terms("reuse"), "reuse");
      const env = await sandbox.begin(q4.quoteId, "card", "reuse");
      assert.equal((await sandbox.verify(env.attempt.id, "proof")).state, "settled");
      // Another method (provider and account) is another scope.
      behaviour.wallet = settled("tx-race", "wallet");
      const again = await first.begin(q2.quoteId, "wallet", "reuse-2");
      assert.equal((await first.verify(again.attempt.id, "p")).state, "settled");

      // 3b. A legacy payeeRef-scoped row still unique-checks a later
      // account-scoped write of the same transaction (USDC upgrade).
      behaviour.card = settled("tx-upgrade");
      const qLegacy = await first.issue(terms("upgrade-scope"), "upgrade-scope");
      const legacyAttempt = await first.begin(qLegacy.quoteId, "card", "upgrade-scope");
      assert.equal((await first.verify(legacyAttempt.attempt.id, "proof")).state, "settled");
      const qWallet = await first.issue(terms("upgrade-scope-2"), "upgrade-scope-2");
      const walletAttempt = await first.begin(qWallet.quoteId, "card", "upgrade-scope-2");
      const scopedReplay = await a.record(
        tenant,
        walletAttempt.attempt.id,
        {
          status: "settled",
          quoteId: qWallet.quoteId,
          payeeRef: "acct_card",
          amountMinor: 5500,
          currency: "USD",
          transactionId: "tx-upgrade",
          settledAtMs: Date.now() - 1,
          account: "wallet-canonical",
        },
        Date.now(),
      );
      assert.equal(scopedReplay.state, "rejected");
      assert.equal(scopedReplay.receipt, null);
      assert.equal(await count("mg_receipts", tenant, qWallet.quoteId), 0);
      assert.equal(await count("mg_receipts", tenant, qLegacy.quoteId), 1);

      // 3c. A legacy payeeRef-scoped row under a different alias still
      // unique-checks an account-scoped write of the same rail + transaction.
      const qAliasA = await first.issue(terms("cross-alias"), "cross-alias");
      const aliasAttempt = await first.begin(qAliasA.quoteId, "card", "cross-alias");
      const txCross = "tx-cross-alias";
      await rawInsert(
        "INSERT INTO mg_transactions (scope,tenant,quote_id,attempt_id,recorded_ms) VALUES (?,?,?,?,?)",
        [
          JSON.stringify(["demo", "card", "test", "acct_old", txCross]),
          tenant,
          qAliasA.quoteId,
          aliasAttempt.attempt.id,
          String(Date.now()),
        ],
      );
      const qAliasB = await first.issue(terms("cross-alias-2"), "cross-alias-2");
      const aliasBAttempt = await first.begin(qAliasB.quoteId, "card", "cross-alias-2");
      const crossReplay = await a.record(
        tenant,
        aliasBAttempt.attempt.id,
        {
          status: "settled",
          quoteId: qAliasB.quoteId,
          payeeRef: "acct_card",
          amountMinor: 5500,
          currency: "USD",
          transactionId: txCross,
          settledAtMs: Date.now() - 1,
          account: "wallet-canonical",
        },
        Date.now(),
      );
      assert.equal(crossReplay.state, "rejected");
      assert.equal(crossReplay.receipt, null);
      assert.equal(await count("mg_receipts", tenant, qAliasB.quoteId), 0);

      // 4. A timeout blocks every new payable attempt until reconciliation.
      const q5 = await first.issue(terms("timeout"), "timeout");
      const slow = await first.begin(q5.quoteId, "card", "slow");
      behaviour.card = () => new Promise(() => {});
      const lost = await first.verify(slow.attempt.id, "proof");
      assert.deepEqual(lost, { state: "unavailable", receipt: null });
      await assert.rejects(
        worker.begin(q5.quoteId, "card", "slow-2"),
        /Attempt unresolved/,
      );
      await assert.rejects(
        worker.begin(q5.quoteId, "wallet", "slow-3"),
        /Attempt unresolved/,
      );
      // A pending answer keeps it open; reconciliation then finds the payment.
      behaviour.card = async () => ({ status: "pending" });
      assert.equal((await worker.reconcile(slow.attempt.id)).state, "pending");
      await assert.rejects(worker.begin(q5.quoteId, "wallet", "slow-4"));
      behaviour.card = settled("tx-slow");
      const found = await worker.reconcile(slow.attempt.id);
      assert.equal(found.state, "settled");
      assert.equal(calls.card.at(-1), "lookup:" + slow.attempt.startKey);
      const later = await first.begin(q5.quoteId, "card", "slow");
      assert.deepEqual(later.receipt, found.receipt);
      assert.deepEqual(
        (await first.begin(q5.quoteId, "wallet", "slow-5")).receipt,
        found.receipt,
      );

      // 5. Two methods settle: both facts kept, one winner, one case.
      const q6 = await first.issue(terms("double"), "double");
      const one = await first.begin(q6.quoteId, "card", "double-1");
      behaviour.card = async () => ({ status: "declined" });
      assert.equal((await first.verify(one.attempt.id, "p")).state, "declined");
      // A declined attempt frees the quote and never regresses on replay.
      assert.equal((await first.verify(one.attempt.id, "p")).state, "declined");
      const two = await worker.begin(q6.quoteId, "wallet", "double-2");
      behaviour.wallet = settled("tx-wallet", "wallet");
      const won = await worker.verify(two.attempt.id, "p");
      assert.equal(won.receipt?.id, two.attempt.id);
      // The declined card payment turns out to have settled after all.
      behaviour.card = settled("tx-card-late");
      const late = await first.reconcile(one.attempt.id);
      assert.equal(late.state, "settled");
      assert.deepEqual(late.receipt, won.receipt);
      await first.reconcile(one.attempt.id);
      assert.equal(await count("mg_settlements", tenant, q6.quoteId), 2);
      assert.equal(await count("mg_receipts", tenant, q6.quoteId), 1);
      assert.equal(await count("mg_compensations", tenant, q6.quoteId), 1);
      const kase = await first.compensation(q6.quoteId);
      assert.equal(kase?.state, "open");
      assert.equal(kase?.winner, two.attempt.id);
      assert.equal(kase?.settlements.length, 1);
      assert.equal(await first.compensation(q.quoteId), null);

      // 5b. Concurrent verifications of one attempt confirm two different
      // transactions: the second is a new fact, not a replay.
      const q9 = await first.issue(terms("twice"), "twice");
      const twice = await first.begin(q9.quoteId, "card", "twice");
      let n = 0;
      behaviour.card = async (quote) => {
        const tx = "tx-twice-" + ++n;
        await new Promise((ok) => setTimeout(ok, 20));
        return settled(tx)(quote, "");
      };
      const both = await Promise.all([
        first.verify(twice.attempt.id, "p1"),
        worker.verify(twice.attempt.id, "p2"),
      ]);
      assert.deepEqual(both[0].receipt, both[1].receipt);
      assert.equal(await count("mg_settlements", tenant, q9.quoteId), 2);
      assert.equal(await count("mg_receipts", tenant, q9.quoteId), 1);
      assert.equal((await first.compensation(q9.quoteId))?.settlements.length, 1);

      // 5c. Once reconciliation pays the quote, a replacement attempt that is
      // still open never calls the provider to collect again.
      const q10 = await first.issue(terms("replaced"), "replaced");
      const old = await first.begin(q10.quoteId, "card", "replaced-1");
      behaviour.card = async () => ({ status: "declined" });
      await first.verify(old.attempt.id, "p");
      const replacement = await first.begin(q10.quoteId, "card", "replaced-2");
      behaviour.card = settled("tx-replaced");
      const paidLate = await first.reconcile(old.attempt.id);
      assert.equal(paidLate.receipt?.id, old.attempt.id);
      const before = calls.card.length;
      assert.deepEqual(
        (await first.initiate(replacement.attempt.id)).receipt,
        paidLate.receipt,
      );
      assert.deepEqual(
        (await worker.verify(replacement.attempt.id, "p")).receipt,
        paidLate.receipt,
      );
      assert.equal(calls.card.length, before);

      // 6. Expired quotes, unknown methods and the attempt bound.
      const q7 = await first.issue(terms("bounded"), "bounded");
      behaviour.card = async () => ({ status: "declined" });
      for (let i = 0; i < 5; i++) {
        const n = await first.begin(q7.quoteId, "card", "bounded-" + i);
        await first.verify(n.attempt.id, "p");
      }
      await assert.rejects(
        first.begin(q7.quoteId, "card", "bounded-5"),
        /Attempt limit/,
      );
      const q8 = await first.issue(terms("absent"), "absent");
      await assert.rejects(first.begin(q8.quoteId, "paypal", "x"), /not offered/);
      await assert.rejects(first.begin("mg_missing", "card", "x"), /Unknown quote/);
      await assert.rejects(other.begin(q.quoteId, "card", "x"), /Unknown quote/);
      assert.equal(await other.attempt(x.attempt.id), null);

      // 7. Evidence survives a restart.
      handles.splice(0).forEach((h) => h.close());
      const restarted = await connect(await open());
      assert.deepEqual(await restarted.receipt(q6.quoteId), won.receipt);
      assert.equal((await restarted.attempt(slow.attempt.id))?.state, "settled");
      assert.equal(await count("mg_compensations", tenant, q6.quoteId), 1);
    },
  );
}
