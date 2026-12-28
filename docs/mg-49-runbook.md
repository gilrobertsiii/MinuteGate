# MG-49: payment metrics and incident recovery runbook

This runbook is for a merchant operator running MinuteGate in a test
environment. It has no marketplace interface. Owners and thresholds below are
proposals for Gil and FanParking operations to confirm.

## Metrics: `svc.metrics()`

Results are per environment (the service's own) and per payment method. Every
value is a count or an age in milliseconds:

| Field | Meaning |
| --- | --- |
| `openAttempts`, `oldestOpenMs` | Open attempts (started, pending, unavailable or review: every state that blocks a new attempt), and the age of the oldest |
| `reviewAttempts` | Attempts that ran out of reconcile retries (also counted in `openAttempts`) |
| `quotesWithRetries` | Quotes with more than one attempt |
| `duplicateSettlements`, `lateSettlements`, `reversedSettlements` | Settlement mismatches |
| `reusedTransactions` | A provider transaction offered for another quote or attempt |
| `paidUndelivered`, `oldestUndeliveredMs`, `lostDeliveries` | Receipts the merchant has not confirmed, or lost |
| `openRefunds`, `oldestRefundMs`, `manualReviewRefunds` | Refunds not yet confirmed or failed |

## Trace: `svc.trace({quoteId})` or `svc.trace({resourceId})`

A trace shows one checkout from end to end:

- the quote's terms and methods
- every attempt, with its state, retries and next action
- the receipt
- every settlement
- the delivery event
- the compensation case
- the refunds, with their audit trail

A trace never includes credentials, grants, proofs, payment or retry URLs,
attempt start keys, refund references (fingerprints only) or customer data.
Tests check this. Transaction IDs are kept, because operators need them to
match the provider's records.

A resource lookup searches all of the merchant's quotes and returns the one
with the latest hold expiry for that resource ID. It is a text match on the
stored quote (no index), so it reads the whole quote table of the merchant:
fine for an operator, not for a request path. Use the quote ID when you have
it.

## Alerts (proposed)

| Signal | Threshold | Owner | Escalate to |
| --- | --- | --- | --- |
| `oldestOpenMs` | over 15 min, or over the invoice or payment window for Lightning and USDC | Engineering on call | Gil after 1 h |
| `reviewAttempts` | any | Engineering on call | FanParking operations, same day |
| `duplicateSettlements`, `lateSettlements` | any | FanParking operations (refund per D3) | Gil within 1 business day |
| `reusedTransactions` | any | Debug and Security | Gil immediately |
| `reversedSettlements` | any | FanParking operations (disputes per D3) | Gil within 1 business day |
| `oldestUndeliveredMs` | over 5 min | FanParking operations | Engineering after 30 min |
| `lostDeliveries` | any | FanParking operations (refund) | Gil within 1 business day |
| `manualReviewRefunds`, `oldestRefundMs` | over 24 h | FanParking operations lead | Gil |

## Rollback: stop new payments, keep recovery

Turn on `paused` in the service options, which is a function read on every
call. It lives in the process that created the service: the SDK stores
nothing for it. Every instance and worker must be given the same switch (read
it from shared configuration, such as a database flag or environment
variable that all of them see), and it must be supplied again when a process
restarts, or that process takes new payments again. While it is on:

- **Stopped:** `issue`, `begin` and `initiate` refuse with "New payments
  paused".
- **Still running:** `verify` for attempts already shown to a payer,
  `reconcile` and `reconcileDue`, `ingest`, `deliveries` and `acknowledge`,
  and every refund call.

Keep the reconcile worker running until `openAttempts` is 0 for every method.
Keep the delivery worker running until `paidUndelivered` is 0. Leave refunds
to finish. Never delete store tables during a rollback: the store migrations
are additive, so an older SDK version still reads them.

## Provider outage drill

`test/ops.test.ts` simulates an outage. During it, some starts charge and lose
the answer, and others fail before charging. Every attempt ends up
`unavailable`, and each one blocks a second charge on its quote. After
recovery, `reconcileDue` resolves each attempt as settled or declined. The
drill then checks the simulated ledger: every charge has its settlement, so
there is zero unexplained variance. The MG-44 recovery drill
(`npm run drill:recovery`) covers crashes and restarts the same way.

## Steps in an incident

1. Read `svc.metrics()` and note which method is affected.
2. If new charges could be at risk, turn on `paused`.
3. Run `reconcileDue` until the open attempts drain. Anything left in
   `review` needs an operator, who uses `trace` and the provider's dashboard.
4. Refund extra, late or lost-inventory settlements as D3 sets out
   (FanParking approves).
5. Turn `paused` off once the provider is healthy and the metrics are clear.
   Record the incident on the MG ticket.

## Test-only helpers

`svc.dispatch(quoteId, method, op, reference)` runs one adapter capability
against a stored quote, outside the attempt guards. It exists for tests and
drills, is never part of an incident step, and refuses to run when
`NODE_ENV` names production.
