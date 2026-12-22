import { randomUUID } from "node:crypto";
import {
  destination,
  identifier,
  openStates,
  readQuote,
  readTerms,
  type Destination,
  type Environment,
  type Terms,
} from "./core.js";
import { type Store, tenantKey } from "./store.js";
import { type Capability, type Registry, type Result } from "./adapters.js";

export interface Merchant {
  billerId: string;
  environment: Environment;
  retryBase: string;
  destinations: readonly Destination[];
}
export interface ServiceOptions {
  // A provider call slower than this counts as an unknown outcome.
  providerTimeoutMs?: number;
  // Upper bound on logical attempts per quote.
  maxAttempts?: number;
}
// Resolve the session using trusted application code, never the checkout body.
export async function merchantService(
  authenticate: () => Promise<Merchant | null>,
  store: Store,
  registry: Registry,
  capacity = 10000,
  options: ServiceOptions = {},
) {
  const { providerTimeoutMs = 15000, maxAttempts = 20 } = options;
  if (
    !Number.isSafeInteger(providerTimeoutMs) ||
    providerTimeoutMs <= 0 ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts <= 0
  )
    throw new Error("Invalid service options");
  const merchant = await authenticate();
  if (!merchant) throw new Error("Unauthenticated merchant");
  const { billerId, environment, retryBase } = merchant;
  const tenant = tenantKey(billerId, environment);
  if (
    !retryBase.endsWith("/") ||
    !retryBase.startsWith("https://") ||
    new URL(retryBase).href !== retryBase ||
    /[?#]/.test(retryBase)
  )
    throw new Error("Invalid merchant origin");
  const offers = merchant.destinations
    .map(destination)
    .filter((d) => registry.supports(d.method, "verify"));
  if (!offers.length) throw new Error("No payment method");
  const lookup = (id: string) => store.get(tenant, identifier(id));
  // Call the provider with no transaction open, then record the result.
  async function advance(
    attemptId: string,
    op: Capability,
    reference: (startKey: string) => string,
  ) {
    const attempt = await store.attempt(tenant, identifier(attemptId));
    if (!attempt) throw new Error("Unknown attempt");
    const resolved = !openStates.includes(attempt.state);
    // Resolved attempts only accept late evidence through reconciliation.
    if (attempt.state === "settled" || (resolved && op !== "lookup"))
      return {
        state: attempt.state,
        receipt: await store.receipt(tenant, attempt.quoteId),
      };
    // A paid quote never starts another collection. Only reconciliation may
    // still ask the provider, so a second payment is recorded, not lost.
    if (op !== "lookup") {
      const paid = await store.receipt(tenant, attempt.quoteId);
      if (paid) return { state: attempt.state, receipt: paid };
    }
    const quote = await lookup(attempt.quoteId);
    if (!quote) throw new Error("Unknown quote");
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<Result>((resolve) => {
      timer = setTimeout(
        () => resolve({ status: "unavailable" }),
        providerTimeoutMs,
      );
    });
    let result: Result | { status: "unsupported" };
    try {
      result = await Promise.race([
        registry.run(op, quote, attempt.method, reference(attempt.startKey)),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (result.status === "unsupported")
      return {
        state: attempt.state,
        receipt: await store.receipt(tenant, attempt.quoteId),
      };
    return store.record(tenant, attempt.id, result, Date.now());
  }
  return {
    async dispatch(
      quoteId: string,
      method: string,
      op: import("./adapters.js").Capability,
      reference: string,
    ) {
      const stored = await lookup(quoteId);
      if (!stored) throw new Error("Unknown quote");
      return registry.run(op, stored, method, reference);
    },
    issue(input: Terms, key: string) {
      const terms = readTerms(input);
      const q = readQuote({
        ...terms,
        version: "0.2",
        quoteId: "mg_" + randomUUID(),
        billerId,
        environment,
        offers,
        retryUrl: retryBase + encodeURIComponent(terms.resourceId),
      });
      return store.issue(q, key, capacity);
    },
    get: (id: string) => store.get(tenant, identifier(id)),
    // Claim one logical attempt and its provider start key before any I/O.
    begin(quoteId: string, method: string, requestKey: string) {
      return store.begin(tenant, {
        quoteId: identifier(quoteId),
        method: identifier(method),
        requestKey: identifier(requestKey),
        nowMs: Date.now(),
        maxAttempts,
      });
    },
    attempt: (id: string) => store.attempt(tenant, identifier(id)),
    initiate: (attemptId: string) =>
      advance(attemptId, "initiate", (startKey) => startKey),
    verify: (attemptId: string, proof: string) =>
      advance(attemptId, "verify", () => proof),
    reconcile: (attemptId: string) =>
      advance(attemptId, "lookup", (startKey) => startKey),
    receipt: (quoteId: string) => store.receipt(tenant, identifier(quoteId)),
    compensation: (quoteId: string) =>
      store.compensation(tenant, identifier(quoteId)),
    prune: (beforeMs: number) => store.prune(tenant, beforeMs),
  };
}
