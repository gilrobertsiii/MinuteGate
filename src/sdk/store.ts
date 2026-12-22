import { createHash, randomUUID } from "node:crypto";
import {
  identifier,
  openStates,
  readQuote,
  select,
  type AttemptRecord,
  type AttemptState,
  type Begun,
  type Compensation,
  type Outcome,
  type Quote,
  type Receipt,
} from "./core.js";
import { type Result } from "./adapters.js";

export interface BeginInput {
  quoteId: string;
  method: string;
  requestKey: string;
  nowMs: number;
  maxAttempts: number;
}
export interface Store {
  issue(quote: Quote, key: string, capacity: number): Promise<Quote>;
  get(tenant: string, id: string): Promise<Quote | null>;
  prune(tenant: string, beforeMs: number): Promise<number>;
  // MG-41: claim one durable attempt before any provider I/O.
  begin(tenant: string, input: BeginInput): Promise<Begun>;
  attempt(tenant: string, id: string): Promise<AttemptRecord | null>;
  // Apply a provider result after the call returns, outside any provider I/O.
  record(
    tenant: string,
    attemptId: string,
    result: Result,
    nowMs: number,
  ): Promise<Outcome>;
  receipt(tenant: string, quoteId: string): Promise<Receipt | null>;
  compensation(tenant: string, quoteId: string): Promise<Compensation | null>;
}
type Row = Record<string, unknown>;
export type Query = (
  sql: string,
  params?: Array<string | number>,
) => Promise<Row[]>;
export type Transaction = <T>(
  tenant: string,
  fn: (query: Query) => Promise<T>,
) => Promise<T>;

