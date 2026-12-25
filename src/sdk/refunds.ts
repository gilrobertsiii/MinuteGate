import { createHash } from "node:crypto";
import { identifier, readQuote, type Quote } from "./core.js";
import type { Query } from "./store.js";

// MG-51: a refund ledger in mg_refunds (created by migration step 2, so no new
// DDL). Every change runs inside the tenant's store transaction, which
// serializes concurrent refunds, so partial refunds can never add up past
// what one settlement collected. The SDK never decides cancellation or tax:
// the merchant asks, with an approval, and the SDK executes and records.
export type RefundState = "requested" | "submitted" | "confirmed" | "failed" | "manual_review";
export type RefundReason =
  | "cancellation"
  | "partial_cancellation"
  | "duplicate_settlement"
  | "late_payment"
  | "inventory_lost"
  | "goodwill";
const reasons: readonly string[] = [
  "cancellation",
  "partial_cancellation",
  "duplicate_settlement",
  "late_payment",
  "inventory_lost",
  "goodwill",
];
export interface RefundAudit {
  atMs: number;
  state: RefundState;
  actor: "merchant" | "provider" | "operator";
  // A short fingerprint of a reference, never the reference or provider text.
  ref?: string;
}
export interface Refund {
  id: string;
  quoteId: string;
  settlementId: string;
  method: string;
  transactionId: string;
  amountMinor: number;
  reason: RefundReason;
  approvedBy: string;
  // Set when the settlement is part of a compensation case (MG-41).
  compensationId: string | null;
  state: RefundState;
  // Evidence for "confirmed": the provider's reference, or the operator's.
  evidence: null | { kind: "provider" | "manual"; reference: string; operator?: string };
  audit: RefundAudit[];
  createdMs: number;
  updatedMs: number;
}
export interface RefundInput {
  settlementId: string;
  amountMinor: number;
  reason: RefundReason;
  approvedBy: string;
}
const fingerprint = (ref: string) =>
  "ref#" + createHash("sha256").update(ref).digest("hex").slice(0, 8);
export const refundId = (tenant: string, requestKey: string) =>
  "mgr_" + createHash("sha256").update(tenant + "|" + requestKey).digest("hex").slice(0, 32);
const read = (row: Record<string, unknown>) => JSON.parse(String(row.body)) as Refund;
const write = (query: Query, tenant: string, r: Refund) =>
  query("UPDATE mg_refunds SET state=?, body=?, updated_ms=? WHERE tenant=? AND id=?", [
    r.state,
    JSON.stringify(r),
    r.updatedMs,
    tenant,
    r.id,
  ]);
