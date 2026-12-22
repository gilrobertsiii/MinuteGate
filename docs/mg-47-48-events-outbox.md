# MG-47 and MG-48 · signed events, reconciliation and the receipt outbox

Builds on docs/mg-41-attempts.md. Test providers only; no live funds.

## Provider events (MG-47)

`service.ingest(method, payload, signature)` accepts an event only when:

1. the method's adapter verifies the signature and returns a `ProviderEvent`
   (`Adapter.events.authenticate`; any error counts as a rejection);
2. the event's environment is the merchant's;
3. its start key belongs to an attempt of this merchant with the same method;
4. its account is the payee of that method in the frozen offer;
5. its result passes the same checks as any provider answer (quote, payee,
   amount, currency, settlement time).

Each event ID is stored once per merchant (`mg_provider_events`, key
`evt:<method>:<id>`) in the same transaction that applies it, so a replay is a
no-op (`duplicate: true`) and a crash cannot apply an event without recording
it. Stale events never regress a resolved attempt. A `reversed` event marks the
matching settlement `reversed`, keeps the receipt as evidence and adds
`reversed` to the quote's compensation case.

## Reconciliation worker (MG-47)

Every attempt is queued in `mg_schedules` when it is claimed. Run
`service.reconcileDue(limit)` on a timer: each due open attempt is looked up by
its start key, then rescheduled with doubling backoff from `reconcileBaseMs`
(default 5 s, capped at one hour). After `maxReconcileRetries` checks (default
6) without a final answer, the attempt moves to `review` with
`nextAction: "operator_review"`. A review attempt still blocks every new charge
on the quote, by any method; only a final answer (settled, declined, rejected)
moves it on. Adapters without `lookup` reach review the same way.

## Receipt outbox (MG-48)

The first settlement on a quote writes the receipt and one delivery event
(`mg_notifications`, ID `mgn_<receipt>`) in one transaction. The merchant:

1. reads `service.deliveries(limit)` (pending events, oldest first);
2. applies its effect keyed by the stable `receiptId`, so a replay after a
   crash applies nothing twice;
3. calls `service.acknowledge(id, "delivered")` (idempotent) or
   `acknowledge(id, "lost")` when the inventory is gone. Lost keeps all
   payment evidence and adds `inventory_lost` to the compensation case.

`service.status(quoteId)` reports `paid` and `delivery` separately. Paid with
delivery `pending` means paid but not delivered; nothing in the SDK reports a
booking as confirmed.

A payment that settled before the hold expired but was only learned about
afterwards still gets a receipt and is flagged `discoveredLate`. A payment that
settled after the hold expired is a different case: it is stored as a `late`
settlement with no receipt, the attempt is rejected and the compensation case
gets `late_payment`.

## Migrations

Step 4 adds `mg_attempt_keys` and `mg_schedules`; step 5 adds a unique index
so each quote has at most one delivery event. Both are additive. Attempts
claimed before step 4 have no schedule row; reconcile them by ID. Receipts
recorded before step 5 get their delivery event the first time `deliveries()`
or `status()` reads the outbox, and compensation cases written before it are
read with an empty reason list (or `duplicate_settlement` when they already
list extra settlements).
