import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isProduction } from "../env.js";
import { identifier, select, type Quote } from "./core.js";
import { type Adapter, type Result } from "./adapters.js";

// MG-42: read-only verification of a Stripe Embedded Checkout session that
// the merchant created. The SDK never creates a session or moves money: it
// imports the merchant's session for one attempt, reads it back server-side
// and settles only on a successful capture that matches the frozen quote.
// A browser redirect is never evidence. Test mode only.
export interface StripeCharge {
  id: string;
  paid: boolean;
  captured: boolean;
  status: string;
  amount_captured: number;
  currency: string;
  refunded: boolean;
  // Partial refunds keep refunded false and set this above zero.
  amount_refunded: number;
  disputed: boolean;
  created: number;
  livemode: boolean;
  payment_method_details?: { type: string; card?: { wallet?: { type: string } | null } };
}
export interface StripePaymentIntent {
  id: string;
  status: string;
  amount_received: number;
  currency: string;
  // Only automatic capture may settle: Charge.created is then the capture time.
  capture_method: string;
  latest_charge: StripeCharge | null;
}
export interface StripeSession {
  id: string;
  livemode: boolean;
  mode: string;
  ui_mode?: string;
  status: "open" | "complete" | "expired" | string;
  payment_status: "paid" | "unpaid" | "no_payment_required" | string;
  client_reference_id: string | null;
  metadata: Record<string, string>;
  currency: string;
  amount_total: number;
  expires_at: number;
  payment_intent: StripePaymentIntent | null;
}
// Reads a session, with its payment intent and latest charge, as the
// configured account. Never writes.
export interface StripeReader {
  read(sessionId: string): Promise<{ account: string; session: StripeSession }>;
}
export interface SessionRecord {
  startKey: string;
  quoteId: string;
  sessionId: string;
  importedMs: number;
}
type Entry<T> = T | "void";
// The adapter's own record of imported sessions. memorySessionBook serves one
// process and fileSessionBook shares records between processes for tests and
// drills. Before live use, implement this interface on the merchant's
// database (docs/pre-live-checklist.md): put, void and owner must be
// first-writer-wins, exactly as the file book's exclusive creates are.
export interface SessionBook {
  get(startKey: string): Promise<Entry<SessionRecord> | null>;
  put(record: SessionRecord): Promise<Entry<SessionRecord>>;
  void(startKey: string): Promise<Entry<SessionRecord>>;
  // Which start key a session belongs to, so one session serves one attempt.
  owner(sessionId: string, startKey: string): Promise<string>;
  ownerOf(sessionId: string): Promise<string | null>;
}
export function memorySessionBook(): SessionBook {
  const rows = new Map<string, Entry<SessionRecord>>();
  const owners = new Map<string, string>();
  return {
    get: async (k) => rows.get(k) ?? null,
    async put(r) {
      if (!rows.has(r.startKey)) rows.set(r.startKey, r);
      return rows.get(r.startKey)!;
    },
    async void(k) {
      if (!rows.has(k)) rows.set(k, "void");
      return rows.get(k)!;
    },
    async owner(id, k) {
      if (!owners.has(id)) owners.set(id, k);
      return owners.get(id)!;
    },
    ownerOf: async (id) => owners.get(id) ?? null,
  };
}
export function fileSessionBook(dir: string): SessionBook {
  mkdirSync(dir, { recursive: true });
  const path = (k: string, ext: string) =>
    join(dir, createHash("sha256").update(k).digest("hex") + ext);
  const create = (p: string, body: string) => {
    try {
      writeFileSync(p, body, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    return readFileSync(p, "utf8");
  };
  const parse = (b: string): Entry<SessionRecord> => (b === "void" ? "void" : JSON.parse(b));
  return {
    async get(k) {
      try {
        return parse(readFileSync(path(identifier(k), ".json"), "utf8"));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    put: async (r) => parse(create(path(identifier(r.startKey), ".json"), JSON.stringify(r))),
    void: async (k) => parse(create(path(identifier(k), ".json"), "void")),
    owner: async (id, k) => create(path("session|" + id, ".owner"), k),
    async ownerOf(id) {
      try {
        return readFileSync(path("session|" + id, ".owner"), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
  };
}
export interface StripeOptions {
  // The merchant's Stripe account the sessions belong to.
  account: string;
  reader: StripeReader;
  book?: SessionBook;
  // Card wallets accepted alongside plain cards (default Apple Pay).
  wallets?: readonly string[];
  // A new start needs this much hold left (default 31 minutes, D1).
  minimumMs?: number;
}
export type ImportResult =
  | { ok: true; resumed: boolean }
  | { ok: false; reason: "insufficient_time"; remainingMs: number; minimumMs: number }
  | { ok: false; reason: "mismatch" | "taken" | "closed" };
export interface StripeAdapter extends Adapter {
  // Bind the merchant's session to one attempt. Repeating it is a resume.
  importSession(quote: Quote, startKey: string, sessionId: string): Promise<ImportResult>;
}
const SESSION = /^cs_test_[A-Za-z0-9_]{1,240}$/;
const ACCOUNT = /^acct_[A-Za-z0-9]{1,64}$/;
const MAX_SESSION_BYTES = 256 * 1024;
function automaticCapture(method: string | undefined) {
  return method === "automatic" || method === "automatic_async";
}
// Any sign that money moved on this intent.
function taken(pi: StripePaymentIntent) {
  const ch = pi.latest_charge;
  return (
    pi.status === "succeeded" ||
    pi.amount_received !== 0 ||
    (!!ch && (ch.captured || ch.amount_captured !== 0))
  );
}
function capturable(status: string | undefined) {
  return (
    status === "requires_capture" ||
    status === "requires_payment_method" ||
    status === "requires_confirmation" ||
    status === "requires_action" ||
    status === "processing"
  );
}
export function stripeAdapter(options: StripeOptions): StripeAdapter {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const {
    account,
    reader,
    book = memorySessionBook(),
    wallets = ["apple_pay"],
    minimumMs = 31 * 60000,
  } = options;
  if (!ACCOUNT.test(account)) throw new Error("Invalid Stripe account");
  if (!Number.isSafeInteger(minimumMs) || minimumMs <= 0) throw new Error("Invalid minimum");
  // The session must be this quote's: account, test mode, binding, currency,
  // exact amount, and a deadline inside the hold.
  function bound(quote: Quote, startKey: string, got: { account: string; session: StripeSession }) {
    const s = got.session;
    const target = select(quote, "card", 0);
    return (
      got.account === account &&
      target.payeeRef === account &&
      s?.livemode === false &&
      s.mode === "payment" &&
      SESSION.test(s.id) &&
      s.client_reference_id === quote.quoteId &&
      s.metadata?.mg_quote === quote.quoteId &&
      s.metadata?.mg_key === startKey &&
      s.metadata?.mg_biller === quote.billerId &&
      s.currency === "usd" &&
      s.amount_total === quote.amountMinor &&
      Number.isSafeInteger(s.expires_at) &&
      s.expires_at * 1000 <= quote.expiresAtMs
    );
  }
  async function evaluate(quote: Quote, r: SessionRecord): Promise<Result> {
    let got;
    try {
      got = await reader.read(r.sessionId);
    } catch {
      return { status: "unavailable" };
    }
    if (!bound(quote, r.startKey, got) || got.session.id !== r.sessionId)
      return { status: "rejected" };
    const s = got.session;
    const pi = s.payment_intent;
    const ch = pi?.latest_charge ?? null;
    // Refunded (full or partial) or disputed money is never reported as settled.
    // Stripe keeps refunded false on a partial refund and sets amount_refunded > 0.
    if (
      ch &&
      (ch.refunded ||
        ch.disputed ||
        !Number.isSafeInteger(ch.amount_refunded) ||
        ch.amount_refunded !== 0)
    )
      return { status: "rejected" };
    const paid =
      s.status === "complete" &&
      s.payment_status === "paid" &&
      pi?.status === "succeeded" &&
      pi.currency === "usd" &&
      pi.amount_received === quote.amountMinor &&
      automaticCapture(pi.capture_method) &&
      !!ch &&
      ch.livemode === false &&
      ch.paid &&
      ch.captured &&
      ch.status === "succeeded" &&
      ch.currency === "usd" &&
      ch.amount_captured === quote.amountMinor &&
      ch.amount_refunded === 0 &&
      Number.isSafeInteger(ch.created);
    if (paid) {
      const method = ch!.payment_method_details;
      const wallet = method?.card?.wallet?.type ?? null;
      if (method?.type !== "card" || (wallet !== null && !wallets.includes(wallet)))
        return { status: "rejected" };
      return {
        status: "settled",
        quoteId: quote.quoteId,
        payeeRef: account,
        amountMinor: quote.amountMinor,
        currency: "USD",
        transactionId: pi!.id,
        settledAtMs: ch!.created * 1000,
        // The session's binding names this attempt's start key (checked above).
        startKey: r.startKey,
      };
    }
    // Manual or deferred capture never settles on Charge.created. While the
    // session can still be paid or the intent captured, stay pending so a
    // replacement collection cannot start. Money already captured also stays
    // pending (Gil, Dec 24): closing the attempt would let the payer be
    // charged twice, so reconciliation hands it to operator review instead.
    // Only a finished intent with nothing captured is rejected.
    if (pi && !automaticCapture(pi.capture_method)) {
      if (s.status === "open" || capturable(pi.status)) return { status: "pending" };
      if (taken(pi)) return { status: "pending" };
      return { status: "rejected" };
    }
    // Expired with no capture: nothing can be paid on this session any more.
    if (s.status === "expired") return { status: "declined" };
    // Open, or a failed card the payer can replace: still payable.
    return { status: "pending" };
  }
  return {
    method: "card",
    actions: {
      async initiate(_quote, startKey) {
        const r = await book.get(startKey);
        if (r === "void") return { status: "declined" };
        // The merchant creates the session; until it is imported, pending.
        return { status: "pending" };
      },
      // The return reference is only a session ID to read back; never trusted.
      async verify(quote, reference) {
        if (typeof reference !== "string" || !SESSION.test(reference)) return { status: "pending" };
        const owner = await book.ownerOf(reference);
        if (!owner) return { status: "pending" };
        const r = await book.get(owner);
        if (!r || r === "void" || r.quoteId !== quote.quoteId || r.sessionId !== reference)
          return { status: "pending" };
        // A returned session ID does not say which attempt it was sent for,
        // so it may only settle (and a settlement names its start key, which
        // the SDK checks). Closing outcomes come from lookup, which reads the
        // attempt's own session: an earlier attempt's refunded or expired
        // session replayed here never closes a replacement that can still pay.
        const out = await evaluate(quote, r);
        return out.status === "settled" || out.status === "unavailable" ? out : { status: "pending" };
      },
      async lookup(quote, startKey) {
        let r = await book.get(startKey);
        // No session yet: one can still be imported while a new start has time.
        if (!r && quote.expiresAtMs - Date.now() >= minimumMs) return { status: "pending" };
        if (!r) r = await book.void(startKey);
        if (r === "void") return { status: "declined" };
        return evaluate(quote, r);
      },
    },
    async importSession(quote, startKey, sessionId) {
      identifier(startKey);
      if (!SESSION.test(sessionId)) return { ok: false, reason: "mismatch" };
      const prior = await book.get(startKey);
      if (prior === "void") return { ok: false, reason: "closed" };
      // Resume: the same session again is fine at any time; another is not.
      if (prior) return prior.sessionId === sessionId ? { ok: true, resumed: true } : { ok: false, reason: "taken" };
      let got;
      try {
        got = await reader.read(sessionId);
      } catch {
        return { ok: false, reason: "mismatch" };
      }
      if (!bound(quote, startKey, got) || got.session.status === "expired")
        return { ok: false, reason: "mismatch" };
      // A session still to be paid is a new start: it needs the D1 minimum.
      // One already paid is imported whatever the time, so it is never lost.
      const remainingMs = quote.expiresAtMs - Date.now();
      if (got.session.status !== "complete" && remainingMs < minimumMs)
        return { ok: false, reason: "insufficient_time", remainingMs, minimumMs };
      if ((await book.owner(sessionId, startKey)) !== startKey) return { ok: false, reason: "taken" };
      const stored = await book.put({ startKey, quoteId: quote.quoteId, sessionId, importedMs: Date.now() });
      if (stored === "void") return { ok: false, reason: "closed" };
      return stored.sessionId === sessionId ? { ok: true, resumed: false } : { ok: false, reason: "taken" };
    },
  };
}
// Shape of a Checkout session with its expanded payment intent and charge.
// Extra Stripe fields are ignored. capture_method and amount_refunded must
// be present and typed so a partial refund or manual capture cannot be
// dropped before evaluate sees them.
export function readStripeSession(raw: unknown): StripeSession {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Session not read");
  const pi = (raw as { payment_intent?: unknown }).payment_intent;
  if (pi != null) {
    if (!pi || typeof pi !== "object" || Array.isArray(pi)) throw new Error("Session not read");
    const intent = pi as { capture_method?: unknown; latest_charge?: unknown };
    if (typeof intent.capture_method !== "string") throw new Error("Session not read");
    const ch = intent.latest_charge;
    if (ch != null) {
      if (!ch || typeof ch !== "object" || Array.isArray(ch)) throw new Error("Session not read");
      const refunded = (ch as { amount_refunded?: unknown }).amount_refunded;
      if (!Number.isSafeInteger(refunded) || (refunded as number) < 0)
        throw new Error("Session not read");
    }
  }
  return raw as StripeSession;
}
// A read-only Stripe reader for a dedicated sandbox: test keys only, the
// connected account pinned by header, no redirects.
export function stripeSandboxReader(key: string, account: string, request: typeof fetch = fetch): StripeReader {
  if (isProduction()) throw new Error("Test providers disabled in production");
  if (!/^(?:sk|rk)_test_[A-Za-z0-9_]+$/.test(key)) throw new Error("A Stripe sandbox key is required");
  if (!ACCOUNT.test(account)) throw new Error("Invalid Stripe account");
  return {
    async read(sessionId) {
      if (!SESSION.test(sessionId)) throw new Error("Invalid session");
      const url =
        "https://api.stripe.com/v1/checkout/sessions/" +
        encodeURIComponent(sessionId) +
        "?expand[]=payment_intent.latest_charge";
      const res = await request(url, {
        headers: { Authorization: "Bearer " + key, "Stripe-Account": account },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok || !res.body) {
        // Release the connection: an error body is never left unread.
        await res.body?.cancel().catch(() => {});
        throw new Error("Session not read");
      }
      // Bound the decompressed bytes before decoding, whatever Content-Length
      // says. A session with its expanded payment intent and charge is a few KB.
      const bytes = Buffer.alloc(MAX_SESSION_BYTES);
      let size = 0;
      const body = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await body.read();
          if (done) break;
          if (value.byteLength > bytes.length - size) {
            await body.cancel().catch(() => {});
            throw new Error("Session response too large");
          }
          bytes.set(value, size);
          size += value.byteLength;
        }
      } finally {
        body.releaseLock();
      }
      const session: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
      return { account, session: readStripeSession(session) };
    },
  };
}
