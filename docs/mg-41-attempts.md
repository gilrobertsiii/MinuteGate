# MG-41 design note · durable attempts and settlement evidence

Status: implemented on branch `mg-41-attempt-claims`. Test providers only.
No live funds. This note records the decisions later tickets build on.

## Attempt state machine

```
begin ──► started ──► pending ◄──► unavailable
              │          │            │
              ├──────────┴────────────┴──► declined | rejected   (resolved, frees the quote)
              └──────────┴────────────┴──► settled               (resolved, final)
declined | rejected ──(reconcile finds a payment)──► settled
```

- `started`, `pending` and `unavailable` are open. An open attempt blocks any
  new payable attempt on the same quote, for every method, until it resolves.
- A provider call slower than `providerTimeoutMs` (default 15 s) records
  `unavailable`. Only `reconcile` (adapter `lookup`) moves it on.
- Resolved attempts never regress. `verify` and `initiate` on a resolved
  attempt make no provider call. `reconcile` still runs, so a late payment on a
  declined attempt is recorded rather than lost.

## Claim before I/O

`begin(quoteId, method, requestKey)` runs in one store transaction (tenant
advisory lock on PostgreSQL, `BEGIN IMMEDIATE` on SQLite):

1. A known request key returns its attempt. A different quote or method for the
   same key is a conflict.
2. A quote that already has a receipt returns that receipt and its attempt,
   whatever key or method is used.
3. Any open attempt on the quote fails the call with `Attempt unresolved`.
4. Otherwise the quote must be unexpired and offer the method, and the quote
   must have fewer than `maxAttempts` (default 20) attempts. A new attempt is
   written with a random provider start key (`mgk_…`) and the request key is
   recorded in `mg_starts`.

The provider start key is issued once per logical attempt, so racing workers
and retries hand the provider the same idempotency key. Provider calls happen
in `initiate`, `verify` and `reconcile` with no transaction open. The result is
then applied in a second, short transaction. A partial unique index
(`mg_attempt_open`) backs rule 3 at the database level.

## Transaction uniqueness

Every settled result claims a row in `mg_transactions`, keyed by
`[environment, method, network, payeeRef, transactionId]`. The key is global
across billers: two billers that share a payee account and network cannot both
count one transaction. The first claim wins. A later claim by another attempt
is rejected, the attempt becomes `rejected` (if still open) and the evidence is
kept in `mg_provider_events` with state `transaction_reused`. A replay by the
owning attempt is idempotent.

## One winner, one compensation case

Settlement rows are keyed by the scoped transaction, so a replay of one
transaction is a no-op while a different transaction is a new fact, even when
two concurrent verifications of the same attempt confirm it. The first
settlement on a quote writes the receipt (`mg_receipts`, one per quote) and a
`won` row in `mg_settlements`. Any further settlement on the same quote, by any
attempt or method, is stored as `conflict` and appended to the quote's single
compensation case in `mg_compensations` (state `open`, winner, extra
settlements). Once a quote has a receipt, `initiate` and `verify` on any other
attempt make no provider call; only `reconcile` still asks the provider, so a
payment already in flight is recorded rather than lost. Retries always return the winning receipt. MG-51 turns open
cases into refunds; until then they are operator work (MG-49).

## Tables and migrations

Migration step 3 is additive: `mg_attempt_open` (partial unique index),
`mg_transactions` and `mg_compensations`. Prune treats both new tables as
evidence and never removes a quote they reference.

Reserved for later branches, so they do not collide in `src/sdk/store.ts`:

| Step | Ticket | Planned use |
| --- | --- | --- |
| 4 | MG-47 | provider event IDs (`mg_provider_events` gains a unique provider-scoped event key), retry schedule on attempts |
| 5 | MG-48 | outbox rows in `mg_notifications`, written in the same transaction as the receipt |
| 6 | MG-51 | refund ledger in `mg_refunds`, amount-collected guard per receipt |

## Not in MG-41

- Signed provider events, backoff and operator review (MG-47).
- Delivery and the outbox (MG-48). A receipt here is settlement evidence only,
  never a confirmed booking.
- Per-method deadline fit (for example the 31-minute Stripe minimum) belongs
  to each adapter (MG-42, MG-43, MG-46).
- An attempt left `started` by a crashed worker stays blocking until
  `reconcile` resolves it. Adapters without `lookup` need operator review.
