import { createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { isProduction } from "../env.js";
import { identifier, select, type Quote } from "./core.js";
import { type Adapter, type ProviderEvent, type Result } from "./adapters.js";

// MG-44: a deterministic, file-backed test provider. It models a provider with
// idempotency keys: `initiate` charges at most once per start key, `lookup`
// finds the charge by start key, and a lookup that finds nothing voids the key
// so a late call can never charge it afterwards. The ledger is an append-only
// JSON-lines file, so a separate process (a restarted worker) sees the same
// provider state. Nothing here moves money; every charge is simulated.
export interface LedgerEntry {
  // "pending": the payer has been asked but has not paid yet.
  kind: "charge" | "void" | "pending";
  startKey: string;
  quoteId: string;
  resourceId: string;
  billerId: string;
  payeeRef: string;
  amountMinor: number;
  transactionId: string;
  settledAtMs: number;
}
export interface LedgerOptions {
  method: string;
  file: string;
  // Test hooks: answer pending, or charge and then lose the response.
  behaviour?: (quote: Quote) => "settle" | "pending" | "lose-response";
  // Test hook run right after a charge is written, before the response.
  afterCharge?: () => void;
  // MG-47: accept HMAC-SHA256 signed events (see signLedgerEvent).
  eventSecret?: string;
}
// Sign a simulated provider event the way ledgerProvider checks it.
export function signLedgerEvent(secret: string, event: ProviderEvent) {
  const payload = JSON.stringify(event);
  const signature = createHmac("sha256", secret).update(payload).digest("hex");
  return { payload, signature };
}
export function readLedger(file: string): LedgerEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerEntry);
}
export function ledgerProvider(options: LedgerOptions): Adapter {
  if (isProduction()) throw new Error("Test providers disabled in production");
  const {
    method,
    file,
    behaviour = () => "settle",
    afterCharge,
    eventSecret,
  } = options;
  // A final entry (charge or void) wins over any pending marker.
  const find = (startKey: string) => {
    const rows = readLedger(file).filter((e) => e.startKey === startKey);
    return rows.find((e) => e.kind !== "pending") ?? rows[0];
  };
  // Claim a start key exactly once across processes, as a provider's
  // idempotency store would. The loser waits for the winner's entry.
  async function claim(startKey: string, entry: LedgerEntry) {
    // The key becomes part of a file name: allow identifiers only.
    identifier(startKey);
    try {
      writeFileSync(file + "." + startKey, "", { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      for (let i = 0; i < 200; i++) {
        const prior = find(startKey);
        if (prior && prior.kind !== "pending") return prior;
        await new Promise((ok) => setTimeout(ok, 10));
      }
      throw new Error("Provider busy");
    }
    appendFileSync(file, JSON.stringify(entry) + "\n");
    return entry;
  }
  const settled = (e: LedgerEntry): Result => ({
    status: "settled",
    quoteId: e.quoteId,
    payeeRef: e.payeeRef,
    amountMinor: e.amountMinor,
    currency: "USD",
    transactionId: e.transactionId,
    settledAtMs: e.settledAtMs,
  });
  const events: Adapter["events"] = eventSecret
    ? {
        async authenticate(payload, signature) {
          const expected = Buffer.from(
            createHmac("sha256", eventSecret).update(payload).digest("hex"),
          );
          const given = Buffer.from(String(signature));
          if (given.length !== expected.length || !timingSafeEqual(given, expected))
            return null;
          return JSON.parse(payload) as ProviderEvent;
        },
      }
    : undefined;
  return {
    method,
    ...(events ? { events } : {}),
    actions: {
      async initiate(quote, startKey) {
        const prior = find(startKey);
        if (prior?.kind === "void") return { status: "declined" };
        if (prior?.kind === "charge") return settled(prior);
        const mode = behaviour(quote);
        if (mode === "pending") {
          // Read again: a lookup may have voided the key since the first
          // read. Then no pending marker is written at all.
          const current = find(startKey);
          if (current?.kind === "void") return { status: "declined" };
          if (current?.kind === "charge") return settled(current);
          if (!current) {
            appendFileSync(
              file,
              JSON.stringify({
                kind: "pending",
                startKey,
                quoteId: quote.quoteId,
                resourceId: quote.resourceId,
                billerId: quote.billerId,
                payeeRef: "",
                amountMinor: 0,
                transactionId: "",
                settledAtMs: 0,
              } satisfies LedgerEntry) + "\n",
            );
            // Another process may void the key between the read and the
            // write: the void wins (find prefers final entries), so decline.
            if (find(startKey)?.kind === "void") return { status: "declined" };
          }
          return { status: "pending" };
        }
        const d = select(quote, method);
        const charge: LedgerEntry = {
          kind: "charge",
          startKey,
          quoteId: quote.quoteId,
          resourceId: quote.resourceId,
          billerId: quote.billerId,
          payeeRef: d.payeeRef,
          amountMinor: quote.amountMinor,
          transactionId: "sim_" + startKey,
          settledAtMs: Date.now() - 1,
        };
        const entry = await claim(startKey, charge);
        if (entry.kind === "void") return { status: "declined" };
        if (entry === charge) afterCharge?.();
        if (mode === "lose-response") throw new Error("Response lost");
        return settled(entry);
      },
      async verify() {
        return { status: "pending" };
      },
      async lookup(quote, startKey) {
        const prior = find(startKey);
        if (prior?.kind === "charge") return settled(prior);
        if (prior?.kind === "void") return { status: "declined" };
        // Asked but not paid yet: still open, not lost.
        if (prior?.kind === "pending") return { status: "pending" };
        // Not found: void the key so it can never charge later.
        const entry = await claim(startKey, {
          kind: "void",
          startKey,
          quoteId: quote.quoteId,
          resourceId: quote.resourceId,
          billerId: quote.billerId,
          payeeRef: "",
          amountMinor: 0,
          transactionId: "",
          settledAtMs: 0,
        });
        return entry.kind === "charge" ? settled(entry) : { status: "declined" };
      },
    },
  };
}
