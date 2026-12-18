import { Registry } from "../src/sdk/adapters.js";
import { merchantService, type Merchant } from "../src/sdk/server.js";
import type { Store } from "../src/sdk/store.js";
import type { Terms } from "../src/sdk/core.js";

// The host resolves the session and prices its resource. No customer data enters the SDK.
export async function quoteCheckout(
  session: () => Promise<Merchant | null>,
  store: Store,
  pricedCheckout: Terms,
  requestKey: string,
) {
  const registry = new Registry([
    {
      method: "mock",
      actions: { verify: async () => ({ status: "pending" }) },
    },
  ]);
  const service = await merchantService(session, store, registry);
  return service.issue(pricedCheckout, requestKey);
}