// Re-read settlement state in the same store transaction. A reversal after the
// refund was requested must not be submitted or operator-confirmed.
async function refuseReversed(query: Query, tenant: string, settlementId: string) {
  const [row] = await query("SELECT state FROM mg_settlements WHERE tenant=? AND id=?", [
    tenant,
    settlementId,
  ]);
  if (row?.state === "reversed") throw new Error("Settlement reversed");
}
// Start a refund, or resume the one this request key already started.
export async function requestRefund(
  query: Query,
  tenant: string,
  requestKey: string,
  input: RefundInput,
  nowMs: number,
): Promise<Refund> {
  identifier(requestKey);
  const settlementId = identifier(input.settlementId);
  const approvedBy = identifier(input.approvedBy);
  if (!reasons.includes(input.reason)) throw new Error("Invalid refund reason");
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)
    throw new Error("Invalid refund amount");
  const id = refundId(tenant, requestKey);
  const [prior] = await query("SELECT body FROM mg_refunds WHERE tenant=? AND id=?", [tenant, id]);
  if (prior) {
    const r = read(prior);
    if (
      r.settlementId !== settlementId ||
      r.amountMinor !== input.amountMinor ||
      r.reason !== input.reason ||
      r.approvedBy !== approvedBy
    )
      throw new Error("Request key conflict");
    if (r.state === "requested") await refuseReversed(query, tenant, r.settlementId);
    return r;
  }
  const [row] = await query(
    "SELECT quote_id, state, body FROM mg_settlements WHERE tenant=? AND id=?",
    [tenant, settlementId],
  );
  if (!row) throw new Error("Unknown settlement");
  if (row.state === "reversed") throw new Error("Settlement reversed");
  // Duplicate and late refunds return the extra money, never the winner's.
  if (input.reason === "duplicate_settlement" && row.state !== "conflict")
    throw new Error("Not a duplicate settlement");
  if (input.reason === "late_payment" && row.state !== "late")
    throw new Error("Not a late settlement");
  const body = JSON.parse(String(row.body)) as { method: string; transactionId: string };
  const [q] = await query("SELECT body FROM mg_quotes WHERE tenant=? AND id=?", [
    tenant,
    String(row.quote_id),
  ]);
  const quote: Quote = readQuote(JSON.parse(String(q.body)));
  // Every settled result equals the quote price (Registry.check).
  const collected = quote.amountMinor;
  const taken = (
    await query("SELECT body FROM mg_refunds WHERE tenant=? AND quote_id=? AND state<>'failed'", [
      tenant,
      quote.quoteId,
    ])
  )
    .map(read)
    .filter((r) => r.settlementId === settlementId)
    .reduce((n, r) => n + r.amountMinor, 0);
  if (taken + input.amountMinor > collected) throw new Error("Refund exceeds collected amount");
  const [kase] = await query("SELECT id, body FROM mg_compensations WHERE tenant=? AND quote_id=?", [
    tenant,
    quote.quoteId,
  ]);
  // Trace the refund to the quote's case when it returns this settlement's
  // extra money, or answers the case's own reason (such as lost inventory).
  const caseReasons = ["duplicate_settlement", "late_payment", "inventory_lost"];
  const inCase =
    !!kase &&
    (((JSON.parse(String(kase.body)).settlements as string[] | undefined) ?? []).includes(settlementId) ||
      caseReasons.includes(input.reason));
  const refund: Refund = {
    id,
    quoteId: quote.quoteId,
    settlementId,
    method: body.method,
    transactionId: body.transactionId,
    amountMinor: input.amountMinor,
    reason: input.reason,
    approvedBy,
    compensationId: inCase ? String(kase.id) : null,
    state: "requested",
    evidence: null,
    audit: [{ atMs: nowMs, state: "requested", actor: "merchant" }],
    createdMs: nowMs,
    updatedMs: nowMs,
  };
  await query(
    "INSERT INTO mg_refunds (tenant,id,quote_id,state,body,updated_ms) VALUES (?,?,?,?,?,?)",
    [tenant, id, quote.quoteId, refund.state, JSON.stringify(refund), nowMs],
  );
  return refund;
}
const allowed: Record<RefundState, RefundState[]> = {
  requested: ["submitted", "manual_review", "failed"],
  submitted: ["confirmed", "failed", "manual_review"],
  manual_review: ["confirmed", "failed"],
  confirmed: [],
  failed: [],
};
// Move a refund forward. Returns whether this call made the change, so only
// one caller ever submits to a provider.
export async function moveRefund(
  query: Query,
  tenant: string,
  id: string,
  to: RefundState,
  actor: RefundAudit["actor"],
  nowMs: number,
  evidence?: Refund["evidence"],
): Promise<{ refund: Refund; changed: boolean }> {
  const [row] = await query("SELECT body FROM mg_refunds WHERE tenant=? AND id=?", [
    tenant,
    identifier(id),
  ]);
  if (!row) throw new Error("Unknown refund");
  const r = read(row);
  if (r.state === to || !allowed[r.state].includes(to)) return { refund: r, changed: false };
  // No refund receipt without provider or authorized manual evidence.
  if (to === "confirmed" && !evidence) throw new Error("Evidence required");
  if (evidence) {
    identifier(evidence.reference);
    if (evidence.operator !== undefined) identifier(evidence.operator);
    // Manual evidence always names the operator who resolved the review.
    if (
      evidence.kind === "manual" &&
      (actor !== "operator" || r.state !== "manual_review" || evidence.operator === undefined)
    )
      throw new Error("Manual evidence needs an operator and manual review");
  }
  // submitted / requested->manual_review / operator confirm: never after a reversal.
  // manual_review->failed and provider confirm of an already-submitted refund still go.
  if (
    (r.state === "requested" && (to === "submitted" || to === "manual_review")) ||
    (r.state === "manual_review" && to === "confirmed" && actor === "operator")
  )
    await refuseReversed(query, tenant, r.settlementId);
  const next: Refund = {
    ...r,
    state: to,
    evidence: to === "confirmed" ? evidence! : r.evidence,
    audit: [
      ...r.audit,
      { atMs: nowMs, state: to, actor, ...(evidence ? { ref: fingerprint(evidence.reference) } : {}) },
    ],
    updatedMs: nowMs,
  };
  await write(query, tenant, next);
  return { refund: next, changed: true };
}
export async function getRefund(query: Query, tenant: string, id: string) {
  const [row] = await query("SELECT body FROM mg_refunds WHERE tenant=? AND id=?", [
    tenant,
    identifier(id),
  ]);
  return row ? read(row) : null;
}
export async function listRefunds(query: Query, tenant: string, quoteId: string) {
  return (
    await query("SELECT body FROM mg_refunds WHERE tenant=? AND quote_id=? ORDER BY updated_ms, id", [
      tenant,
      identifier(quoteId),
    ])
  ).map(read);
}
export async function listSettlements(query: Query, tenant: string, quoteId: string) {
  return (
    await query("SELECT id, state, body FROM mg_settlements WHERE tenant=? AND quote_id=? ORDER BY id", [
      tenant,
      identifier(quoteId),
    ])
  ).map((row) => {
    const b = JSON.parse(String(row.body));
    return {
      id: String(row.id),
      state: String(row.state) as "won" | "conflict" | "late" | "reversed",
      attemptId: String(b.attemptId),
      method: String(b.method),
      transactionId: String(b.transactionId),
    };
  });
}
