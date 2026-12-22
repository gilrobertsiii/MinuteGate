import { isProduction } from "../env.js";
import { readQuote, select, type Quote, type State } from "./core.js";
export type Capability =
  "initiate" | "approve" | "verify" | "capture" | "lookup" | "refund";
export type Result =
  | { status: Exclude<State, "settled"> }
  | {
      status: "settled";
      quoteId: string;
      payeeRef: string;
      amountMinor: number;
      currency: "USD";
      transactionId: string;
      settledAtMs: number;
    };
export interface Adapter {
  method: string;
  actions: Partial<
    Record<Capability, (quote: Quote, reference: string) => Promise<Result>>
  >;
}
export class Registry {
  private readonly methods = new Map<string, Adapter["actions"]>();
  constructor(adapters: readonly Adapter[]) {
    if (isProduction())
      throw new Error("Test providers disabled in production");
    for (const a of adapters) {
      if (this.methods.has(a.method) || typeof a.actions.verify !== "function")
        throw new Error("Invalid adapter");
      this.methods.set(a.method, Object.freeze({ ...a.actions }));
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
    if (r?.status === "settled") {
      if (
        r.quoteId !== q.quoteId ||
        r.payeeRef !== target.payeeRef ||
        r.amountMinor !== q.amountMinor ||
        r.currency !== q.currency ||
        typeof r.transactionId !== "string" ||
        !r.transactionId.trim() ||
        !Number.isSafeInteger(r.settledAtMs) ||
        r.settledAtMs <= 0 ||
        r.settledAtMs > Date.now() ||
        r.settledAtMs >= q.expiresAtMs
      )
        return { status: "rejected" };
      return r;
    }
    return r &&
      ["unavailable", "pending", "declined", "rejected"].includes(r.status)
      ? r
      : { status: "unavailable" };
  }
}
