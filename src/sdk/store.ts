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
  type CompensationReason,
  type Notification,
  type Outcome,
  type PaymentStatus,
  type Quote,
  type Receipt,
} from "./core.js";
import { type Result, type Settlement } from "./adapters.js";
import {
  getRefund,
  listRefunds,
  listSettlements,
  moveRefund,
  requestRefund,
  type Refund,
  type RefundAudit,
  type RefundInput,
  type RefundState,
} from "./refunds.js";
import { metrics, trace, type Metrics } from "./ops.js";

export interface BeginInput {
  quoteId: string;
  method: string;
  requestKey: string;
  nowMs: number;
  maxAttempts: number;
  // MG-47: when the reconciliation worker first checks this attempt.
  firstCheckMs: number;
}
export interface RetryPolicy {
  baseMs: number;
  maxRetries: number;
}
export interface Store {
  issue(quote: Quote, key: string, capacity: number): Promise<Quote>;
  get(tenant: string, id: string): Promise<Quote | null>;
  prune(tenant: string, beforeMs: number): Promise<number>;
  // MG-41: claim one durable attempt before any provider I/O.
  begin(tenant: string, input: BeginInput): Promise<Begun>;
  attempt(tenant: string, id: string): Promise<AttemptRecord | null>;
  attemptByStartKey(tenant: string, startKey: string): Promise<AttemptRecord | null>;
  // Apply a provider result after the call returns, outside any provider I/O.
  // With an event key, a replayed provider event changes nothing.
  record(
    tenant: string,
    attemptId: string,
    result: Result,
    nowMs: number,
    eventKey?: string,
  ): Promise<Outcome>;
  reverse(
    tenant: string,
    attemptId: string,
    result: Settlement,
    nowMs: number,
    eventKey: string,
  ): Promise<Outcome>;
  receipt(tenant: string, quoteId: string): Promise<Receipt | null>;
  compensation(tenant: string, quoteId: string): Promise<Compensation | null>;
  // MG-47 reconciliation worker.
  due(tenant: string, nowMs: number, limit: number): Promise<string[]>;
  reschedule(
    tenant: string,
    attemptId: string,
    nowMs: number,
    policy: RetryPolicy,
  ): Promise<AttemptRecord>;
  // MG-48 outbox.
  deliveries(tenant: string, limit: number): Promise<Notification[]>;
  acknowledge(
    tenant: string,
    id: string,
    outcome: "delivered" | "lost",
    nowMs: number,
  ): Promise<Notification>;
  status(tenant: string, quoteId: string): Promise<PaymentStatus>;
  // MG-51 refund ledger.
  requestRefund(tenant: string, requestKey: string, input: RefundInput, nowMs: number): Promise<Refund>;
  moveRefund(
    tenant: string,
    id: string,
    to: RefundState,
    actor: RefundAudit["actor"],
    nowMs: number,
    evidence?: Refund["evidence"],
  ): Promise<{ refund: Refund; changed: boolean }>;
  refund(tenant: string, id: string): Promise<Refund | null>;
  refunds(tenant: string, quoteId: string): Promise<Refund[]>;
  settlements(tenant: string, quoteId: string): ReturnType<typeof listSettlements>;
  // MG-49 operator evidence.
  metrics(tenant: string, nowMs: number): Promise<Metrics>;
  trace(tenant: string, by: { quoteId?: string; resourceId?: string }): ReturnType<typeof trace>;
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

// Batch sizes for the worker and outbox reads. A non-positive or fractional
// limit is refused (SQLite reads LIMIT -1 as no limit); a large one is capped.
export const MAX_BATCH = 1000;
export function batchLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error("Invalid limit");
  return Math.min(limit, MAX_BATCH);
}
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
  // MG-47: start key lookup for provider events and the reconciliation queue.
  [
    `CREATE TABLE IF NOT EXISTS mg_attempt_keys (
    tenant TEXT NOT NULL, start_key TEXT NOT NULL, attempt_id TEXT NOT NULL,
    PRIMARY KEY (tenant,start_key))`,
    `CREATE TABLE IF NOT EXISTS mg_schedules (
    tenant TEXT NOT NULL, attempt_id TEXT NOT NULL, next_ms BIGINT NOT NULL,
    retries INTEGER NOT NULL, PRIMARY KEY (tenant,attempt_id))`,
    "CREATE INDEX IF NOT EXISTS mg_schedules_due ON mg_schedules(tenant,next_ms)",
  ],
  // MG-48: one delivery event per receipt.
  [
    "CREATE UNIQUE INDEX IF NOT EXISTS mg_notification_once ON mg_notifications(tenant,quote_id)",
  ],
];
// Every table holding quote-scoped evidence. Prune never removes a quote
// that any of them references.
const evidence = [...records, "transactions", "compensations"] as const;
const openList = openStates.map((s) => "'" + s + "'").join(",");
// Scope provider transactions by environment, provider, network and account.
// `account`, when the adapter supplies a canonical recipient (a USDC wallet),
// replaces payeeRef so aliases of one wallet cannot both claim one transfer.
export function transactionScope(
  quote: Quote,
  method: string,
  transactionId: string,
  account?: string,
) {
  const d = select(quote, method, 0);
  return JSON.stringify([
    quote.environment,
    d.method,
    d.network,
    account ?? d.payeeRef,
    transactionId,
  ]);
}
function accountOf(result: Settlement) {
  return typeof result.account === "string" && result.account
    ? result.account
    : undefined;
}
// Wallet-scoped USDC keys plus the pre-upgrade payeeRef-scoped key, so a
// store that recorded a transfer before account-scoping still unique-checks it.
function transactionKeys(
  quote: Quote,
  method: string,
  transactionId: string,
  account?: string,
) {
  const scope = transactionScope(quote, method, transactionId, account);
  if (account === undefined) return [scope];
  const legacy = transactionScope(quote, method, transactionId);
  return legacy === scope ? [scope] : [scope, legacy];
}
function likeEscape(value: string) {
  return value.replace(/#/g, "##").replace(/%/g, "#%").replace(/_/g, "#_");
}
// Any 5-element scope for this environment, method, network and transaction,
// regardless of payeeRef or wallet. Used when the adapter names a canonical
// account: one on-chain hash cannot pay two aliases of that rail.
function railPattern(quote: Quote, method: string, transactionId: string) {
  const d = select(quote, method, 0);
  const head = likeEscape(
    JSON.stringify([quote.environment, d.method, d.network]),
  ).slice(0, -1);
  return head + ",%" + likeEscape("," + JSON.stringify(transactionId) + "]");
}
async function loadTransactions(
  query: Query,
  quote: Quote,
  method: string,
  transactionId: string,
  account?: string,
) {
  const keys = transactionKeys(quote, method, transactionId, account);
  if (account === undefined)
    return query(
      `SELECT tenant,attempt_id,scope FROM mg_transactions WHERE scope IN (${keys.map(() => "?").join(",")})`,
      keys,
    );
  return query(
    `SELECT tenant,attempt_id,scope FROM mg_transactions WHERE scope IN (${keys.map(() => "?").join(",")}) OR scope LIKE ? ESCAPE '#'`,
    [...keys, railPattern(quote, method, transactionId)],
  );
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
      const { quoteId, method, requestKey, nowMs, maxAttempts, firstCheckMs } =
        input;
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
        await query(
          "INSERT INTO mg_attempt_keys (tenant,start_key,attempt_id) VALUES (?,?,?)",
          [tenant, attempt.startKey, attempt.id],
        );
        await query(
          "INSERT INTO mg_schedules (tenant,attempt_id,next_ms,retries) VALUES (?,?,?,0)",
          [tenant, attempt.id, firstCheckMs],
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
      return tx(tenant, (query) =>
        loadCompensation(query, tenant, identifier(quoteId)),
      );
    },
    attemptByStartKey(tenant, startKey) {
      return tx(tenant, async (query) => {
        const find = () =>
          query("SELECT attempt_id FROM mg_attempt_keys WHERE tenant=? AND start_key=?", [
            tenant,
            identifier(startKey),
          ]);
        let [row] = await find();
        // Attempts claimed before migration step 4 have no key row yet. Each
        // batch writes a key or marker row for every row it reads, so the
        // count only reaches 0 once nothing is left. The round cap is a
        // backstop: past it the lookup gives up for now (null), and what it
        // migrated is committed, so the next lookup carries on from there.
        for (
          let round = 0;
          !row && round < BACKFILL_ROUNDS && (await backfillAttempts(query, tenant)) > 0;
          round++
        )
          [row] = await find();
        return row ? loadAttempt(query, tenant, String(row.attempt_id)) : null;
      });
    },
    record(tenant, attemptId, result, nowMs, eventKey) {
      return tx(tenant, async (query) => {
        const attempt = await loadAttempt(query, tenant, identifier(attemptId));
        if (!attempt) throw new Error("Unknown attempt");
        if (eventKey && !(await claimEvent(query, tenant, attempt, eventKey, result.status, nowMs)))
          return { ...(await outcomeOf(query, tenant, attempt, attempt.state)), duplicate: true };
        return apply(query, tenant, attempt, result, nowMs);
      });
    },
    reverse(tenant, attemptId, result, nowMs, eventKey) {
      return tx(tenant, async (query) => {
        const attempt = await loadAttempt(query, tenant, identifier(attemptId));
        if (!attempt) throw new Error("Unknown attempt");
        if (!(await claimEvent(query, tenant, attempt, eventKey, "reversed", nowMs)))
          return { ...(await outcomeOf(query, tenant, attempt, attempt.state)), duplicate: true };
        const quote = (await loadQuote(query, tenant, attempt.quoteId))!;
        const account = accountOf(result);
        const aliases = transactionKeys(
          quote,
          attempt.method,
          result.transactionId,
          account,
        );
        const listed = await loadTransactions(
          query,
          quote,
          attempt.method,
          result.transactionId,
          account,
        );
        const ids = [
          ...new Set([
            ...aliases.map(settlementKey),
            ...listed.map((row) => settlementKey(String(row.scope))),
          ]),
        ];
        const found = await query(
          `SELECT id FROM mg_settlements WHERE tenant=? AND id IN (${ids.map(() => "?").join(",")})`,
          [tenant, ...ids],
        );
        const id = found[0] ? String(found[0].id) : ids[0];
        if (found[0])
          await query(
            "UPDATE mg_settlements SET state='reversed', updated_ms=? WHERE tenant=? AND id=?",
            [nowMs, tenant, id],
          );
        const winner = await loadReceipt(query, tenant, attempt.quoteId);
        await compensate(query, tenant, attempt.quoteId, winner?.id ?? null,
          found[0] ? "reversed" : "reversal_unmatched", found[0] ? id : null, nowMs);
        return outcomeOf(query, tenant, attempt, attempt.state);
      });
    },
    async due(tenant, nowMs, limit) {
      limit = batchLimit(limit);
      return tx(tenant, async (query) => {
        await backfillAttempts(query, tenant);
        return (
          await query(
            `SELECT s.attempt_id AS id FROM mg_schedules s JOIN mg_attempts a
            ON a.tenant=s.tenant AND a.id=s.attempt_id
            WHERE s.tenant=? AND s.next_ms<=? AND a.state IN (${dueList})
            ORDER BY s.next_ms LIMIT ?`,
            [tenant, nowMs, limit],
          )
        ).map((r) => String(r.id));
      });
    },
    reschedule(tenant, attemptId, nowMs, policy) {
      return tx(tenant, async (query) => {
        const attempt = await loadAttempt(query, tenant, identifier(attemptId));
        if (!attempt) throw new Error("Unknown attempt");
        const [row] = await query(
          "SELECT retries FROM mg_schedules WHERE tenant=? AND attempt_id=?",
          [tenant, attempt.id],
        );
        if (!row || !openStates.includes(attempt.state) || attempt.state === "review") {
          await unschedule(query, tenant, attempt.id);
          return attempt;
        }
        const retries = Number(row.retries) + 1;
        if (retries >= policy.maxRetries) {
          await unschedule(query, tenant, attempt.id);
          return save(query, tenant, attempt, "review", nowMs, {
            retries,
            nextAction: "operator_review",
          });
        }
        const next = nowMs + Math.min(policy.baseMs * 2 ** retries, 3600000);
        await query(
          "UPDATE mg_schedules SET next_ms=?, retries=? WHERE tenant=? AND attempt_id=?",
          [next, retries, tenant, attempt.id],
        );
        return save(query, tenant, attempt, attempt.state, nowMs, {
          retries,
          nextAction: "reconcile",
        });
      });
    },
    async deliveries(tenant, limit) {
      limit = batchLimit(limit);
      return tx(tenant, async (query) => {
        await backfillNotifications(query, tenant, limit);
        return (
          await query(
            "SELECT body, state FROM mg_notifications WHERE tenant=? AND state='pending' ORDER BY updated_ms, id LIMIT ?",
            [tenant, limit],
          )
        ).map(readNotification);
      });
    },
    async acknowledge(tenant, id, outcome, nowMs) {
      // Only the two outcomes the outbox knows are ever stored.
      if (outcome !== "delivered" && outcome !== "lost") throw new Error("Invalid outcome");
      return tx(tenant, async (query) => {
        const [row] = await query(
          "SELECT body, state FROM mg_notifications WHERE tenant=? AND id=?",
          [tenant, identifier(id)],
        );
        if (!row) throw new Error("Unknown notification");
        const note = readNotification(row);
        if (note.state === outcome) return note;
        if (note.state !== "pending")
          throw new Error("Delivery already " + note.state);
        const next = { ...note, state: outcome, updatedMs: nowMs };
        await query(
          "UPDATE mg_notifications SET state=?, body=?, updated_ms=? WHERE tenant=? AND id=?",
          [outcome, JSON.stringify(next), nowMs, tenant, note.id],
        );
        // Lost inventory keeps the payment evidence and opens a case.
        if (outcome === "lost")
          await compensate(query, tenant, note.quoteId, note.receiptId, "inventory_lost", null, nowMs);
        return next;
      });
    },
    requestRefund: (tenant, key, input, nowMs) =>
      tx(tenant, (query) => requestRefund(query, tenant, key, input, nowMs)),
    moveRefund: (tenant, id, to, actor, nowMs, evidence) =>
      tx(tenant, (query) => moveRefund(query, tenant, id, to, actor, nowMs, evidence)),
    refund: (tenant, id) => tx(tenant, (query) => getRefund(query, tenant, id)),
    refunds: (tenant, quoteId) => tx(tenant, (query) => listRefunds(query, tenant, quoteId)),
    settlements: (tenant, quoteId) =>
      tx(tenant, (query) => listSettlements(query, tenant, quoteId)),
    metrics: (tenant, nowMs) => tx(tenant, (query) => metrics(query, tenant, nowMs)),
    trace: (tenant, by) => tx(tenant, (query) => trace(query, tenant, by)),
    status(tenant, quoteId) {
      return tx(tenant, async (query) => {
        identifier(quoteId);
        const receipt = await loadReceipt(query, tenant, quoteId);
        if (receipt) await backfillNotifications(query, tenant, 1, quoteId);
        const [n] = await query(
          "SELECT body, state FROM mg_notifications WHERE tenant=? AND quote_id=?",
          [tenant, quoteId],
        );
        const note = n ? readNotification(n) : null;
        const kase = await loadCompensation(query, tenant, quoteId);
        return {
          quoteId,
          paid: !!receipt,
          receiptId: receipt?.id ?? null,
          delivery: note?.state ?? null,
          discoveredLate: note?.discoveredLate ?? false,
          compensation: kase?.reasons ?? null,
        };
      });
    },
  };
}
const dueList = openStates
  .filter((s) => s !== "review")
  .map((s) => "'" + s + "'")
  .join(",");
