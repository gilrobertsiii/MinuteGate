import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { makeQuote } from "./payment-adapter.js";
import type { Quote, SettledPayment } from "./payment-adapter.js";

export interface Receipt {
  id: string;
  quoteId: string;
  billerId: string;
  resourceId: string;
  method: string;
  transactionId: string;
  settledAt: number;
}
export interface PaymentAttempt {
  quoteId: string;
  method: string;
  providerId: string;
  expiresAt: number;
}
export interface CheckoutStart {
  quoteId: string;
  billerId: string;
  method: string;
  idempotencyKey: string;
}

type StoreErrorCode = "capacity" | "duplicate_quote" | "unknown_quote" | "settlement_mismatch" |
  "payment_already_used" | "quote_already_fulfilled" | "attempt_conflict";

export class QuoteStoreError extends Error {
  constructor(readonly code: StoreErrorCode) {
    super(code);
    this.name = "QuoteStoreError";
  }
}

/** A receipt is the synthetic entitlement; no external side effect is performed here. */
export class QuoteStore {
  private readonly db: Database.Database;

  constructor(path: string, private readonly maxQuotes = 10_000) {
    if (!Number.isSafeInteger(maxQuotes) || maxQuotes < 1) throw new RangeError("Invalid quote capacity");
    this.db = new Database(path, { timeout: 5000 });
    try {
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("foreign_keys = ON");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS quotes (
          id TEXT PRIMARY KEY NOT NULL,
          quote TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS payment_attempts (
          quoteId TEXT NOT NULL REFERENCES quotes(id),
          method TEXT NOT NULL,
          providerId TEXT NOT NULL,
          expiresAt INTEGER NOT NULL,
          PRIMARY KEY(quoteId, method),
          UNIQUE(method, providerId)
        );
        CREATE TABLE IF NOT EXISTS checkout_starts (
          quoteId TEXT NOT NULL REFERENCES quotes(id),
          billerId TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotencyKey TEXT NOT NULL,
          PRIMARY KEY(quoteId, billerId, method),
          UNIQUE(method, idempotencyKey)
        );
        CREATE TABLE IF NOT EXISTS receipts (
          id TEXT PRIMARY KEY NOT NULL,
          quoteId TEXT NOT NULL UNIQUE REFERENCES quotes(id),
          billerId TEXT NOT NULL,
          resourceId TEXT NOT NULL,
          method TEXT NOT NULL,
          transactionId TEXT NOT NULL,
          settledAt INTEGER NOT NULL,
          UNIQUE(method, transactionId)
        );
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  issue(input: Quote): Quote {
    const quote = makeQuote(input);
    return this.db.transaction(() => {
      if (this.get(quote.id)) throw new QuoteStoreError("duplicate_quote");
      const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM quotes").get() as { n: number };
      if (n >= this.maxQuotes) throw new QuoteStoreError("capacity");
      this.db.prepare("INSERT INTO quotes (id, quote) VALUES (?, ?)").run(quote.id, JSON.stringify(quote));
      return quote;
    }).immediate();
  }

  get(id: string): Quote | undefined {
    const row = this.db.prepare("SELECT quote FROM quotes WHERE id = ?").get(id) as { quote: string } | undefined;
    return row && makeQuote(JSON.parse(row.quote) as Quote);
  }

  lookupReceipt(quoteId: string): Receipt | undefined {
    return this.db.prepare("SELECT * FROM receipts WHERE quoteId = ?").get(quoteId) as Receipt | undefined;
  }

  getAttempt(quoteId: string, method: string): PaymentAttempt | undefined {
    return this.db.prepare("SELECT * FROM payment_attempts WHERE quoteId = ? AND method = ?")
      .get(quoteId, method) as PaymentAttempt | undefined;
  }

  getCheckoutStart(quoteId: string, billerId: string, method: string): CheckoutStart | undefined {
    return this.db.prepare(
      "SELECT * FROM checkout_starts WHERE quoteId = ? AND billerId = ? AND method = ?",
    ).get(quoteId, billerId, method) as CheckoutStart | undefined;
  }

  recordCheckoutStart(quoteId: string, billerId: string, method: string, idempotencyKey: string): CheckoutStart {
    return this.db.transaction(() => {
      const quote = this.get(quoteId);
      if (!quote) throw new QuoteStoreError("unknown_quote");
      if (quote.billerId !== billerId || !quote.methods.includes(method) ||
          typeof idempotencyKey !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(idempotencyKey)) {
        throw new QuoteStoreError("attempt_conflict");
      }
      const prior = this.getCheckoutStart(quoteId, billerId, method);
      if (prior) {
        if (prior.idempotencyKey !== idempotencyKey) throw new QuoteStoreError("attempt_conflict");
        return prior;
      }
      this.db.prepare(`INSERT INTO checkout_starts (quoteId, billerId, method, idempotencyKey)
        VALUES (?, ?, ?, ?)`).run(quoteId, billerId, method, idempotencyKey);
      return { quoteId, billerId, method, idempotencyKey };
    }).immediate();
  }

  recordAttempt(quoteId: string, method: string, providerId: string, expiresAt: number): PaymentAttempt {
    return this.db.transaction(() => {
      const quote = this.get(quoteId);
      if (!quote) throw new QuoteStoreError("unknown_quote");
      if (!quote.methods.includes(method) || typeof providerId !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(providerId) ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > quote.expiresAt) {
        throw new QuoteStoreError("attempt_conflict");
      }
      const prior = this.getAttempt(quoteId, method);
      if (prior) {
        if (prior.providerId !== providerId || prior.expiresAt !== expiresAt) {
          throw new QuoteStoreError("attempt_conflict");
        }
        return prior;
      }
      if (this.lookupReceipt(quoteId) || this.db.prepare(
        "SELECT 1 FROM payment_attempts WHERE method = ? AND providerId = ?",
      ).get(method, providerId)) {
        throw new QuoteStoreError("attempt_conflict");
      }
      this.db.prepare(`INSERT INTO payment_attempts (quoteId, method, providerId, expiresAt)
        VALUES (?, ?, ?, ?)`).run(quoteId, method, providerId, expiresAt);
      return { quoteId, method, providerId, expiresAt };
    }).immediate();
  }

  fulfill(payment: SettledPayment): Receipt {
    return this.db.transaction(() => {
      const q = this.get(payment.quoteId);
      if (!q) throw new QuoteStoreError("unknown_quote");
      if (payment.status !== "settled" || payment.billerId !== q.billerId ||
          payment.payeeId !== q.payeeId || payment.resourceId !== q.resourceId ||
          payment.currency !== q.currency || payment.amountMinor !== q.amountMinor ||
          !q.methods.includes(payment.method) ||
          typeof payment.transactionId !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(payment.transactionId) ||
          !Number.isSafeInteger(payment.settledAt) || payment.settledAt <= 0 ||
          payment.settledAt >= q.expiresAt) {
        throw new QuoteStoreError("settlement_mismatch");
      }
      const receipt = this.lookupReceipt(q.id);
      if (receipt) {
        if (receipt.method !== payment.method || receipt.transactionId !== payment.transactionId) {
          throw new QuoteStoreError("quote_already_fulfilled");
        }
        return receipt;
      }
      if (this.db.prepare("SELECT 1 FROM receipts WHERE method = ? AND transactionId = ?")
        .get(payment.method, payment.transactionId)) {
        throw new QuoteStoreError("payment_already_used");
      }
      const result: Receipt = {
        id: randomUUID(), quoteId: q.id, billerId: q.billerId, resourceId: q.resourceId,
        method: payment.method, transactionId: payment.transactionId, settledAt: payment.settledAt,
      };
      this.db.prepare(`INSERT INTO receipts
        (id, quoteId, billerId, resourceId, method, transactionId, settledAt)
        VALUES (@id, @quoteId, @billerId, @resourceId, @method, @transactionId, @settledAt)`).run(result);
      return result;
    }).immediate();
  }

  close(): void {
    this.db.close();
  }
}
