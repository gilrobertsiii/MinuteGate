import { createHash } from "node:crypto";
import { makeQuote, type PaymentAdapter, type ProviderResult, type Quote } from "../payment-adapter.js";
import type { QuoteStore } from "../quote-store.js";

interface Session {
  id: string;
  livemode: boolean;
  url?: string;
  expires_at: number;
  client_reference_id?: string;
  metadata?: { biller_id?: string; resource_id?: string };
  currency?: string;
  amount_total?: number;
  status?: string;
  payment_status?: string;
  payment_intent?: { latest_charge?: { id: string; paid: boolean; captured: boolean; status: string; created: number; livemode: boolean; amount_captured: number; currency: string; refunded?: boolean; amount_refunded?: number; disputed?: boolean } };
}
export const STRIPE_TEST = "stripe-test";
const testSessionId = /^cs_test_[A-Za-z0-9_]{1,240}$/;
const api = "https://api.stripe.com/v1/checkout/sessions";

export class StripeTestAdapter implements PaymentAdapter {
  constructor(
    private readonly key: string,
    private readonly store: QuoteStore,
    private readonly request: typeof fetch = fetch,
  ) {
    if (!/^(?:sk|rk)_test_[A-Za-z0-9_]+$/.test(key)) throw new Error("A Stripe sandbox key is required");
  }

  private async session(url: string, init: RequestInit = {}): Promise<Session> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", "Bearer " + this.key);
    const res = await this.request(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error("Stripe sandbox request not confirmed");
    return await res.json() as Session;
  }

  private matches(q: Quote, s: Session): boolean {
    return s?.livemode === false && testSessionId.test(s.id) &&
      s.client_reference_id === q.id && s.metadata?.biller_id === q.billerId &&
      s.metadata?.resource_id === q.resourceId && s.currency === "usd" && s.amount_total === q.amountMinor &&
      s.expires_at === Math.floor(q.expiresAt / 1000);
  }

  async start(input: Quote, now = Date.now()): Promise<{ id: string; url: string; expiresAt: number }> {
    const q = makeQuote(input);
    if (q.payeeId !== "stripe-sandbox" || !q.methods.includes(STRIPE_TEST)) throw new Error("Stripe sandbox is not offered");
    const deadline = Math.floor(q.expiresAt / 1000);
    const remaining = deadline * 1000 - now;
    const idempotency = createHash("sha256").update(JSON.stringify([q.billerId, q.id, STRIPE_TEST])).digest("hex");
    const retry = !!this.store.getCheckoutStart(q.id, q.billerId, STRIPE_TEST);
    if (deadline * 1000 <= now || remaining > 86_400_000 || (!retry && remaining < 1_860_000)) {
      throw new Error("Not enough time remains to open a Stripe sandbox checkout");
    }
    const body = new URLSearchParams({
      mode: "payment", "payment_method_types[0]": "card",
      success_url: "http://127.0.0.1:4021/sandbox/return",
      cancel_url: "http://127.0.0.1:4021/sandbox/return",
      client_reference_id: q.id, expires_at: String(deadline),
      "metadata[biller_id]": q.billerId, "metadata[resource_id]": q.resourceId,
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][product_data][name]": "MinuteGate synthetic quote",
      "line_items[0][price_data][unit_amount]": String(q.amountMinor),
      "line_items[0][quantity]": "1",
    });
    this.store.recordCheckoutStart(q.id, q.billerId, STRIPE_TEST, idempotency);
    const s = await this.session(api, { method:"POST", body, headers: { "Idempotency-Key": idempotency } });
    const checkout = s.url ? new URL(s.url) : undefined;
    if (!this.matches(q,s) || checkout?.origin !== "https://checkout.stripe.com") {
      throw new Error("Stripe sandbox session does not match the quote");
    }
    return { id:s.id, url:checkout.href, expiresAt:s.expires_at * 1000 };
  }

  async resume(q: Quote, id: string): Promise<{ url?: string; status?: string }> {
    if (q.payeeId !== "stripe-sandbox" || !testSessionId.test(id)) throw new Error("Invalid Stripe sandbox session");
    const s = await this.session(api + "/" + encodeURIComponent(id));
    if (!this.matches(q,s) || s.id !== id) throw new Error("Stripe sandbox session does not match the quote");
    const url = s.url ? new URL(s.url) : undefined;
    if (s.status === "open" && url?.origin === "https://checkout.stripe.com") return { url:url.href, status:s.status };
    return { status:s.status };
  }

  async verify(q: Quote, proof: string): Promise<ProviderResult> {
    if (q.payeeId !== "stripe-sandbox" || !testSessionId.test(proof)) return { status:"failed" };
    const s = await this.session(api + "/" + encodeURIComponent(proof) + "?expand[]=payment_intent.latest_charge");
    if (!this.matches(q,s) || s.id !== proof) return { status:"failed" };
    if (s.status === "expired") return { status:"failed" };
    if (s.status !== "complete" || s.payment_status !== "paid") return { status:"pending" };
    const c = s.payment_intent?.latest_charge;
    if (!c || c.livemode !== false || !c.paid || !c.captured || c.status !== "succeeded" ||
        c.refunded || (c.amount_refunded ?? 0) > 0 || c.disputed ||
        c.amount_captured !== q.amountMinor || c.currency !== "usd" || !Number.isSafeInteger(c.created)) return { status:"failed" };
    return {status:"settled", transactionId:c.id, quoteId:q.id, billerId:q.billerId, payeeId:q.payeeId,
      resourceId:q.resourceId, method:STRIPE_TEST, currency:"USD", amountMinor:q.amountMinor, settledAt:c.created*1000};
  }
}
