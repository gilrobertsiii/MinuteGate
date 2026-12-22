// Example MinuteGate server: answers 402 until a PayPal sandbox capture is
// looked up server side and matches the issued amount, currency and reference.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import {
  REFERENCE_REUSE_CODES,
  PROOF_HEADER,
  RECEIPT_HEADER,
  SPEC_VERSION,
  parseProof,
  totalFor,
  type PaymentRequired,
  type Rate,
  type RejectionCode,
} from "./protocol.js";
import { PayPalError, type Order, type PayPalSandboxClient } from "./paypal.js";

export interface GateOptions {
  paypal: PayPalSandboxClient;
  rate?: Rate;
  currency?: string;
  /** How long an issued reference stays open, in seconds. Default 900. */
  ttlSeconds?: number;
  /**
   * How long an expired or used reference is remembered after it expires, in
   * seconds, so late retries still get `reference_expired` / `reference_used`
   * instead of `unknown_reference`. Default: the same as ttlSeconds.
   */
  retainSeconds?: number;
  /**
   * Upper bound on references held in memory. When reached, past-retention
   * entries are swept immediately, then already-expired retained entries
   * with no check in flight are dropped oldest-first. New issuance fails
   * only if the store is still full of unexpired or in-flight references.
   * Default 10000.
   */
  maxReferences?: number;
  /** Minimum time between background sweeps of expired entries, in ms. Default 30000. */
  sweepIntervalMs?: number;
  /**
   * Most order checks made for one reference: PayPal order lookups, plus
   * proofs answered `order_not_found` from the gate's own records (a cached
   * not-found order, or an order already used) without calling PayPal, so the
   * budget runs down the same way whether or not an order exists. Once a
   * reference has used them all, further proofs for it are refused with
   * `reference_used` and a failed check issues a new reference. Lookups that
   * end in `paypal_unavailable` do not count, so a PayPal outage cannot strand
   * a payer's reference. Default 3.
   */
  maxLookupsPerReference?: number;
  /**
   * How long an order id that cannot unlock is remembered, in seconds: one
   * PayPal reported as not found (HTTP 404/400), or one PayPal returned tagged
   * with a different reference than the proof named. A repeat proof naming it
   * inside that time is refused with `order_not_found` without calling PayPal,
   * except a proof for the reference the order is tagged with, which is always
   * looked up so a third party cannot block the order's owner. 0 disables.
   * Default 30.
   */
  notFoundTtlSeconds?: number;
  /** Most order ids held in the not-found cache; the oldest is dropped first. Default 10000. */
  maxNotFoundEntries?: number;
  /**
   * Per-client limit on failed payment checks, keyed by the client key the
   * caller passes to `check()` (`createGateServer` passes the client IP). A
   * client at the limit is refused until its window ends; `createGateServer`
   * answers it with `429` and `Retry-After`. A check counts toward the limit
   * from the moment it starts until it finishes, so overlapping checks from one
   * client cannot all pass `clientRetryAfter()` before any of them fails; once
   * it finishes, a check that succeeded or ended in `paypal_unavailable` is
   * given back and does not count. `false` disables the limit.
   * Default `{ maxFailures: 60, windowSeconds: 60, maxClients: 10000 }`.
   */
  clientFailureLimit?: false | ClientFailureLimit;
  /**
   * Per-client limit on new references, keyed by the client key the caller
   * passes to `paymentRequired()` or `paymentRequiredFor()` (`createGateServer`
   * passes the client IP). Only a newly issued reference counts; a 402 that
   * repeats an existing reference does not. A client at the limit gets
   * `ClientIssueLimitError`, which `createGateServer` answers with `429` and
   * `Retry-After`. Without it, one client could fill `maxReferences` and lock
   * every new payer out until references expire. `false` disables the limit.
   * Default `{ maxReferences: 20, windowSeconds: 60, maxClients: 10000 }`.
   */
  clientIssueLimit?: false | ClientIssueLimit;
  /** Clock override for tests. */
  now?: () => number;
}

