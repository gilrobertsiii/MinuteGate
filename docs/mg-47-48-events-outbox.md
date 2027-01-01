# MG-47 and MG-48 · signed events, reconciliation and the receipt outbox

Builds on docs/mg-41-attempts.md. Test providers only; no live funds.

## Provider events (MG-47)

`service.ingest(method, payload, signature)` accepts an event only when:

1. the method's adapter verifies the signature and returns a `ProviderEvent`
   (`Adapter.events.authenticate`; any error counts as a rejection);
2. the event's environment is the merchant's;
3. its start key belongs to an attempt of this merchant with the same method;
4. its account is the payee of that method in the frozen offer;
5. its kind is `status` or `reversed` (any other kind is rejected);
6. its result passes the same checks as any provider answer (quote, payee,
   amount, currency, settlement time). A signed settlement that fails these
   checks is recorded as `rejected`, from any open state, review included.

Each event ID is stored once per merchant (`mg_provider_events`, key
`evt:<method>:<id>`) in the same transaction that applies it, so a replay is a
no-op (`duplicate: true`) and a crash cannot apply an event without recording
it. The key does not include the attempt: an event ID the provider reuses for
another attempt is also a replay and changes nothing. Stale events never
regress a resolved attempt, but a signed in-time settlement for an attempt
that was already declined is still kept: it settles the attempt and, if the
quote has no receipt yet, becomes its receipt (otherwise a
`duplicate_settlement` case). `occurredAtMs` is informational: events are
not ordered or expired by the provider's clock. A `reversed` event marks the
matching settlement `reversed`, keeps the receipt as evidence and adds
`reversed` to the quote's compensation case.

## Reconciliation worker (MG-47)

Every attempt is queued in `mg_schedules` when it is claimed. Run
`service.reconcileDue(limit)` on a timer (the limit is a positive integer,
capped at 1,000 per call): each due open attempt is looked up by
its start key, then rescheduled with doubling backoff from `reconcileBaseMs`
(default 5 s, capped at one hour). After `maxReconcileRetries` checks (default
6) without a final answer, the attempt moves to `review` with
`nextAction: "operator_review"`. A review attempt still blocks every new charge
on the quote, by any method; only a final answer (settled, declined, rejected)
moves it on. Adapters without `lookup` reach review the same way.

## Receipt outbox (MG-48)

The first settlement on a quote writes the receipt and one delivery event
(`mg_notifications`, ID `mgn_<receipt>`) in one transaction. The merchant:

1. reads `service.deliveries(limit)` (pending events, oldest first; the
   limit is a positive integer, capped at 1,000 per call);
2. applies its effect keyed by the stable `receiptId`, so a replay after a
   crash applies nothing twice;
3. calls `service.acknowledge(id, "delivered")` (idempotent) or
   `acknowledge(id, "lost")` when the inventory is gone. Any other outcome
   is refused. Lost keeps all payment evidence and adds `inventory_lost` to
   the compensation case.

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
claimed before step 4 get their start key row and, if open, a schedule due at
once, the first time the reconcile worker or an event reads them, so they need
no manual reconcile. A legacy attempt row whose body is unreadable gets a
marker key that no lookup can name, so it is skipped from then on and cannot
hold up the rows behind it. Receipts recorded before step 5 get their delivery
event the first time `deliveries()` or `status()` reads the outbox.
Compensation cases written before reasons existed are read with an empty
reason list (or `duplicate_settlement` when they already list extra
settlements).

The unique index `mg_attempt_open` (step 3) covers `started`, `pending` and
`unavailable`, not `review`. `begin` checks every open state, review
included, inside its transaction, so a review attempt still blocks a new one;
the database index is a second guard for the first three only. Adding review
to it is a migration step, left open for a decision.
