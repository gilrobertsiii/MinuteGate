import { randomUUID } from "node:crypto";
import {
  destination,
  identifier,
  readQuote,
  readTerms,
  type Destination,
  type Environment,
  type Terms,
} from "./core.js";
import { type Store, tenantKey } from "./store.js";
import { type Registry } from "./adapters.js";

export interface Merchant {
  billerId: string;
  environment: Environment;
  retryBase: string;
  destinations: readonly Destination[];
}
// Resolve the session using trusted application code, never the checkout body.
export async function merchantService(
  authenticate: () => Promise<Merchant | null>,
  store: Store,
  registry: Registry,
  capacity = 10000,
) {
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
    prune: (beforeMs: number) => store.prune(tenant, beforeMs),
  };
}