export interface ClientFailureLimit {
  /** Failed checks allowed per client per window. Default 60. */
  maxFailures?: number;
  /** Length of the fixed window, in seconds. Default 60. */
  windowSeconds?: number;
  /** Most clients tracked at once; the oldest window is dropped first. Default 10000. */
  maxClients?: number;
}

export interface ClientIssueLimit {
  /** New references allowed per client per window. Default 20. */
  maxReferences?: number;
  /** Length of the fixed window, in seconds. Default 60. */
  windowSeconds?: number;
  /** Most clients tracked at once; the oldest window is dropped first. Default 10000. */
  maxClients?: number;
}

/** Sizes of the gate's in-memory stores, for monitoring and tests. */
export interface GateStats {
  references: number;
  usedOrders: number;
  pending: number;
  /** Order ids in the not-found cache (not found at PayPal, or tagged with another reference). */
  notFoundOrders: number;
  /** Clients tracked by the per-client failure limit. */
  clients: number;
  /** Clients tracked by the per-client new-reference limit. */
  issuingClients: number;
}

interface Issued {
  amount: string;
  currency: string;
  rate: Rate;
  expiresAt: number;
  used: boolean;
  /** Order checks made for this reference (paypal_unavailable is not counted). */
  lookups: number;
}

interface NotFoundEntry {
  /** Time (ms) until which the entry answers `order_not_found`. */
  until: number;
  /**
   * The reference PayPal reported the order tagged with, when it exists but
   * was presented for another reference. A proof for this reference bypasses
   * the entry. Undefined for orders PayPal did not return.
   */
  owner?: string;
}

interface ClientWindow {
  failures: number;
  /** End of the window, in ms. */
  resetAt: number;
}

export type CheckResult =
  | { ok: true; captureId: string; reference: string }
  | { ok: false; code: RejectionCode };

export class ReferenceCapacityError extends Error {}

/** Thrown when a client has used up its new references for the current window. */
export class ClientIssueLimitError extends Error {
  constructor(
    /** Seconds until the client may get a new reference. */
    readonly retryAfter: number,
  ) {
    super("Client new-reference limit reached");
  }
}

export class MinuteGate {
  private readonly issued = new Map<string, Issued>();
  // order id -> time (ms) after which it may be forgotten. An order id only ever
  // unlocks the reference in its custom_id, so once that reference is gone the
  // order is rejected anyway (unknown_reference, or order_not_found for any
  // other reference).
  private readonly usedOrders = new Map<string, number>();
  // References whose check is in flight. Claimed synchronously before the first await so
  // concurrent requests with the same proof cannot both pass. Together with the
  // custom_id === reference check this means one order unlocks at most one reference,
  // so order ids are not claimed: a third party submitting someone else's order id
  // must not be able to block that order's owner while a lookup is in flight.
  private readonly pendingRefs = new Set<string>();
  private readonly rate: Rate;
  private readonly currency: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly retainMs: number;
  private readonly maxReferences: number;
  private readonly sweepIntervalMs: number;
  private readonly maxLookups: number;
  private readonly notFoundTtlMs: number;
  private readonly maxNotFound: number;
  // order id -> cached "cannot unlock" answer (PayPal 404/400, or tagged with
  // another reference). Both are cached so that a repeat proof is answered the
  // same way, with the same timing and budget, whether or not the order exists.
  private readonly notFound = new Map<string, NotFoundEntry>();
  private readonly clientLimit: Required<ClientFailureLimit> | null;
  // client key -> failures in the current fixed window.
  private readonly clients = new Map<string, ClientWindow>();
  private readonly issueLimit: Required<ClientIssueLimit> | null;
  // client key -> new references issued in the current fixed window.
  private readonly issuing = new Map<string, ClientWindow>();
  private lastSweep = -Infinity;

