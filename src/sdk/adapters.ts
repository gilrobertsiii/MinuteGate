import { isProduction } from "../env.js";
import {
  readQuote,
  select,
  type Destination,
  type Environment,
  type Quote,
  type State,
} from "./core.js";
export type Capability =
  "initiate" | "approve" | "verify" | "capture" | "lookup" | "refund";
export interface Settlement {
  // "late": the payment matches the quote but settled after its hold expired.
  status: "settled" | "late";
  quoteId: string;
  payeeRef: string;
  amountMinor: number;
  currency: "USD";
  transactionId: string;
  settledAtMs: number;
  // The attempt start key this payment was made for, when the provider can
  // tell (a proof that carries it). Evidence naming another attempt's start
  // key never settles this one.
  startKey?: string;
  // Canonical provider account. For USDC this is the normalized recipient
  // wallet, so two payeeRef aliases of one address cannot both take a receipt
  // from the same transfer. When omitted, uniqueness stays on payeeRef.
  account?: string;
}
export type Result = { status: Exclude<State, "settled"> } | Settlement;
// MG-47: an authenticated provider event, after the adapter checked its
// signature. The SDK still checks environment, account and attempt.
export interface ProviderEvent {
  id: string;
  account: string;
  environment: Environment;
  startKey: string;
  // Any other kind is rejected by ingest.
  kind: "status" | "reversed";
  result: Result;
  // When the provider says the event happened. Informational only: the SDK
  // does not order or expire events by it, because a provider's clock is not
  // evidence. Ordering comes from state (a resolved attempt never regresses)
  // and payment time from result.settledAtMs, checked against the hold.
  occurredAtMs: number;
}
// MG-51: a provider that can return money. Keyed by the refund ID, so a
// repeated submit never refunds twice. Methods without it go to manual review.
export interface RefundRequest {
  refundId: string;
  transactionId: string;
  amountMinor: number;
  currency: "USD";
}
export interface RefundAnswer {
  state: "submitted" | "confirmed" | "failed" | "manual";
  // The provider's own reference, required as evidence for "confirmed".
  providerRef?: string;
}
export interface Adapter {
  method: string;
  refunds?: {
    submit(quote: Quote, request: RefundRequest): Promise<RefundAnswer>;
    lookup(quote: Quote, request: RefundRequest): Promise<RefundAnswer>;
  };
  actions: Partial<
    Record<Capability, (quote: Quote, reference: string) => Promise<Result>>
  >;
  // Return the event only when its signature and account context are valid.
  events?: {
    authenticate(
      payload: string,
      signature: string,
    ): Promise<ProviderEvent | null>;
  };
}
export class Registry {
  private readonly methods = new Map<string, Adapter["actions"]>();
  private readonly events = new Map<string, NonNullable<Adapter["events"]>>();
  private readonly refunders = new Map<string, NonNullable<Adapter["refunds"]>>();
  constructor(adapters: readonly Adapter[]) {
    if (isProduction())
      throw new Error("Test providers disabled in production");
    for (const a of adapters) {
      if (this.methods.has(a.method) || typeof a.actions.verify !== "function")
        throw new Error("Invalid adapter");
      this.methods.set(a.method, Object.freeze({ ...a.actions }));
      if (a.events) this.events.set(a.method, a.events);
      if (a.refunds) this.refunders.set(a.method, a.refunds);
    }
  }
  supports(method: string, op: Capability) {
    const actions = this.methods.get(method);
    return (
      !!actions &&
      Object.hasOwn(actions, op) &&
      typeof actions[op] === "function"
    );
  }
  async run(
    op: Capability,
    input: Quote,
    method: string,
    reference: string,
  ): Promise<Result | { status: "unsupported" }> {
    const q = readQuote(input);
    // Permit reconciliation of expired quotes, never a new payment.
    const target = select(
      q,
      method,
      ["lookup", "refund", "verify"].includes(op) ? 0 : Date.now(),
    );
    if (!this.supports(method, op)) return { status: "unsupported" };
    let r: Result;
    try {
      r = await this.methods.get(method)![op]!(q, reference);
    } catch {
      return { status: "unavailable" };
    }
    return this.check(q, target, r);
  }
  // Validate a provider answer against the frozen offer. A matching payment
  // after the hold expired is "late" evidence, never a receipt.
  check(q: Quote, target: Destination, r: Result): Result {
    if (r?.status === "settled" || r?.status === "late") {
      if (
        r.quoteId !== q.quoteId ||
        r.payeeRef !== target.payeeRef ||
        r.amountMinor !== q.amountMinor ||
        r.currency !== q.currency ||
        typeof r.transactionId !== "string" ||
        !r.transactionId.trim() ||
        !Number.isSafeInteger(r.settledAtMs) ||
        r.settledAtMs <= 0 ||
        r.settledAtMs > Date.now()
      )
        return { status: "rejected" };
      return {
        ...r,
        status: r.settledAtMs >= q.expiresAtMs ? "late" : "settled",
      };
    }
    return r &&
      ["unavailable", "pending", "declined", "rejected"].includes(r.status)
      ? r
      : { status: "unavailable" };
  }
  refundable(method: string) {
    return this.refunders.has(method);
  }
  // Ask the provider about a refund. Any failure or malformed answer is
  // "unavailable": the refund stays where it was and reconciles later.
  async refund(
    op: "submit" | "lookup",
    quote: Quote,
    method: string,
    request: RefundRequest,
  ): Promise<RefundAnswer | { state: "unavailable" }> {
    const r = this.refunders.get(method);
    if (!r) return { state: "unavailable" };
    let a: RefundAnswer;
    try {
      a = await r[op](readQuote(quote), request);
    } catch {
      return { state: "unavailable" };
    }
    if (!a || !["submitted", "confirmed", "failed", "manual"].includes(a.state))
      return { state: "unavailable" };
    if (a.state === "confirmed") {
      if (typeof a.providerRef !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(a.providerRef))
        return { state: "unavailable" };
      return { state: "confirmed", providerRef: a.providerRef };
    }
    return { state: a.state };
  }
  // Authenticate a raw provider event. Any failure is a rejection.
  async authenticate(
    method: string,
    payload: string,
    signature: string,
  ): Promise<ProviderEvent | null> {
    const events = this.events.get(method);
    if (!events) return null;
    try {
      return (await events.authenticate(payload, signature)) ?? null;
    } catch {
      return null;
    }
  }
}
