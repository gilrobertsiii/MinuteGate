import { createHash } from "node:crypto";
import { identifier, openStates } from "./core.js";
import type { Query } from "./store.js";

// MG-49: operator evidence for one merchant and environment. Every field is a
// count, an age or an ID: no credentials, grants, proofs, payment URLs,
// start keys, references or customer data.
export interface MethodMetrics {
  openAttempts: number;
  oldestOpenMs: number | null;
  reviewAttempts: number;
  quotesWithRetries: number;
  duplicateSettlements: number;
  lateSettlements: number;
  reversedSettlements: number;
  reusedTransactions: number;
  paidUndelivered: number;
  oldestUndeliveredMs: number | null;
  lostDeliveries: number;
  openRefunds: number;
  oldestRefundMs: number | null;
  manualReviewRefunds: number;
}
export interface Metrics {
  environment: string;
  atMs: number;
  methods: Record<string, MethodMetrics>;
}
const blank = (): MethodMetrics => ({
  openAttempts: 0,
  oldestOpenMs: null,
  reviewAttempts: 0,
  quotesWithRetries: 0,
  duplicateSettlements: 0,
  lateSettlements: 0,
  reversedSettlements: 0,
  reusedTransactions: 0,
  paidUndelivered: 0,
  oldestUndeliveredMs: null,
  lostDeliveries: 0,
  openRefunds: 0,
  oldestRefundMs: null,
  manualReviewRefunds: 0,
});
const older = (a: number | null, age: number) => (a === null ? age : Math.max(a, age));
const body = (row: Record<string, unknown>) => JSON.parse(String(row.body));
export async function metrics(query: Query, tenant: string, nowMs: number): Promise<Metrics> {
  // A Map, so a method named like an Object.prototype member ("constructor",
  // "toString") gets its own counters and never touches a shared object.
  const byMethod = new Map<string, MethodMetrics>();
  const m = (method: string) => {
    let x = byMethod.get(method);
    if (!x) byMethod.set(method, (x = blank()));
    return x;
  };
  const perQuote = new Map<string, { method: string; n: number }>();
  for (const row of await query("SELECT state, body FROM mg_attempts WHERE tenant=?", [tenant])) {
    const a = body(row);
    const x = m(a.method);
    if (openStates.includes(a.state)) {
      x.openAttempts++;
      x.oldestOpenMs = older(x.oldestOpenMs, nowMs - a.createdMs);
    }
    if (a.state === "review") x.reviewAttempts++;
    const q = perQuote.get(a.quoteId) ?? { method: a.method, n: 0 };
    q.n++;
    perQuote.set(a.quoteId, q);
  }
  for (const q of perQuote.values()) if (q.n > 1) m(q.method).quotesWithRetries++;
  for (const row of await query("SELECT state, body FROM mg_settlements WHERE tenant=?", [tenant])) {
    const x = m(body(row).method);
    if (row.state === "conflict") x.duplicateSettlements++;
    if (row.state === "late") x.lateSettlements++;
    if (row.state === "reversed") x.reversedSettlements++;
  }
  const attemptMethod = new Map<string, string>();
  for (const row of await query("SELECT id, body FROM mg_attempts WHERE tenant=?", [tenant]))
    attemptMethod.set(String(row.id), body(row).method);
  for (const row of await query(
    "SELECT body FROM mg_provider_events WHERE tenant=? AND state='transaction_reused'",
    [tenant],
  ))
    m(attemptMethod.get(body(row).attemptId) ?? "unknown").reusedTransactions++;
  for (const row of await query("SELECT state, body FROM mg_notifications WHERE tenant=?", [tenant])) {
    const n = body(row);
    const x = m(n.method);
    if (row.state === "pending") {
      x.paidUndelivered++;
      x.oldestUndeliveredMs = older(x.oldestUndeliveredMs, nowMs - n.recordedMs);
    }
    if (row.state === "lost") x.lostDeliveries++;
  }
  for (const row of await query(
    "SELECT state, body FROM mg_refunds WHERE tenant=? AND state NOT IN ('confirmed','failed')",
    [tenant],
  )) {
    const r = body(row);
    const x = m(r.method);
    x.openRefunds++;
    x.oldestRefundMs = older(x.oldestRefundMs, nowMs - r.createdMs);
    if (row.state === "manual_review") x.manualReviewRefunds++;
  }
  // Object.fromEntries defines own data properties: no prototype setter runs.
  return { environment: JSON.parse(tenant)[1], atMs: nowMs, methods: Object.fromEntries(byMethod) };
}
const mark = (value: string) => "fp#" + createHash("sha256").update(value).digest("hex").slice(0, 8);
// One checkout's path from quote to attempts, receipt, delivery and refunds.
export async function trace(query: Query, tenant: string, by: { quoteId?: string; resourceId?: string }) {
  let quoteRow: Record<string, unknown> | undefined;
  if (by.quoteId)
    [quoteRow] = await query("SELECT id, body FROM mg_quotes WHERE tenant=? AND id=?", [
      tenant,
      identifier(by.quoteId),
    ]);
  else if (by.resourceId) {
    // Every quote is stored as readQuote's JSON, where resourceId is always
    // followed by amountMinor. This depends on the key order terms() in
    // core.ts builds (JSON.stringify keeps insertion order); a test in
    // test/ops-followups.test.ts pins it, so a reorder fails there first. A LIKE on that text finds candidates in the
    // whole table (not only the latest 1,000); each is then parsed and
    // compared exactly, the most recent first. No index or migration needed.
    const resourceId = identifier(by.resourceId);
    const needle = '"resourceId":' + JSON.stringify(resourceId) + ',"amountMinor":';
    const pattern = "%" + needle.replace(/#/g, "##").replace(/%/g, "#%").replace(/_/g, "#_") + "%";
    quoteRow = (
      await query(
        "SELECT id, body FROM mg_quotes WHERE tenant=? AND body LIKE ? ESCAPE '#' ORDER BY expires_ms DESC LIMIT 1000",
        [tenant, pattern],
      )
    ).find((r) => body(r).resourceId === resourceId);
  }
  if (!quoteRow) return null;
  const q = body(quoteRow);
  const quoteId = String(quoteRow.id);
  const rows = (table: string) =>
    query(`SELECT state, body FROM mg_${table} WHERE tenant=? AND quote_id=?`, [tenant, quoteId]);
  const attempts = (await rows("attempts")).map((r) => {
    const a = body(r);
    return {
      id: a.id,
      method: a.method,
      state: a.state,
      createdMs: a.createdMs,
      updatedMs: a.updatedMs,
      retries: a.retries ?? 0,
      nextAction: a.nextAction ?? null,
    };
  });
  const [receiptRow] = await rows("receipts");
  const receipt = receiptRow
    ? (({ id, method, transactionId, settledAtMs }) => ({ id, method, transactionId, settledAtMs }))(body(receiptRow))
    : null;
  const settlements = (
    await query("SELECT id, state, body FROM mg_settlements WHERE tenant=? AND quote_id=?", [tenant, quoteId])
  ).map((r) => ({ id: String(r.id), state: String(r.state), method: body(r).method, transactionId: body(r).transactionId }));
  const [noteRow] = await rows("notifications");
  const delivery = noteRow
    ? (({ id, state, discoveredLate, recordedMs, updatedMs }) => ({ id, state, discoveredLate, recordedMs, updatedMs }))(
        body(noteRow),
      )
    : null;
  const [kase] = await query("SELECT id, body FROM mg_compensations WHERE tenant=? AND quote_id=?", [tenant, quoteId]);
  const refunds = (await rows("refunds")).map((r) => {
    const x = body(r);
    return {
      id: x.id,
      settlementId: x.settlementId,
      state: x.state,
      amountMinor: x.amountMinor,
      reason: x.reason,
      compensationId: x.compensationId,
      evidence: x.evidence ? { kind: x.evidence.kind, reference: mark(x.evidence.reference) } : null,
      ...(x.rate ? { rate: x.rate } : {}),
      audit: x.audit,
      createdMs: x.createdMs,
      updatedMs: x.updatedMs,
    };
  });
  return {
    quote: {
      id: quoteId,
      resourceId: q.resourceId,
      amountMinor: q.amountMinor,
      currency: q.currency,
      expiresAtMs: q.expiresAtMs,
      methods: (q.offers as Array<{ method: string }>).map((o) => o.method),
    },
    attempts,
    receipt,
    settlements,
    delivery,
    compensation: kase ? { id: String(kase.id), reasons: body(kase).reasons ?? [] } : null,
    refunds,
  };
}