  constructor(private readonly opts: GateOptions) {
    this.rate = opts.rate ?? { unit: "session", price: "1.00", quantity: 1 };
    this.currency = opts.currency ?? "USD";
    this.ttlMs = (opts.ttlSeconds ?? 900) * 1000;
    this.retainMs = (opts.retainSeconds ?? opts.ttlSeconds ?? 900) * 1000;
    this.maxReferences = opts.maxReferences ?? 10_000;
    if (!Number.isSafeInteger(this.maxReferences) || this.maxReferences < 1) throw new RangeError("Invalid reference limit");
    this.sweepIntervalMs = opts.sweepIntervalMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    this.maxLookups = Math.max(1, Math.floor(opts.maxLookupsPerReference ?? 3));
    this.notFoundTtlMs = Math.max(0, (opts.notFoundTtlSeconds ?? 30) * 1000);
    this.maxNotFound = Math.max(1, Math.floor(opts.maxNotFoundEntries ?? 10_000));
    const limit = opts.clientFailureLimit;
    this.clientLimit =
      limit === false
        ? null
        : {
            maxFailures: Math.max(1, Math.floor(limit?.maxFailures ?? 60)),
            windowSeconds: Math.max(1, limit?.windowSeconds ?? 60),
            maxClients: Math.max(1, Math.floor(limit?.maxClients ?? 10_000)),
          };
    const issue = opts.clientIssueLimit;
    this.issueLimit =
      issue === false
        ? null
        : {
            maxReferences: Math.max(1, Math.floor(issue?.maxReferences ?? 20)),
            windowSeconds: Math.max(1, issue?.windowSeconds ?? 60),
            maxClients: Math.max(1, Math.floor(issue?.maxClients ?? 10_000)),
          };
  }

  /** Current sizes of the in-memory stores. */
  stats(): GateStats {
    return {
      references: this.issued.size,
      usedOrders: this.usedOrders.size,
      pending: this.pendingRefs.size,
      notFoundOrders: this.notFound.size,
      clients: this.clients.size,
      issuingClients: this.issuing.size,
    };
  }

  /**
   * Seconds until `client` may make another payment check, or 0 when it is
   * under the per-client failure limit (or the limit is disabled). Checks from
   * `client` that are still in flight count toward the limit. Call it before
   * `check()`; `createGateServer` does.
   */
  clientRetryAfter(client: string): number {
    if (!this.clientLimit) return 0;
    const entry = this.clients.get(client);
    if (!entry) return 0;
    const now = this.now();
    if (now >= entry.resetAt) {
      this.clients.delete(client);
      return 0;
    }
    if (entry.failures < this.clientLimit.maxFailures) return 0;
    return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  }

  /**
   * Counts a failure against `client` in its current window and returns that
   * window, or undefined when the limit is disabled. Synchronous, so a check
   * that calls it before its first await is seen by every later caller.
   */
  private recordClientFailure(client: string): ClientWindow | undefined {
    if (!this.clientLimit) return undefined;
    const now = this.now();
    let entry = this.clients.get(client);
    if (entry && now >= entry.resetAt) {
      this.clients.delete(client);
      entry = undefined;
    }
    if (!entry) {
      // Map iteration is insertion order, so this drops the oldest window first.
      while (this.clients.size >= this.clientLimit.maxClients) {
        const oldest = this.clients.keys().next();
        if (oldest.done) break;
        this.clients.delete(oldest.value);
      }
      entry = { failures: 0, resetAt: now + this.clientLimit.windowSeconds * 1000 };
      this.clients.set(client, entry);
    }
    entry.failures++;
    return entry;
  }

  /**
   * Gives back one failure counted on `entry` by `recordClientFailure`. If the
   * window has since been replaced, only the old object changes, which is
   * harmless. A window left with no failures is dropped, as if never opened.
   */
  private releaseClientFailure(client: string, entry: ClientWindow): void {
    entry.failures = Math.max(0, entry.failures - 1);
    if (entry.failures === 0 && this.clients.get(client) === entry) this.clients.delete(client);
  }

  /**
   * Counts one new reference against `client`, or throws ClientIssueLimitError
   * when its window is used up. Runs before anything is stored.
   */
  private takeIssue(client: string): void {
    if (!this.issueLimit) return;
    const now = this.now();
    let entry = this.issuing.get(client);
    if (entry && now >= entry.resetAt) {
      this.issuing.delete(client);
      entry = undefined;
    }
    if (!entry) {
      // Map iteration is insertion order, so this drops the oldest window first.
      while (this.issuing.size >= this.issueLimit.maxClients) {
        const oldest = this.issuing.keys().next();
        if (oldest.done) break;
        this.issuing.delete(oldest.value);
      }
      entry = { failures: 0, resetAt: now + this.issueLimit.windowSeconds * 1000 };
      this.issuing.set(client, entry);
    }
    if (entry.failures >= this.issueLimit.maxReferences) {
      throw new ClientIssueLimitError(Math.max(1, Math.ceil((entry.resetAt - now) / 1000)));
    }
    entry.failures++;
  }

