import { resolve } from "node:path";
import { StripeTestAdapter, STRIPE_TEST } from "../src/adapters/stripe-test.js";
import { verifyPayment } from "../src/payment-adapter.js";
import { QuoteStore } from "../src/quote-store.js";

// This CLI is intentionally not called by CI or the local evidence command.
async function main() {
  const [action, file] = process.argv.slice(2);
  if (process.env.MINUTEGATE_REALBOX !== "stripe-sandbox" || !file || !["start","verify"].includes(action)) {
    throw new Error("Usage: MINUTEGATE_REALBOX=stripe-sandbox npm run sandbox:stripe -- start|verify <disposable-db>");
  }
  const store = new QuoteStore(resolve(file));
  const adapter = new StripeTestAdapter(process.env.STRIPE_TEST_SECRET_KEY ?? "", store);
  const id = "stripe-" + (await import("node:crypto")).createHash("sha256")
    .update(resolve(file)).digest("hex").slice(0,32);
  try {
    const existing = store.get(id);
    const quote = existing ?? (action === "start" ? store.issue({
      id, billerId:"synthetic-stripe",payeeId:"stripe-sandbox",resourceId:"api-access",
      amountMinor:125,currency:"USD",expiresAt:Math.floor(Date.now()/1000)*1000+3_600_000,methods:[STRIPE_TEST],
    }) : undefined);
    if (!quote) throw new Error("Start this synthetic case first");
    const receipt = store.lookupReceipt(id);
    if (receipt) { console.log("FULFILLED · existing synthetic entitlement"); return; }
    const attempt = store.getAttempt(id,STRIPE_TEST);
    if (action === "start") {
      if (attempt) {
        const resume = await adapter.resume(quote,attempt.providerId);
        if (resume.url) console.log("Resume the original Stripe sandbox checkout:", resume.url);
        else console.log("Existing checkout:",resume.status,"· use verify; no new checkout created");
        return;
      }
      const session = await adapter.start(quote);
      store.recordAttempt(id,STRIPE_TEST,session.id,session.expiresAt);
      console.log("Stripe sandbox only · open privately and use Stripe test payment details:",session.url);
      return;
    }
    if (!attempt) throw new Error("No saved Stripe sandbox checkout");
    const result = await verifyPayment(quote,STRIPE_TEST,attempt.providerId,new Map([[STRIPE_TEST,adapter]]));
    if (result.status === "settled") {
      store.fulfill(result);
      console.log("FULFILLED · one synthetic entitlement");
    } else {
      console.log("NOT FULFILLED ·",result.status);
    }
  } finally {
    store.close();
  }
}
main().catch((error: unknown)=>{
  // Never echo provider responses, auth values, or payment identifiers on error.
  console.error(error instanceof Error ? error.message : "Stripe sandbox run not confirmed");
  process.exitCode=1;
});
