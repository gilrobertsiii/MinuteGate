# MG-42: Stripe Embedded Checkout verification (read-only, test mode)

`minutegate/adapters/stripe` checks Stripe Embedded Checkout sessions that the
merchant created, for card and eligible Apple Pay. The SDK never creates a
session, never moves money and never makes host transfers in this phase. It
imports the merchant's session for one attempt, reads it back server-side, and
settles only on a successful capture that matches the frozen quote.

## Flow

1. `svc.begin(quoteId, "card", key)`, then `svc.initiate(attemptId)`, which
   returns `pending` until a session is imported.
2. The merchant creates the session with:
   - **`client_reference_id`:** the quote ID
   - **metadata:** `mg_quote`, `mg_key` (the attempt's start key) and `mg_biller`
   - **`expires_at`:** inside the hold
3. `card.importSession(quote, startKey, sessionId)` binds that session to the
   attempt. Importing it again is a resume. Any other session for the attempt
   is refused (`taken`), so import and resume never create or accept a second
   session.
4. On the payer's return, `svc.verify(attemptId, sessionId)`. The return URL
   is only a session ID to read back. A browser redirect never authorizes
   delivery.

## What settles

The session is read back as the configured account, and all of this must hold:

- **Session:** test mode, `mode: payment`, the account matches, and the
  binding (quote, start key and biller) matches. Currency USD, exact amount,
  and `expires_at` inside the hold.
- **Status:** `status: complete` and `payment_status: paid`.
- **Payment intent:** `succeeded`, with the exact amount received, and
  `capture_method` of `automatic` or `automatic_async`.
- **Latest charge:** paid, captured, succeeded, test mode, with the exact
  amount captured, `refunded: false` and `amount_refunded: 0`.
- **Method:** a card, plain or in an eligible wallet (Apple Pay by default).

The transaction ID is the payment intent ID.

A charge that is refunded — fully (`refunded: true`) or partially
(`amount_refunded > 0` while `refunded` stays false) — or disputed is never
reported as settled (`rejected`). Missing or invalid `amount_refunded` is
treated the same. D3 applies: FanParking approves every refund and owns
disputes (MG-51).

Manual or any other deferred capture (`capture_method` other than
`automatic` / `automatic_async`) never settles: Stripe's `Charge.created`
is the authorization time for those sessions, not capture completion, so it
is not used as `settledAtMs`. A payment authorized before the hold expired
and captured after it would otherwise look on-time. Automatic capture is
required so `Charge.created` is only used for automatic-capture charges.

While the session is still `open`, or the payment intent is still capturable
or in flight (`requires_capture`, `requires_payment_method`,
`requires_confirmation`, `requires_action`, `processing`), the attempt stays
`pending`. An open attempt blocks a replacement collection on the quote.
`importSession` does not refuse these sessions: the merchant may already have
created one.

If money was captured on a manual-capture intent (the intent `succeeded`, or
any amount was received or captured), the attempt also stays `pending`, never
`settled`. Closing it would let a replacement collection charge the payer
again, so reconciliation hands it to operator review after its retries
(Gil, Dec 24). Only a finished intent with nothing captured, for example
`canceled` or `expired` with no capture, is `rejected`.

If the session is still open, or a card was declined and the payer can try
another card (card fallback), the answer is `pending`. For automatic capture,
an expired session with no capture is `declined`.

A returned session ID does not say which attempt it was sent for, so
`verify` can only settle; anything else it finds reads as `pending`. The
closing outcomes (`rejected`, `declined`) come from reconciliation, which
reads the attempt's own session. An earlier attempt's refunded or expired
session replayed against a replacement never closes the replacement.

## D1 timing

A new start needs 31 minutes of hold left. Card holds are 35 minutes, with 31
to pay. A 30-minute agent hold gets an explicit
`{ok: false, reason: "insufficient_time", remainingMs, minimumMs}`.

- **Resume:** resuming an imported session is allowed at any time.
- **Already paid:** a session paid before its import is accepted whatever the
  time left, so the payment is never lost.
- **No session:** reconciliation keeps the attempt `pending` while a new start
  is still possible, and declines it after that.

## Device-dependent and sandbox cases (not run)

These need the dedicated Stripe test account from MG-52, which Gil sets up and
enters the keys for. Until they run, the live sandbox path stays unused and no
J3 evidence is claimed:

- J3: a merchant-created test session read through `stripeSandboxReader`,
  paid, declined and expired.
- Apple Pay on a real device, with domain verification. Wallet eligibility is
  checked from the charge's `payment_method_details` only.
- The 35-minute card hold measured against Stripe's own timer in test mode.

`stripeSandboxReader(key, account)` accepts test keys only (`sk_test_` or
`rk_test_`). It pins the account with `Stripe-Account`, only reads
(`GET ...?expand[]=payment_intent.latest_charge`), refuses redirects, reads
at most 256 KiB of response, and is refused in production. Before a session
is returned, `readStripeSession` requires `capture_method` on a payment
intent and a non-negative integer `amount_refunded` on a charge, so those
fields cannot be dropped before the adapter evaluates the session.