  private rememberNotFound(orderId: string, owner?: string): void {
    if (this.notFoundTtlMs <= 0) return;
    this.notFound.delete(orderId);
    while (this.notFound.size >= this.maxNotFound) {
      const oldest = this.notFound.keys().next();
      if (oldest.done) break;
      this.notFound.delete(oldest.value);
    }
    this.notFound.set(orderId, { until: this.now() + this.notFoundTtlMs, owner });
  }

  /**
   * Drops references (and the order ids that used them) whose retention window
   * has passed, plus expired not-found, client, and issuing windows.
   * References with a check in flight are never dropped.
   */
  sweep(now = this.now()): void {
    this.lastSweep = now;
    for (const [ref, entry] of this.issued) {
      if (now > entry.expiresAt + this.retainMs && !this.pendingRefs.has(ref)) this.issued.delete(ref);
    }
    for (const [orderId, forgetAt] of this.usedOrders) {
      if (now > forgetAt) this.usedOrders.delete(orderId);
    }
    for (const [orderId, entry] of this.notFound) {
      if (now >= entry.until) this.notFound.delete(orderId);
    }
    for (const [client, entry] of this.clients) {
      if (now >= entry.resetAt) this.clients.delete(client);
    }
    for (const [client, entry] of this.issuing) {
      if (now >= entry.resetAt) this.issuing.delete(client);
    }
  }

  private maybeSweep(): void {
    const now = this.now();
    if (now - this.lastSweep >= this.sweepIntervalMs) this.sweep(now);
  }

  // A buyer may still be approving an order before the first proof arrives.
  // Refuse new issuance rather than invalidate any outstanding unexpired reference.
  private makeRoom(now = this.now()): void {
    if (this.issued.size < this.maxReferences) {
      this.maybeSweep();
      return;
    }
    this.sweep(now);
    if (this.issued.size < this.maxReferences) return;
    for (const [ref, entry] of this.issued) {
      if (now > entry.expiresAt && !this.pendingRefs.has(ref)) {
        this.issued.delete(ref);
        if (this.issued.size < this.maxReferences) return;
      }
    }
    throw new ReferenceCapacityError("Reference capacity reached");
  }

  /**
   * Issues a new single-use reference and returns the 402 body. When `client`
   * is given, the reference counts against that client's new-reference limit
   * (`clientIssueLimit`), and ClientIssueLimitError is thrown once it is used up.
   */
  paymentRequired(error?: RejectionCode, client?: string): PaymentRequired {
    const reference = `mg_${randomBytes(12).toString("base64url")}`;
    const amount = totalFor(this.rate.price, this.rate.quantity);
    this.makeRoom();
    if (client !== undefined) this.takeIssue(client);
    const expiresAt = this.now() + this.ttlMs;
    const issued: Issued = { amount, currency: this.currency, rate: this.rate, expiresAt, used: false, lookups: 0 };
    this.issued.set(reference, issued);
    return this.body(reference, issued, error);
  }

  /**
   * The 402 body for a rejected retry whose proof named `reference` (undefined
   * when the proof did not parse). When `error` is in REFERENCE_REUSE_CODES
   * (`order_not_found`, `not_captured`, `paypal_unavailable`, or no code) and
   * the reference is still usable (issued by this gate, not used, before its
   * expiry, with order checks left and no other check in flight), the body
   * repeats that reference with its original terms so the client can pay or
   * retry against it. Otherwise, `amount_mismatch` and `currency_mismatch`
   * included, it issues a new reference, as `paymentRequired(error, client)`
   * does; only that new reference counts against the client's limit.
   */
  paymentRequiredFor(reference: string | undefined, error?: RejectionCode, client?: string): PaymentRequired {
    if (reference !== undefined && (error === undefined || REFERENCE_REUSE_CODES.includes(error))) {
      const issued = this.issued.get(reference);
      if (issued && this.isUsable(reference, issued)) return this.body(reference, issued, error);
    }
    return this.paymentRequired(error, client);
  }

