import { randomUUID } from "node:crypto";
import { isProduction } from "../env.js";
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
import {
  type Capability,
  type RefundAnswer,
  type Registry,
  type Result,
} from "./adapters.js";
import type { Refund, RefundInput } from "./refunds.js";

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
  // MG-47: first reconciliation check after a start, doubled on each retry.
  reconcileBaseMs?: number;
  // Unresolved after this many checks: the attempt moves to operator review.
  maxReconcileRetries?: number;
  // MG-49 rollback switch: while true, no new quote, attempt or provider
  // start. Verification, reconciliation, events, delivery and refunds go on.
  // Read on every call and held in this process only: every instance must be
  // given the same switch, and it must be supplied again after a restart.
  paused?: () => boolean | Promise<boolean>;
  // MG-51 S1: `approvedBy` and the operator are labels, not identities. The
  // host must authenticate whoever asks (D3: FanParking approves every
  // refund). These hooks let it refuse inside the SDK call too; anything but
  // `true` refuses before any state changes. Default: allow, as before.
  authorizeRefund?: (ask: {
    requestKey: string;
    input: RefundInput;
  }) => boolean | Promise<boolean>;
  authorizeOperator?: (ask: {
    refund: Refund;
    outcome: "confirmed" | "failed";
    operator: string;
  }) => boolean | Promise<boolean>;
  // MG-51 S2: check an operator's manual reference (the payment hash of
  // returned sats, a USDC transfer hash) against the node or chain before a
  // manual review is confirmed. Anything but `true` refuses. Default: none,
  // the reference is recorded as given. Live Lightning and USDC refunds need
  // one (docs/pre-live-checklist.md).
  verifyManualReference?: (ask: {
    refund: Refund;
    reference: string;
    operator: string;
  }) => boolean | Promise<boolean>;
}
// Resolve the session using trusted application code, never the checkout body.
export async function merchantService(
  authenticate: () => Promise<Merchant | null>,
  store: Store,
  registry: Registry,
  capacity = 10000,
  options: ServiceOptions = {},
) {
  const {
    providerTimeoutMs = 15000,
    maxAttempts = 20,
    reconcileBaseMs = 5000,
    maxReconcileRetries = 6,
    paused = () => false,
    authorizeRefund,
    authorizeOperator,
    verifyManualReference,
  } = options;
  for (const hook of [authorizeRefund, authorizeOperator, verifyManualReference])
    if (hook !== undefined && typeof hook !== "function") throw new Error("Invalid service options");
  const open = async () => {
    if (await paused()) throw new Error("New payments paused");
  };
  if (
    [providerTimeoutMs, maxAttempts, reconcileBaseMs, maxReconcileRetries].some(
      (n) => !Number.isSafeInteger(n) || n <= 0,
    )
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
    // Evidence of a payment made for another attempt (a delayed proof from
    // an earlier one) never settles this attempt, whose own offer may still
    // be payable. The other attempt keeps its own path: reconciliation.
    if (
      (result.status === "settled" || result.status === "late") &&
      result.startKey !== undefined &&
      result.startKey !== attempt.startKey
    )
      return {
        state: attempt.state,
        receipt: await store.receipt(tenant, attempt.quoteId),
      };
    return store.record(tenant, attempt.id, result, Date.now());
  }
  // MG-51: record the provider's answer about a refund.
  async function applyRefund(
    r: Refund,
    answer: RefundAnswer | { state: "unavailable" },
    op: "submit" | "lookup",
  ) {
    const now = Date.now();
    if (answer.state === "confirmed")
      return (
        await store.moveRefund(tenant, r.id, "confirmed", "provider", now, {
          kind: "provider",
          reference: answer.providerRef!,
        })
      ).refund;
    // Only the answer to this refund's own submission can fail it and release
    // its amount. A lookup may run while that submission is still in flight,
    // and "failed" there can mean "not seen yet", so it goes to manual review
    // instead: the amount stays reserved and no second refund can start.
    if (answer.state === "failed" && op === "submit")
      return (await store.moveRefund(tenant, r.id, "failed", "provider", now)).refund;
    if (answer.state === "failed")
      return (await store.moveRefund(tenant, r.id, "manual_review", "provider", now)).refund;
    if (answer.state === "manual")
      return (await store.moveRefund(tenant, r.id, "manual_review", "provider", now)).refund;
    return (await store.refund(tenant, r.id))!;
  }
  async function askRefund(r: Refund, op: "submit" | "lookup") {
    const quote = await lookup(r.quoteId);
    if (!quote) throw new Error("Unknown quote");
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ state: "unavailable" }>((resolve) => {
      timer = setTimeout(() => resolve({ state: "unavailable" }), providerTimeoutMs);
    });
    try {
      return await Promise.race([
        registry.refund(op, quote, r.method, {
          refundId: r.id,
          transactionId: r.transactionId,
          amountMinor: r.amountMinor,
          currency: "USD",
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    // MG-51: settlements of a quote, so the merchant can refund extra ones.
    settlements: (quoteId: string) => store.settlements(tenant, identifier(quoteId)),
    refunds: (quoteId: string) => store.refunds(tenant, identifier(quoteId)),
    getRefund: (id: string) => store.refund(tenant, identifier(id)),
    // Start a refund the merchant approved, or resume it by request key. A
    // method that cannot reverse a transfer goes to manual review.
    async refund(input: RefundInput, requestKey: string): Promise<Refund> {
      identifier(requestKey);
      // One frozen shallow copy goes to the hook and to the request: what the
      // hook approved is what is requested, even if the caller's object (or
      // the hook) changes afterwards. A non-object is left for the store's
      // validation to refuse, as before.
      const ask: RefundInput =
        input && typeof input === "object" ? Object.freeze({ ...input }) : input;
      if (authorizeRefund && (await authorizeRefund({ requestKey, input: ask })) !== true)
        throw new Error("Refund not authorized");
      let r = await store.requestRefund(tenant, requestKey, ask, Date.now());
      if (r.state !== "requested") return r;
      if (!registry.refundable(r.method))
        return (await store.moveRefund(tenant, r.id, "manual_review", "merchant", Date.now())).refund;
      // Claim the submission before any provider I/O: only one caller submits.
      const claimed = await store.moveRefund(tenant, r.id, "submitted", "merchant", Date.now());
      if (!claimed.changed) return claimed.refund;
      r = claimed.refund;
      return applyRefund(r, await askRefund(r, "submit"), "submit");
    },
    // A submitted refund whose answer was lost: ask the provider by refund ID.
    async reconcileRefund(id: string): Promise<Refund> {
      const r = await store.refund(tenant, identifier(id));
      if (!r) throw new Error("Unknown refund");
      if (r.state !== "submitted") return r;
      return applyRefund(r, await askRefund(r, "lookup"), "lookup");
    },
    // An operator closes a manual review with evidence, such as the payment
    // hash of returned sats or a USDC transfer hash.
    async resolveManualRefund(
      id: string,
      outcome: "confirmed" | "failed",
      evidence: { operator: string; reference: string },
    ): Promise<Refund> {
      const r = await store.refund(tenant, identifier(id));
      if (!r) throw new Error("Unknown refund");
      if (r.state !== "manual_review") throw new Error("Refund not in manual review");
      if (outcome !== "confirmed" && outcome !== "failed") throw new Error("Invalid outcome");
      const operator = identifier(evidence?.operator);
      const reference = identifier(evidence?.reference);
      if (authorizeOperator && (await authorizeOperator({ refund: r, outcome, operator })) !== true)
        throw new Error("Operator not authorized");
      if (
        outcome === "confirmed" &&
        verifyManualReference &&
        (await verifyManualReference({ refund: r, reference, operator })) !== true
      )
        throw new Error("Manual reference not verified");
      return (
        await store.moveRefund(tenant, r.id, outcome, "operator", Date.now(), {
          kind: "manual",
          reference,
          operator,
        })
      ).refund;
    },
    // Test and drill helper: runs one adapter capability against a stored
    // quote, outside the attempt guards. Refused in production, whatever
    // registry a later release allows there.
    async dispatch(
      quoteId: string,
      method: string,
      op: import("./adapters.js").Capability,
      reference: string,
    ) {
      if (isProduction()) throw new Error("dispatch is a test helper");
      const stored = await lookup(quoteId);
      if (!stored) throw new Error("Unknown quote");
      return registry.run(op, stored, method, reference);
    },
    async issue(input: Terms, key: string) {
      await open();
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
    async begin(quoteId: string, method: string, requestKey: string) {
      await open();
      return store.begin(tenant, {
        quoteId: identifier(quoteId),
        method: identifier(method),
        requestKey: identifier(requestKey),
        nowMs: Date.now(),
        maxAttempts,
        firstCheckMs: Date.now() + reconcileBaseMs,
      });
    },
    attempt: (id: string) => store.attempt(tenant, identifier(id)),
    initiate: async (attemptId: string) => {
      await open();
      return advance(attemptId, "initiate", (startKey) => startKey);
    },
    // MG-49: redacted operator metrics and a scoped checkout trace.
    metrics: () => store.metrics(tenant, Date.now()),
    trace: (by: { quoteId?: string; resourceId?: string }) => store.trace(tenant, by),
    verify: (attemptId: string, proof: string) =>
      advance(attemptId, "verify", () => proof),
    reconcile: (attemptId: string) =>
      advance(attemptId, "lookup", (startKey) => startKey),
    receipt: (quoteId: string) => store.receipt(tenant, identifier(quoteId)),
    compensation: (quoteId: string) =>
      store.compensation(tenant, identifier(quoteId)),
    // MG-47: accept a provider event only after the adapter verifies its
    // signature and the SDK checks environment, account and attempt. A
    // replayed event ID changes nothing; a stale status never regresses.
    async ingest(method: string, payload: string, signature: string) {
      const event = await registry.authenticate(
        identifier(method),
        payload,
        signature,
      );
      if (!event || event.environment !== environment)
        throw new Error("Event rejected");
      // Only the two kinds the SDK knows; anything else is never applied.
      if (event.kind !== "status" && event.kind !== "reversed")
        throw new Error("Event rejected");
      const attempt = await store.attemptByStartKey(tenant, event.startKey);
      if (!attempt || attempt.method !== method)
        throw new Error("Event rejected");
      const quote = await lookup(attempt.quoteId);
      if (!quote) throw new Error("Event rejected");
      const target = quote.offers.find((o) => o.method === method);
      if (!target || target.payeeRef !== event.account)
        throw new Error("Event rejected");
      const result = registry.check(quote, target, event.result);
      const key = "evt:" + method + ":" + identifier(event.id);
      if (event.kind === "reversed") {
        if (result.status !== "settled" && result.status !== "late")
          throw new Error("Event rejected");
        return store.reverse(tenant, attempt.id, result, Date.now(), key);
      }
      return store.record(tenant, attempt.id, result, Date.now(), key);
    },
    // MG-47: check due open attempts by reference, with bounded backoff.
    async reconcileDue(limit = 50) {
      const done = [];
      for (const id of await store.due(tenant, Date.now(), limit)) {
        await advance(id, "lookup", (startKey) => startKey);
        const a = await store.reschedule(tenant, id, Date.now(), {
          baseMs: reconcileBaseMs,
          maxRetries: maxReconcileRetries,
        });
        done.push({ attemptId: a.id, state: a.state, nextAction: a.nextAction ?? null });
      }
      return done;
    },
    // MG-48: replayable delivery of settlement receipts.
    deliveries: (limit = 50) => store.deliveries(tenant, limit),
    acknowledge: (id: string, outcome: "delivered" | "lost") =>
      store.acknowledge(tenant, identifier(id), outcome, Date.now()),
    status: (quoteId: string) => store.status(tenant, identifier(quoteId)),
    prune: (beforeMs: number) => store.prune(tenant, beforeMs),
  };
}