// Most backfill batches one start key lookup runs before giving up (500
// rows each).
const BACKFILL_ROUNDS = 1000;
// Upgrade from MG-41/MG-44 data: attempts claimed before migration step 4
// get their start key row, and open ones a reconcile schedule due now.
// Returns how many rows it actually inserted; a bounded batch per call.
async function backfillAttempts(query: Query, tenant: string) {
  let added = 0;
  // In attempt ID order, so when two legacy rows share one start key the
  // lowest attempt ID always gets it.
  const missingKeys = await query(
    `SELECT a.id, a.body FROM mg_attempts a LEFT JOIN mg_attempt_keys k
    ON k.tenant=a.tenant AND k.attempt_id=a.id
    WHERE a.tenant=? AND k.attempt_id IS NULL ORDER BY a.id LIMIT 500`,
    [tenant],
  );
  const insertKey = async (key: string, id: string) =>
    (
      await query(
        "INSERT INTO mg_attempt_keys (tenant,start_key,attempt_id) VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING attempt_id",
        [tenant, key, id],
      )
    ).length === 1;
  for (const row of missingKeys) {
    let startKey: unknown;
    try {
      startKey = JSON.parse(String(row.body)).startKey;
    } catch {
      startKey = undefined;
    }
    // A malformed row gets a marker key that no lookup can ask for (start
    // keys are identifiers, which never begin with "!"), so it is not picked
    // up again and cannot starve the good rows behind it.
    let key: string;
    try {
      key = identifier(startKey);
    } catch {
      key = "!malformed:" + String(row.id);
    }
    const id = String(row.id);
    // The key is taken (by another attempt, legacy or not: the key table's
    // primary key is the start key): this row gets a duplicate marker instead,
    // so the "missing" read above never returns it again. The marker is
    // unique per attempt ID, which is unique per tenant.
    if ((await insertKey(key, id)) || (await insertKey("!duplicate:" + id, id))) added++;
  }
  const unscheduled = await query(
    `SELECT a.id FROM mg_attempts a LEFT JOIN mg_schedules s
    ON s.tenant=a.tenant AND s.attempt_id=a.id
    WHERE a.tenant=? AND s.attempt_id IS NULL AND a.state IN (${dueList}) LIMIT 500`,
    [tenant],
  );
  for (const row of unscheduled) {
    const inserted = await query(
      "INSERT INTO mg_schedules (tenant,attempt_id,next_ms,retries) VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING attempt_id",
      [tenant, String(row.id), 0, 0],
    );
    if (inserted.length === 1) added++;
  }
  return added;
}
const settlementKey = (scope: string) =>
  "mgs_" + createHash("sha256").update(scope).digest("hex").slice(0, 32);
