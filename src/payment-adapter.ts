export interface Quote {
  readonly id: string;
  readonly billerId: string;
  readonly payeeId: string;
  readonly resourceId: string;
  readonly currency: "USD";
  readonly amountMinor: number;
  readonly expiresAt: number;
  readonly methods: readonly string[];
}

export interface SettledPayment {
  status: "settled";
  transactionId: string;
  quoteId: string;
  billerId: string;
  payeeId: string;
  resourceId: string;
  method: string;
  currency: string;
  amountMinor: number;
  settledAt: number;
}
export type ProviderResult = SettledPayment | { status: "pending" } | { status: "failed" };
export type Verification = ProviderResult | { status: "rejected"; reason: string };

export interface PaymentAdapter {
  // Implementations retrieve settlement from the provider, not from caller assertions.
  verify(quote: Quote, proof: string): Promise<ProviderResult>;
}

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function makeQuote(input: Quote): Readonly<Quote> {
  const { id, billerId, payeeId, resourceId, currency, amountMinor, expiresAt, methods } = input;
  if (![id, billerId, payeeId, resourceId].every(identifier) ||
      currency !== "USD" || !positiveInteger(amountMinor) || !positiveInteger(expiresAt) ||
      !Array.isArray(methods) || methods.length === 0 || methods.length > 16 ||
      !Array.from(methods).every(identifier) || new Set(methods).size !== methods.length) {
    throw new TypeError("Invalid payment quote");
  }
  return Object.freeze({
    id, billerId, payeeId, resourceId, currency, amountMinor, expiresAt,
    methods: Object.freeze([...methods]),
  });
}

export async function verifyPayment(
  input: Quote,
  method: string,
  proof: string,
  adapters: ReadonlyMap<string, PaymentAdapter>,
  now = Date.now(),
): Promise<Verification> {
  const quote = makeQuote(input);
  if (!quote.methods.includes(method)) return { status: "rejected", reason: "method_not_offered" };
  const adapter = adapters.get(method);
  if (!adapter) return { status: "rejected", reason: "method_disabled" };
  if (typeof proof !== "string" || !proof.trim() || proof.length > 512) {
    return { status: "rejected", reason: "invalid_proof" };
  }

  let outcome: ProviderResult;
  try {
    outcome = await adapter.verify(quote, proof);
  } catch {
    return { status: "pending" };
  }
  if (outcome?.status === "failed" || outcome?.status === "pending") {
    if (outcome.status === "pending" && now >= quote.expiresAt) {
      return { status: "rejected", reason: "quote_expired" };
    }
    return { status: outcome.status };
  }
  if (outcome?.status !== "settled" ||
      !identifier(outcome.transactionId) || outcome.quoteId !== quote.id ||
      outcome.billerId !== quote.billerId || outcome.payeeId !== quote.payeeId ||
      outcome.resourceId !== quote.resourceId || outcome.method !== method ||
      outcome.currency !== quote.currency || outcome.amountMinor !== quote.amountMinor ||
      !positiveInteger(outcome.settledAt) || outcome.settledAt > now ||
      outcome.settledAt >= quote.expiresAt) {
    return { status: "rejected", reason: "settlement_mismatch" };
  }
  return {
    status: "settled", transactionId: outcome.transactionId, quoteId: quote.id,
    billerId: quote.billerId, payeeId: quote.payeeId, resourceId: quote.resourceId,
    method, currency: quote.currency, amountMinor: quote.amountMinor,
    settledAt: outcome.settledAt,
  };
}