export function tenantKey(biller: string, environment: Quote["environment"]) {
  return JSON.stringify([identifier(biller), environment]);
}
const records = [
  "starts",
  "attempts",
  "provider_events",
  "settlements",
  "receipts",
  "refunds",
  "notifications",
] as const;
export const migrations = [
  [
    `CREATE TABLE IF NOT EXISTS mg_quotes (
    tenant TEXT NOT NULL, id TEXT NOT NULL, request_key TEXT NOT NULL,
    body TEXT NOT NULL, expires_ms BIGINT NOT NULL,
    PRIMARY KEY (tenant,id), UNIQUE (tenant,request_key))`,
    "CREATE INDEX IF NOT EXISTS mg_expiry ON mg_quotes(tenant,expires_ms)",
  ],
  records
    .flatMap((name) => [
      `CREATE TABLE IF NOT EXISTS mg_${name} (
      tenant TEXT NOT NULL, id TEXT NOT NULL, quote_id TEXT NOT NULL,
      state TEXT NOT NULL, body TEXT NOT NULL, updated_ms BIGINT NOT NULL,
      PRIMARY KEY (tenant,id),
      FOREIGN KEY (tenant,quote_id) REFERENCES mg_quotes(tenant,id))`,
      `CREATE INDEX IF NOT EXISTS mg_${name}_lookup ON mg_${name}(tenant,quote_id,state)`,
    ])
    .concat(
      "CREATE UNIQUE INDEX IF NOT EXISTS mg_receipt_once ON mg_receipts(tenant,quote_id)",
    ),
  // MG-41: one open attempt per quote, globally unique provider transactions
  // and one compensation case per quote. Additive only.
  [
    `CREATE UNIQUE INDEX IF NOT EXISTS mg_attempt_open ON mg_attempts(tenant,quote_id)
    WHERE state IN ('started','pending','unavailable')`,
    `CREATE TABLE IF NOT EXISTS mg_transactions (
    scope TEXT NOT NULL PRIMARY KEY, tenant TEXT NOT NULL, quote_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL, recorded_ms BIGINT NOT NULL,
    FOREIGN KEY (tenant,quote_id) REFERENCES mg_quotes(tenant,id))`,
    "CREATE INDEX IF NOT EXISTS mg_transactions_quote ON mg_transactions(tenant,quote_id)",
    `CREATE TABLE IF NOT EXISTS mg_compensations (
    tenant TEXT NOT NULL, id TEXT NOT NULL, quote_id TEXT NOT NULL,
    state TEXT NOT NULL, body TEXT NOT NULL, updated_ms BIGINT NOT NULL,
    PRIMARY KEY (tenant,id), UNIQUE (tenant,quote_id),
    FOREIGN KEY (tenant,quote_id) REFERENCES mg_quotes(tenant,id))`,
  ],
];
// Every table holding quote-scoped evidence. Prune never removes a quote
// that any of them references.
const evidence = [...records, "transactions", "compensations"] as const;
const openList = openStates.map((s) => "'" + s + "'").join(",");
// Scope provider transactions by environment, provider, network and account.
export function transactionScope(
  quote: Quote,
  method: string,
  transactionId: string,
) {
  const d = select(quote, method, 0);
  return JSON.stringify([
    quote.environment,
    d.method,
    d.network,
    d.payeeRef,
    transactionId,
  ]);
}
export async function migrate(query: Query) {
  for (const step of migrations) for (const sql of step) await query(sql);
}
export function createStore(tx: Transaction): Store {
  const decode = (row: Row) => readQuote(JSON.parse(String(row.body)));
  return {
    async issue(input, key, capacity) {
      const q = readQuote(input);
      identifier(key);
      if (!Number.isSafeInteger(capacity) || capacity <= 0)
        throw new Error("Invalid capacity");
      const tenant = tenantKey(q.billerId, q.environment);
      return tx(tenant, async (query) => {
        const [row] = await query(
          "SELECT body FROM mg_quotes WHERE tenant=? AND request_key=?",
          [tenant, key],
        );
        if (row) {
          const prior = decode(row);
          if (
            JSON.stringify({ ...q, quoteId: prior.quoteId }) !==
            JSON.stringify(prior)
          )
            throw new Error("Request key conflict");
          return prior;
        }
        if (q.expiresAtMs <= Date.now()) throw new Error("Expired quote");
        const [count] = await query(
          "SELECT COUNT(*) AS n FROM mg_quotes WHERE tenant=?",
          [tenant],
        );
        if (Number(count.n) >= capacity)
          throw new Error("Quote capacity reached");
        await query(
          "INSERT INTO mg_quotes (tenant,id,request_key,body,expires_ms) VALUES (?,?,?,?,?)",
          [tenant, q.quoteId, key, JSON.stringify(q), q.expiresAtMs],
        );
        return q;
      });
    },
    get(tenant, id) {
      return tx(tenant, async (query) => {
        const [row] = await query(
          "SELECT body FROM mg_quotes WHERE tenant=? AND id=?",
          [tenant, id],
        );
        return row ? decode(row) : null;
      });
    },
    prune(tenant, beforeMs) {
      if (!Number.isSafeInteger(beforeMs) || beforeMs > Date.now())
        throw new Error("Invalid cutoff");
      // Only untouched quotes can age out. Preserve all audit and in-flight evidence.
      const guards = evidence
        .map(
          (name) => `NOT EXISTS (SELECT 1 FROM mg_${name} r
        WHERE r.tenant=mg_quotes.tenant AND r.quote_id=mg_quotes.id)`,
        )
        .join(" AND ");
      return tx(
        tenant,
        async (query) =>
          (
            await query(
              "DELETE FROM mg_quotes WHERE tenant=? AND expires_ms<? AND " +
                guards +
                " RETURNING id",
              [tenant, beforeMs],
            )
          ).length,
      );
    },
    begin(tenant, input) {
      const { quoteId, method, requestKey, nowMs, maxAttempts } = input;
      identifier(quoteId);
      identifier(method);
      identifier(requestKey);
      if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0)
        throw new Error("Invalid attempt limit");
      return tx(tenant, async (query) => {
        const quote = await loadQuote(query, tenant, quoteId);
        if (!quote) throw new Error("Unknown quote");
        const [claimed] = await query(
          "SELECT body FROM mg_starts WHERE tenant=? AND id=?",
          [tenant, requestKey],
        );
        if (claimed) {
          const prior = await loadAttempt(
            query,
            tenant,
            String(JSON.parse(String(claimed.body)).attemptId),
          );
          if (!prior || prior.quoteId !== quoteId || prior.method !== method)
            throw new Error("Request key conflict");
          return { attempt: prior, receipt: await loadReceipt(query, tenant, quoteId) };
        }
        const paid = await loadReceipt(query, tenant, quoteId);
        if (paid)
          return {
            attempt: (await loadAttempt(query, tenant, paid.id))!,
            receipt: paid,
          };
        const [blocking] = await query(
          `SELECT id FROM mg_attempts WHERE tenant=? AND quote_id=? AND state IN (${openList})`,
          [tenant, quoteId],
        );
        if (blocking) throw new Error("Attempt unresolved");
        select(quote, method, nowMs);
        const [count] = await query(
          "SELECT COUNT(*) AS n FROM mg_attempts WHERE tenant=? AND quote_id=?",
          [tenant, quoteId],
        );
        if (Number(count.n) >= maxAttempts)
          throw new Error("Attempt limit reached");
        const attempt: AttemptRecord = {
          id: "mga_" + randomUUID(),
          quoteId,
          method,
          startKey: "mgk_" + randomUUID(),
          state: "started",
          createdMs: nowMs,
          updatedMs: nowMs,
        };
        await query(
          "INSERT INTO mg_attempts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
          [tenant, attempt.id, quoteId, attempt.state, JSON.stringify(attempt), nowMs],
        );
        await query(
          "INSERT INTO mg_starts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
          [
            tenant,
            requestKey,
            quoteId,
            "claimed",
            JSON.stringify({ attemptId: attempt.id, method }),
            nowMs,
          ],
        );
        return { attempt, receipt: null };
      });
    },
    attempt(tenant, id) {
      return tx(tenant, (query) => loadAttempt(query, tenant, identifier(id)));
    },
    receipt(tenant, quoteId) {
      return tx(tenant, (query) =>
        loadReceipt(query, tenant, identifier(quoteId)),
      );
    },
    compensation(tenant, quoteId) {
      return tx(tenant, async (query) => {
        const [row] = await query(
          "SELECT body FROM mg_compensations WHERE tenant=? AND quote_id=?",
          [tenant, identifier(quoteId)],
        );
        return row ? (JSON.parse(String(row.body)) as Compensation) : null;
      });
    },
    record(tenant, attemptId, result, nowMs) {
      return tx(tenant, async (query) => {
        const attempt = await loadAttempt(query, tenant, identifier(attemptId));
        if (!attempt) throw new Error("Unknown attempt");
        const save = (state: AttemptState) =>
          query(
            "UPDATE mg_attempts SET state=?, body=?, updated_ms=? WHERE tenant=? AND id=?",
            [
              state,
              JSON.stringify({ ...attempt, state, updatedMs: nowMs }),
              nowMs,
              tenant,
              attempt.id,
            ],
          );
        const outcome = async (state: AttemptState): Promise<Outcome> => ({
          state,
          receipt: await loadReceipt(query, tenant, attempt.quoteId),
        });
        const isOpen = openStates.includes(attempt.state);
        if (result.status !== "settled") {
          // Never regress a resolved attempt. Late evidence only arrives as settled.
          if (!isOpen || result.status === attempt.state)
            return outcome(attempt.state);
          await save(result.status);
          return outcome(result.status);
        }
        const quote = (await loadQuote(query, tenant, attempt.quoteId))!;
        const scope = transactionScope(quote, attempt.method, result.transactionId);
        await query(
          `INSERT INTO mg_transactions (scope,tenant,quote_id,attempt_id,recorded_ms)
          VALUES (?,?,?,?,?) ON CONFLICT (scope) DO NOTHING`,
          [scope, tenant, attempt.quoteId, attempt.id, nowMs],
        );
        const [owner] = await query(
          "SELECT tenant,attempt_id FROM mg_transactions WHERE scope=?",
          [scope],
        );
        if (owner.tenant !== tenant || owner.attempt_id !== attempt.id) {
          // A transaction cannot satisfy two quotes or two attempts. Keep the evidence.
          await query(
            "INSERT INTO mg_provider_events (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
            [
              tenant,
              "mge_" + randomUUID(),
              attempt.quoteId,
              "transaction_reused",
              JSON.stringify({
                attemptId: attempt.id,
                transactionId: result.transactionId,
                settledAtMs: result.settledAtMs,
              }),
              nowMs,
            ],
          );
          if (isOpen) await save("rejected");
          return outcome(isOpen ? "rejected" : attempt.state);
        }
        // One settlement row per scoped transaction: a replay of the same
        // transaction is a no-op, a different transaction is a new fact even
        // for the same attempt.
        const settlementId =
          "mgs_" + createHash("sha256").update(scope).digest("hex").slice(0, 32);
        const [seen] = await query(
          "SELECT id FROM mg_settlements WHERE tenant=? AND id=?",
          [tenant, settlementId],
        );
        if (seen) return outcome("settled");
        const winner = await loadReceipt(query, tenant, attempt.quoteId);
        await query(
          "INSERT INTO mg_settlements (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
          [
            tenant,
            settlementId,
            attempt.quoteId,
            winner ? "conflict" : "won",
            JSON.stringify({
              attemptId: attempt.id,
              method: attempt.method,
              transactionId: result.transactionId,
              settledAtMs: result.settledAtMs,
              scope,
            }),
            nowMs,
          ],
        );
        if (attempt.state !== "settled") await save("settled");
        if (!winner) {
          const receipt: Receipt = {
            id: attempt.id,
            quoteId: attempt.quoteId,
            method: attempt.method,
            transactionId: result.transactionId,
            settledAtMs: result.settledAtMs,
          };
          await query(
            "INSERT INTO mg_receipts (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
            [tenant, attempt.id, attempt.quoteId, "settled", JSON.stringify(receipt), nowMs],
          );
          return { state: "settled", receipt };
        }
        // A second method settled: keep both facts, one winner, one case.
        const [prior] = await query(
          "SELECT body FROM mg_compensations WHERE tenant=? AND quote_id=?",
          [tenant, attempt.quoteId],
        );
        const kase: Compensation = prior
          ? JSON.parse(String(prior.body))
          : {
              id: "mgc_" + randomUUID(),
              quoteId: attempt.quoteId,
              state: "open",
              winner: winner.id,
              settlements: [],
            };
        kase.settlements.push(settlementId);
        if (prior)
          await query(
            "UPDATE mg_compensations SET body=?, updated_ms=? WHERE tenant=? AND id=?",
            [JSON.stringify(kase), nowMs, tenant, kase.id],
          );
        else
          await query(
            "INSERT INTO mg_compensations (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
            [tenant, kase.id, attempt.quoteId, kase.state, JSON.stringify(kase), nowMs],
          );
        return { state: "settled", receipt: winner };
      });
    },
  };
}
async function loadQuote(query: Query, tenant: string, id: string) {
  const [row] = await query(
    "SELECT body FROM mg_quotes WHERE tenant=? AND id=?",
    [tenant, id],
  );
  return row ? readQuote(JSON.parse(String(row.body))) : null;
}
async function loadAttempt(
  query: Query,
  tenant: string,
  id: string,
): Promise<AttemptRecord | null> {
  const [row] = await query(
    "SELECT body, state FROM mg_attempts WHERE tenant=? AND id=?",
    [tenant, id],
  );
  if (!row) return null;
  // The state column is authoritative; the body keeps the claim details.
  return { ...JSON.parse(String(row.body)), state: String(row.state) };
}
async function loadReceipt(query: Query, tenant: string, quoteId: string) {
  const [row] = await query(
    "SELECT body FROM mg_receipts WHERE tenant=? AND quote_id=?",
    [tenant, quoteId],
  );
  return row ? (JSON.parse(String(row.body)) as Receipt) : null;
}