async function save(
  query: Query,
  tenant: string,
  attempt: AttemptRecord,
  state: AttemptState,
  nowMs: number,
  extra: Partial<AttemptRecord> = {},
) {
  const next = { ...attempt, ...extra, state, updatedMs: nowMs };
  await query(
    "UPDATE mg_attempts SET state=?, body=?, updated_ms=? WHERE tenant=? AND id=?",
    [state, JSON.stringify(next), nowMs, tenant, attempt.id],
  );
  if (!openStates.includes(state)) await unschedule(query, tenant, attempt.id);
  return next;
}
function unschedule(query: Query, tenant: string, attemptId: string) {
  return query("DELETE FROM mg_schedules WHERE tenant=? AND attempt_id=?", [
    tenant,
    attemptId,
  ]);
}
async function outcomeOf(
  query: Query,
  tenant: string,
  attempt: AttemptRecord,
  state: AttemptState,
): Promise<Outcome> {
  return { state, receipt: await loadReceipt(query, tenant, attempt.quoteId) };
}
// Persist a provider-scoped event ID once. False means a replay.
async function claimEvent(
  query: Query,
  tenant: string,
  attempt: AttemptRecord,
  key: string,
  kind: string,
  nowMs: number,
) {
  const inserted = await query(
    `INSERT INTO mg_provider_events (tenant,id,quote_id,state,body,updated_ms)
    VALUES (?,?,?,?,?,?) ON CONFLICT (tenant,id) DO NOTHING RETURNING id`,
    [tenant, key, attempt.quoteId, "event", JSON.stringify({ attemptId: attempt.id, kind }), nowMs],
  );
  return inserted.length === 1;
}
async function loadCompensation(query: Query, tenant: string, quoteId: string) {
  const [row] = await query(
    "SELECT body FROM mg_compensations WHERE tenant=? AND quote_id=?",
    [tenant, quoteId],
  );
  if (!row) return null;
  // Cases written before migration step 5 carry no reasons or nullable winner.
  const kase = JSON.parse(String(row.body)) as Compensation;
  kase.winner ??= null;
  kase.settlements ??= [];
  kase.reasons ??= kase.settlements.length ? ["duplicate_settlement"] : [];
  return kase;
}
// Receipts recorded before the outbox existed get their delivery event the
// first time the outbox is read, so no paid resource is left out.
async function backfillNotifications(
  query: Query,
  tenant: string,
  limit: number,
  quoteId?: string,
) {
  const missing = await query(
    `SELECT r.body AS receipt, r.updated_ms AS recorded, q.body AS quote
    FROM mg_receipts r JOIN mg_quotes q ON q.tenant=r.tenant AND q.id=r.quote_id
    WHERE r.tenant=? ${quoteId ? "AND r.quote_id=?" : ""} AND NOT EXISTS (
      SELECT 1 FROM mg_notifications n
      WHERE n.tenant=r.tenant AND n.quote_id=r.quote_id)
    ORDER BY r.updated_ms LIMIT ?`,
    quoteId ? [tenant, quoteId, limit] : [tenant, limit],
  );
  for (const row of missing) {
    const receipt = JSON.parse(String(row.receipt)) as Receipt;
    const quote = readQuote(JSON.parse(String(row.quote)));
    const recordedMs = Number(row.recorded);
    const note: Notification = {
      id: "mgn_" + receipt.id,
      receiptId: receipt.id,
      quoteId: receipt.quoteId,
      resourceId: quote.resourceId,
      method: receipt.method,
      transactionId: receipt.transactionId,
      settledAtMs: receipt.settledAtMs,
      recordedMs,
      discoveredLate: recordedMs >= quote.expiresAtMs,
      state: "pending",
      updatedMs: recordedMs,
    };
    await query(
      `INSERT INTO mg_notifications (tenant,id,quote_id,state,body,updated_ms)
      VALUES (?,?,?,?,?,?) ON CONFLICT (tenant,id) DO NOTHING`,
      [tenant, note.id, note.quoteId, note.state, JSON.stringify(note), recordedMs],
    );
  }
}
// Open the quote's single case, or add to it.
async function compensate(
  query: Query,
  tenant: string,
  quoteId: string,
  winner: string | null,
  reason: CompensationReason,
  settlementId: string | null,
  nowMs: number,
) {
  const prior = await loadCompensation(query, tenant, quoteId);
  const kase: Compensation = prior ?? {
    id: "mgc_" + randomUUID(),
    quoteId,
    state: "open",
    winner,
    settlements: [],
    reasons: [],
  };
  kase.winner ??= winner;
  if (settlementId && !kase.settlements.includes(settlementId))
    kase.settlements.push(settlementId);
  if (!kase.reasons.includes(reason)) kase.reasons.push(reason);
  if (prior)
    await query(
      "UPDATE mg_compensations SET body=?, updated_ms=? WHERE tenant=? AND id=?",
      [JSON.stringify(kase), nowMs, tenant, kase.id],
    );
  else
    await query(
      "INSERT INTO mg_compensations (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
      [tenant, kase.id, quoteId, kase.state, JSON.stringify(kase), nowMs],
    );
}
// Apply one provider result inside the caller's transaction.
async function apply(
  query: Query,
  tenant: string,
  attempt: AttemptRecord,
  result: Result,
  nowMs: number,
): Promise<Outcome> {
  const isOpen = openStates.includes(attempt.state);
  if (result.status !== "settled" && result.status !== "late") {
    // Never regress a resolved attempt, and only a final answer takes an
    // attempt out of operator review. Late evidence only arrives settled.
    const final = result.status === "declined" || result.status === "rejected";
    if (
      !isOpen ||
      result.status === attempt.state ||
      (attempt.state === "review" && !final)
    )
      return outcomeOf(query, tenant, attempt, attempt.state);
    await save(query, tenant, attempt, result.status, nowMs);
    return outcomeOf(query, tenant, attempt, result.status);
  }
  const quote = (await loadQuote(query, tenant, attempt.quoteId))!;
  const account = accountOf(result);
  const scope = transactionScope(
    quote,
    attempt.method,
    result.transactionId,
    account,
  );
  const listed = await loadTransactions(
    query,
    quote,
    attempt.method,
    result.transactionId,
    account,
  );
  const foreign = listed.find(
    (row) => row.tenant !== tenant || row.attempt_id !== attempt.id,
  );
  // Same attempt already recorded this transfer under the wallet key or the
  // legacy payeeRef key: do not insert a second scope or a second settlement.
  if (!foreign && listed.length)
    return outcomeOf(query, tenant, attempt, attempt.state);
  if (!foreign)
    await query(
      `INSERT INTO mg_transactions (scope,tenant,quote_id,attempt_id,recorded_ms)
      VALUES (?,?,?,?,?) ON CONFLICT (scope) DO NOTHING`,
      [scope, tenant, attempt.quoteId, attempt.id, nowMs],
    );
  const [owner] = foreign
    ? [foreign]
    : await query(
        "SELECT tenant,attempt_id FROM mg_transactions WHERE scope=?",
        [scope],
      );
  if (owner.tenant !== tenant || owner.attempt_id !== attempt.id) {
    // A transaction cannot satisfy two quotes or two attempts. Keep the
    // evidence once per attempt and transaction, however often it is seen.
    await query(
      `INSERT INTO mg_provider_events (tenant,id,quote_id,state,body,updated_ms)
      VALUES (?,?,?,?,?,?) ON CONFLICT (tenant,id) DO NOTHING`,
      [
        tenant,
        "mge_" + settlementKey(attempt.id + "|" + scope).slice(4),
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
    if (isOpen) await save(query, tenant, attempt, "rejected", nowMs);
    return outcomeOf(query, tenant, attempt, isOpen ? "rejected" : attempt.state);
  }
  // One settlement row per scoped transaction: a replay of the same
  // transaction is a no-op, a different transaction is a new fact even for
  // the same attempt.
  const settlementId = settlementKey(scope);
  const [seen] = await query(
    "SELECT id FROM mg_settlements WHERE tenant=? AND id=?",
    [tenant, settlementId],
  );
  if (seen) return outcomeOf(query, tenant, attempt, attempt.state);
  const winner = await loadReceipt(query, tenant, attempt.quoteId);
  const late = result.status === "late";
  await query(
    "INSERT INTO mg_settlements (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
    [
      tenant,
      settlementId,
      attempt.quoteId,
      late ? "late" : winner ? "conflict" : "won",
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
  if (late) {
    // Money moved after the hold expired: evidence and a case, no receipt.
    if (isOpen) await save(query, tenant, attempt, "rejected", nowMs);
    await compensate(query, tenant, attempt.quoteId, winner?.id ?? null, "late_payment", settlementId, nowMs);
    return outcomeOf(query, tenant, attempt, isOpen ? "rejected" : attempt.state);
  }
  if (attempt.state !== "settled") await save(query, tenant, attempt, "settled", nowMs);
  if (winner) {
    // A second settlement: keep both facts, one winner, one case.
    await compensate(query, tenant, attempt.quoteId, winner.id, "duplicate_settlement", settlementId, nowMs);
    return { state: "settled", receipt: winner };
  }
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
  // MG-48: the delivery event commits in the same transaction as the receipt.
  const note: Notification = {
    id: "mgn_" + attempt.id,
    receiptId: attempt.id,
    quoteId: attempt.quoteId,
    resourceId: quote.resourceId,
    method: attempt.method,
    transactionId: result.transactionId,
    settledAtMs: result.settledAtMs,
    recordedMs: nowMs,
    discoveredLate: nowMs >= quote.expiresAtMs,
    state: "pending",
    updatedMs: nowMs,
  };
  await query(
    "INSERT INTO mg_notifications (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
    [tenant, note.id, attempt.quoteId, note.state, JSON.stringify(note), nowMs],
  );
  return { state: "settled", receipt };
}
function readNotification(row: Record<string, unknown>): Notification {
  return { ...JSON.parse(String(row.body)), state: String(row.state) };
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
