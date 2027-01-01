# Pre-live checklist

MinuteGate 0.2 runs against simulated providers and test networks only. These
are the duties that the SDK cannot settle in test mode. Each belongs to the
host application (FanParking) or to a future live adapter, and each must be
closed before any live payment. They come from the review notes on the SDK
sprint PRs (#21 to #28). Owners are proposals for Gil and FanParking to
confirm.

| # | Duty | Proposed owner | Why the SDK cannot settle it now | What the SDK gives today |
| --- | --- | --- | --- | --- |
| 1 | Authenticate whoever approves a refund (`approvedBy`) and whoever closes a manual review (`operator`) | FanParking (D3: FanParking approves every refund) | Both are labels the host passes in; the SDK has no user identity | Optional `authorizeRefund` and `authorizeOperator` service options, which refuse before any state change. Default: allow, as before (docs/mg-51-refunds.md) |
| 2 | Verify an operator's manual refund reference against the node or the chain before confirming | Engineering with FanParking operations | Live Lightning and USDC refunds are paid outside the SDK; only the host's node or chain reader can check them | Optional `verifyManualReference` service option. Without it the reference is recorded as given |
| 3 | Pass the refund day's rate with every Lightning refund, from an agreed rate source | FanParking, rate source confirmed by Gil | The SDK has no rate source of its own for refunds; the rate is a merchant input | Optional `rate` on the refund input, checked (no more than 24 hours old) and recorded with the ceil-sat amount it gives. It stays optional so existing calls keep working |
| 4 | Keep the store object away from untrusted code | FanParking | `store.moveRefund` (and every other store method) is part of the public `Store` interface and runs without the service's checks or hooks. Narrowing it is a breaking change, left open for a decision | Refunds move only through `merchantService`; the free `moveRefund` function is not exported from any package entry |
| 5 | Database-backed provider books: `SessionBook` (Stripe), `InvoiceBook` (Lightning) and `UsdcBook` (USDC) | Engineering | The memory books serve one process; the file books are for tests and drills. A live deployment with several workers needs the merchant's database | Each book is an interface the adapter takes as an option (`book`). `put`, `void`, `owner`, `claim` and `claimAuthorization` must be first-writer-wins, exactly as the file books' exclusive creates are |
| 6 | Pin the checked address for Lightning Address requests | Engineering (live Lightning adapter) | The egress check resolves the host and refuses non-public addresses, then `fetch` resolves the name again. A host that changes its DNS answer between the two lookups (DNS rebinding) is a residual risk. Pinning needs a custom connection agent, which the global `fetch` does not take without a new dependency | Default-on egress check before each request, on the callback too; redirects refused; `resolveHost` and `allowPrivateHosts` options (docs/mg-43-lightning.md) |
| 7 | Add the tenant and environment to the Lightning checkout token | Engineering (live Lightning adapter) | The token binds the quote, start key, payee, network, amount and expiry, but not the merchant or environment. Quote IDs are random and every lookup is tenant-scoped in the store, so a token cannot cross merchants today; adding the claims changes the token format (a version 2 token) | Token version 1, HMAC-signed with the adapter's secret |
| 8 | Check the production switch at call time in live adapters | Engineering | Test adapters and the `Registry` refuse `NODE_ENV=production` when they are built, not on every call. A process that changes `NODE_ENV` after start keeps them | `Registry`, every test adapter, the simulators and `encodeInvoice` refuse production at construction; `dispatch` refuses it at call time |
| 9 | Never ship `minutegate/testing` in a production bundle | FanParking | The invoice encoder can mint mainnet (`lnbc`) invoices so tests can prove the adapter refuses them | The encoder and every simulator refuse production; nothing they make is payable |
| 10 | Give every instance the same `paused` switch, and supply it again on restart | FanParking operations | `paused` is a function the host passes in; the SDK stores nothing for it, so each process reads its own | Read on every call (docs/mg-49-runbook.md) |
| 11 | Decide whether the database's open-attempt index should cover `review` | Gil (a migration step) | `mg_attempt_open` covers `started`, `pending` and `unavailable`. `begin` checks every open state, review included, in its transaction, so a review attempt still blocks a new one. Adding review to the index is a new migration step | The transactional check in `begin` |
| 12 | Size the reconcile worker and the outbox reader | Engineering | `reconcileDue` and `deliveries` take a limit, now a positive integer capped at 1,000 per call | Bounded batches |
| 13 | Use `trace({resourceId})` from operator tools only | FanParking operations | It reads the merchant's whole quote table as text (no index, no migration) | Exact match across all quotes, the latest hold expiry first |
| 14 | Treat `ProviderEvent.occurredAtMs` as informational | Engineering (live adapters) | A provider's clock is not evidence; the SDK orders by state and checks `settledAtMs` against the hold | Documented in docs/mg-47-48-events-outbox.md |

## Already closed in the SDK

- Lightning Address `challenge()` never shows an invoice once a valid
  preimage was seen, and concurrent starts in one process ask the host for
  one invoice. Across processes the invoice book decides: the first stored
  invoice wins and the other host invoice is never shown, so it cannot be
  paid through MinuteGate.
- A malformed USDC chain read is unavailable, never "no payment".
- Unknown provider event kinds, unknown delivery outcomes and non-positive
  batch limits are refused.

## Still needs a merchant or Gil decision

- Whether a Lightning refund without a `rate` should be refused in a later
  release (a breaking change).
- Whether `moveRefund` should leave the public `Store` interface in a later
  release (a breaking change for callers and custom stores).
- Whether to add `review` to the open-attempt index (a migration step).