  private isUsable(reference: string, issued: Issued): boolean {
    return (
      !issued.used &&
      this.now() < issued.expiresAt &&
      issued.lookups < this.maxLookups &&
      !this.pendingRefs.has(reference)
    );
  }

  private body(reference: string, issued: Issued, error?: RejectionCode): PaymentRequired {
    return {
      minutegate: SPEC_VERSION,
      amount: issued.amount,
      currency: issued.currency,
      rate: issued.rate,
      reference,
      expiresAt: new Date(issued.expiresAt).toISOString(),
      methods: ["paypal-sandbox"],
      proofHeader: PROOF_HEADER,
      ...(error ? { error } : {}),
      description: "MinuteGate example resource (PayPal sandbox only)",
    };
  }

  /**
   * Checks a proof header. The order id from the client is only a lookup key:
   * the order is fetched from PayPal with the server's own credentials and its
   * capture must match the reference, amount and currency the server issued.
   *
   * `client` (for example the client IP) is the key for the per-client failure
   * limit. The check counts against it as a failure as soon as it starts, before
   * any PayPal lookup, so in-flight checks count toward the limit until they
   * finish; a check that succeeds or ends in `paypal_unavailable` is then given
   * back. This method does not refuse a client that is over the limit; call
   * `clientRetryAfter(client)` first, with no await between the two calls.
   */
  async check(headerValue: string | undefined, client?: string): Promise<CheckResult> {
    // Count before the first await so concurrent checks from this client see it.
    const held = client !== undefined ? this.recordClientFailure(client) : undefined;
    const result = await this.checkProof(headerValue);
    if (held && client !== undefined && (result.ok || result.code === "paypal_unavailable")) {
      this.releaseClientFailure(client, held);
    }
    return result;
  }

  private async checkProof(headerValue: string | undefined): Promise<CheckResult> {
    this.maybeSweep();
    const proof = parseProof(headerValue);
    if (!proof) return { ok: false, code: "malformed_proof" };

    const issued = this.issued.get(proof.reference);
    if (!issued) return { ok: false, code: "unknown_reference" };
    if (issued.used) return { ok: false, code: "reference_used" };
    const now = this.now();
    if (now > issued.expiresAt) return { ok: false, code: "reference_expired" };
    if (this.pendingRefs.has(proof.reference)) return { ok: false, code: "reference_used" };
    // The reference has spent its order checks: it can no longer be used.
    if (issued.lookups >= this.maxLookups) return { ok: false, code: "reference_used" };

    // From here on the check is about the order, and it counts against the
    // reference whether it is answered from the gate's records or by PayPal, so
    // neither the code nor the remaining budget shows whether the order exists.
    issued.lookups++;
    // An order that already unlocked a reference can only be presented again
    // with a different reference (its own is used), which PayPal's custom_id
    // check would refuse anyway.
    if (this.usedOrders.has(proof.orderId)) return { ok: false, code: "order_not_found" };
    const cached = this.notFound.get(proof.orderId);
    if (cached !== undefined) {
      if (now >= cached.until) this.notFound.delete(proof.orderId);
      else if (cached.owner !== proof.reference) return { ok: false, code: "order_not_found" };
    }

    this.pendingRefs.add(proof.reference);
    try {
      const result = await this.verifyOrder(proof, issued);
      if (result.ok) {
        issued.used = true;
        this.usedOrders.set(proof.orderId, issued.expiresAt + this.retainMs);
      } else if (result.code === "paypal_unavailable") {
        // Not the client's doing: give the lookup back.
        issued.lookups--;
      }
      return result;
    } finally {
      this.pendingRefs.delete(proof.reference);
    }
  }

