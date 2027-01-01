export type Environment = "demo" | "test";
export interface Destination {
  readonly method: string;
  readonly payeeRef: string;
  readonly network: string;
  readonly asset: string;
  readonly conversion: string;
}
export interface Terms {
  readonly resourceId: string;
  readonly amountMinor: number;
  readonly currency: "USD";
  readonly expiresAtMs: number;
}
export interface Quote extends Terms {
  readonly version: "0.2";
  readonly quoteId: string;
  readonly billerId: string;
  readonly environment: Environment;
  readonly retryUrl: string;
  readonly offers: readonly Destination[];
}
export interface Attempt {
  id: string;
  quoteId: string;
  method: string;
}
export interface Receipt extends Attempt {
  transactionId: string;
  settledAtMs: number;
}
export type State =
  "pending" | "unavailable" | "declined" | "rejected" | "settled";
// "started" means a provider call may have begun. Started, pending,
// unavailable and review attempts are open: each blocks any new payable
// attempt on the quote until reconciliation or an operator resolves it.
export type AttemptState = "started" | "review" | State;
export const openStates: readonly AttemptState[] = [
  "started",
  "pending",
  "unavailable",
  "review",
];
export interface AttemptRecord extends Attempt {
  // Stable provider idempotency key, issued once per logical attempt.
  startKey: string;
  state: AttemptState;
  createdMs: number;
  updatedMs: number;
  // MG-47: reconciliation tries so far and what happens next.
  retries?: number;
  nextAction?: "reconcile" | "operator_review";
}
export interface Begun {
  attempt: AttemptRecord;
  // Present when the quote is already paid: retries get the original receipt.
  receipt: Receipt | null;
}
export interface Outcome {
  state: AttemptState;
  receipt: Receipt | null;
  // True when a provider event was a replay and changed nothing.
  duplicate?: boolean;
}
export type CompensationReason =
  | "duplicate_settlement"
  | "late_payment"
  | "reversed"
  | "reversal_unmatched"
  | "inventory_lost";
// One open case per quote collects everything that needs money returned or
// an operator: extra settlements, late payments, reversals, lost inventory.
export interface Compensation {
  id: string;
  quoteId: string;
  state: "open";
  // The winning receipt's attempt ID, if the quote has one.
  winner: string | null;
  // IDs of the settlements involved (mg_settlements rows).
  settlements: string[];
  reasons: CompensationReason[];
}
export type Delivery = "pending" | "delivered" | "lost";
// MG-48: one replayable delivery event per receipt, committed with it.
export interface Notification {
  id: string;
  receiptId: string;
  quoteId: string;
  resourceId: string;
  method: string;
  transactionId: string;
  settledAtMs: number;
  recordedMs: number;
  // Paid in time, but only learned about after the hold expired.
  discoveredLate: boolean;
  state: Delivery;
  updatedMs: number;
}
// Paid and delivered are separate facts. Nothing here confirms a booking:
// the merchant does that when it acknowledges delivery.
export interface PaymentStatus {
  quoteId: string;
  paid: boolean;
  receiptId: string | null;
  delivery: Delivery | null;
  discoveredLate: boolean;
  compensation: CompensationReason[] | null;
}
export interface PaymentService {
  issue(input: Terms, requestKey: string): Promise<Quote>;
  begin(quoteId: string, method: string, requestKey: string): Promise<Begun>;
  initiate(attemptId: string): Promise<Outcome>;
  verify(attemptId: string, proof: string): Promise<Outcome>;
  reconcile(attemptId: string): Promise<Outcome>;
  receipt(quoteId: string): Promise<Receipt | null>;
  refund(
    input: { receiptId: string; amountMinor: number },
    requestKey: string,
  ): Promise<"pending" | "confirmed" | "manual" | "failed">;
}
export function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
  )
    throw new TypeError("Invalid identifier");
  return value;
}
export function exact(
  input: unknown,
  fields: string[],
): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== fields.length ||
    fields.some((k) => !Object.hasOwn(input, k))
  )
    throw new TypeError("Invalid fields");
  return input as Record<string, unknown>;
}
const termKeys = ["resourceId", "amountMinor", "currency", "expiresAtMs"];
function terms(obj: Record<string, unknown>): Terms {
  const { resourceId, amountMinor, currency, expiresAtMs } = obj;
  if (
    currency !== "USD" ||
    typeof amountMinor !== "number" ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor <= 0 ||
    typeof expiresAtMs !== "number" ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= 0 ||
    expiresAtMs > 8640000000000000
  )
    throw new TypeError("Invalid terms");
  // Key order is load-bearing: stored quotes are this JSON, and
  // trace({ resourceId }) in ops.ts searches it for
  // '"resourceId":<id>,"amountMinor":' (pinned by a test in
  // test/ops-followups.test.ts). Keep resourceId first, amountMinor next.
  return {
    resourceId: identifier(resourceId),
    amountMinor,
    currency,
    expiresAtMs,
  };
}
export function readTerms(input: unknown): Terms {
  return terms(exact(input, termKeys));
}
export function destination(input: unknown): Destination {
  const { method, payeeRef, network, asset, conversion } = exact(input, [
    "method",
    "payeeRef",
    "network",
    "asset",
    "conversion",
  ]);
  return Object.freeze({
    method: identifier(method),
    payeeRef: identifier(payeeRef),
    network: identifier(network),
    asset: identifier(asset),
    conversion: identifier(conversion),
  });
}
// Reconstruct in stable field order before comparing approvals or persisting.
export function readQuote(input: unknown): Quote {
  const obj = exact(input, [
    ...termKeys,
    "version",
    "quoteId",
    "environment",
    "billerId",
    "retryUrl",
    "offers",
  ]);
  const { version, quoteId, environment, billerId, retryUrl, offers } = obj;
  if (
    version !== "0.2" ||
    (environment !== "test" && environment !== "demo") ||
    typeof retryUrl !== "string" ||
    retryUrl.length > 2048 ||
    !Array.isArray(offers) ||
    !offers.length ||
    offers.length > 16
  )
    throw new TypeError("Invalid quote");
  const url = new URL(retryUrl);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.href !== retryUrl
  )
    throw new TypeError("Invalid retry URL");
  const rows = Array.from(offers, destination);
  if (new Set(rows.map((o) => o.method)).size !== rows.length)
    throw new TypeError("Duplicate method");
  return Object.freeze({
    version,
    quoteId: identifier(quoteId),
    billerId: identifier(billerId),
    environment,
    ...terms(obj),
    retryUrl,
    offers: Object.freeze(rows),
  });
}
export function select(
  quote: Quote,
  method: string,
  now = Date.now(),
): Destination {
  if (quote.expiresAtMs <= now) throw new Error("Expired quote");
  const chosen = quote.offers.find((o) => o.method === method);
  if (!chosen) throw new Error("Method not offered");
  return chosen;
}
