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
  kind: "status" | "reversed";
  result: Result;
  occurredAtMs: number;
}
export interface Adapter {
  method: string;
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
  constructor(adapters: readonly Adapter[]) {
    if (isProduction())
      throw new Error("Test providers disabled in production");
    for (const a of adapters) {
      if (this.methods.has(a.method) || typeof a.actions.verify !== "function")
        throw new Error("Invalid adapter");
      this.methods.set(a.method, Object.freeze({ ...a.actions }));
      if (a.events) this.events.set(a.method, a.events);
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