  private async verifyOrder(
    proof: { reference: string; orderId: string },
    issued: Issued,
  ): Promise<CheckResult> {
    let order: Order;
    try {
      order = await this.opts.paypal.getOrder(proof.orderId);
    } catch (err) {
      if (err instanceof PayPalError && (err.status === 404 || err.status === 400)) {
        this.rememberNotFound(proof.orderId);
        return { ok: false, code: "order_not_found" };
      }
      return { ok: false, code: "paypal_unavailable" };
    }

    if (order.id !== proof.orderId) return { ok: false, code: "order_not_found" };
    // An order that is not tagged with this reference gets the same code (and is
    // cached the same way) as one PayPal does not have, so a client cannot learn
    // whether someone else's order id exists. The cache entry remembers the
    // order's own reference so a proof from its owner is still looked up.
    const unit = order.purchase_units?.[0];
    if (!unit || order.purchase_units.length !== 1) {
      this.rememberNotFound(proof.orderId);
      return { ok: false, code: "order_not_found" };
    }
    if (unit.custom_id !== proof.reference) {
      this.rememberNotFound(proof.orderId, typeof unit.custom_id === "string" ? unit.custom_id : undefined);
      return { ok: false, code: "order_not_found" };
    }

    const capture = unit.payments?.captures?.find((c) => c.status === "COMPLETED");
    if (order.status !== "COMPLETED" || !capture) return { ok: false, code: "not_captured" };

    if (unit.amount.currency_code !== issued.currency || capture.amount.currency_code !== issued.currency) {
      return { ok: false, code: "currency_mismatch" };
    }
    if (unit.amount.value !== issued.amount || capture.amount.value !== issued.amount) {
      return { ok: false, code: "amount_mismatch" };
    }

    return { ok: true, captureId: capture.id, reference: proof.reference };
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body, null, 2));
}

export interface GateServerOptions {
  /**
   * Key the per-client limits on the last address in `X-Forwarded-For`
   * (the one added by the single trusted proxy in front of this server) instead
   * of the socket address. Only enable this behind a proxy that sets the
   * header; otherwise clients can pick their own key. Default false.
   */
  trustForwardedFor?: boolean;
}

/** The key the per-client limits use for a request. */
export function clientKey(req: IncomingMessage, opts: GateServerOptions = {}): string {
  if (opts.trustForwardedFor) {
    const raw = req.headers["x-forwarded-for"];
    const value = Array.isArray(raw) ? raw.join(",") : raw;
    const last = value?.split(",").map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Small HTTP server exposing one gated resource at GET /resource. A client
 * over the gate's per-client failure limit gets `429` with `Retry-After` and
 * `{"error":"too_many_requests"}` when it sends a proof. A client that has used
 * up its new references (`clientIssueLimit`) gets the same `429` when its
 * request would need a new one.
 */
export function createGateServer(gate: MinuteGate, opts: GateServerOptions = {}): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method !== "GET" || url.pathname !== "/resource") {
        send(res, 404, { error: "not_found" });
        return;
      }
      const header = req.headers[PROOF_HEADER];
      const client = clientKey(req, opts);
      if (header === undefined) {
        send(res, 402, gate.paymentRequired(undefined, client));
        return;
      }
      const retryAfter = gate.clientRetryAfter(client);
      if (retryAfter > 0) {
        send(res, 429, { error: "too_many_requests" }, { "retry-after": String(retryAfter) });
        return;
      }
      const proof = Array.isArray(header) ? header[0] : header;
      const result = await gate.check(proof, client);
      if (!result.ok) {
        // Same reference again after a reusable failure while it is usable;
        // otherwise a new one (SPEC.md section 4).
        send(res, 402, gate.paymentRequiredFor(parseProof(proof)?.reference, result.code, client));
        return;
      }
      send(
        res,
        200,
        { message: "Access granted to the MinuteGate example resource.", reference: result.reference },
        { [RECEIPT_HEADER]: result.captureId },
      );
    } catch (error) {
      if (error instanceof ClientIssueLimitError) {
        send(res, 429, { error: "too_many_requests" }, { "retry-after": String(error.retryAfter) });
        return;
      }
      if (error instanceof ReferenceCapacityError) {
        send(res, 503, { error: "reference_capacity" }, { "retry-after": "30" });
        return;
      }
      send(res, 500, { error: "internal_error" });
    }
  });
}
