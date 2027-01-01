# MG-46: USDC on Base with x402 v2, and MG-8 gate 8

`minutegate/adapters/usdc` verifies and reconciles USDC payments made through
a merchant-configured x402 v2 facilitator. It works on Base Sepolia
(`eip155:84532`) only: no Base mainnet, no live funds. The simulated chain,
facilitator and payers are in `minutegate/testing`. The Circle wallet and
spike stay with MG-3.

## Flow

1. `svc.begin(quoteId, "usdc", key)`, then `svc.initiate(attemptId)`. This
   records the payment requirements for the attempt and returns `pending`.
2. `usdc.challenge(attempt.startKey)` returns the `PAYMENT-REQUIRED` header
   (base64 JSON). It pins:
   - **scheme:** `exact`
   - **network**
   - **asset:** the USDC contract
   - **amount:** exact token units, at 10,000 units per cent
   - **payTo**
   - **maxTimeoutSeconds:** 300 s by default, and never past the hold
   - **binding:** a signed attempt binding in `extra.mg`, which x402 clients
     echo back in `accepted`
3. The payer retries with `PAYMENT-SIGNATURE`. `svc.verify(attemptId, proof)`
   checks it, asks the facilitator to verify, claims the attempt's one
   settlement, settles, and then confirms the transfer on chain.
4. `usdc.paymentResponse(transactionId, payer)` gives the `PAYMENT-RESPONSE`
   header. The fixtures in `contracts/x402-v2.json` round-trip byte for byte.

## Checks on a proof

`usdc.checkProof(quote, proof)` returns one of these fixed problem codes:

- **format:** shape, size (8 KB), addresses, numbers. The optional x402 v2 `resource` and `extensions` objects are allowed but not trusted; the signed binding names the attempt.
- **signature:** the signature's shape
- **binding:** signed by us, for this quote and attempt
- **requirements:** `accepted` equals what was offered, field for field, and
  the offer still names the same network and payee
- **recipient:** the authorization pays the pinned address
- **amount:** exact units
- **window:** valid now, and expiring no later than the payment window

A bad proof leaves the attempt open (`pending`), because a good payment may
still arrive.

## Settlement and finality

- **No receipt from verification:** verification alone never creates a
  receipt. Facilitator verify moves no money.
- **One settlement per attempt:** the settlement is claimed before `settle()`
  is called. The first caller to claim it submits. A replay, or a second
  signed payment for the same attempt, is never submitted. This closes the
  YAR-227 double-settle race.
- **Finality (D3, Gil Dec 21):** a payment counts as final once it is included
  on Base. The adapter records a receipt only when the chain shows a
  successful transfer that used this authorization, to the pinned recipient,
  for the exact amount. A facilitator's word alone is never enough. The
  transaction ID is the transaction hash, unique per quote and attempt (MG-41).
  Later reversals arrive as MG-47 events.
- **Bound to its attempt:** each settlement names the start key it was signed
  for (`Settlement.startKey`, MG-43), so the SDK never lets it settle another
  attempt on the same quote.

## Timeout after submission

The claim records the payer and the authorization nonce before submission.
Reconciliation by start key finds the transfer by authorization
(`chain.authorization(asset, from, nonce)`), which answers the recovery
question YAR-909 left open:

- **Found:** settled, with the original transaction.
- **Not found while the authorization can still run:** pending. The MG-41
  guard keeps every new attempt blocked.
- **Chain-read / RPC error:** unavailable, even after `validBefore`. A thrown
  read is not "not found"; declining would lift the open-attempt guard while
  the original transfer might still confirm. A read that returns something
  that is not a well-formed transfer (no boolean `success`, a transaction
  that is not a 32-byte hash, a recipient that is not an address, a value
  that is not a whole number of units, or no positive timestamp) is treated
  the same way: unavailable, never "not found".
- **A live chain reader must always set `timestampMs`**, for failed
  transfers too. A well-formed failed transfer (`success: false`) that has
  no `timestampMs` is treated as a read error: the attempt stays open and
  goes to review, never "none", so it is never declined.
- **Confirmed not found after `validBefore`:** declined. The authorization can
  no longer execute, so a new attempt is safe.
- **One authorization, one checkout:** `(network, asset, sender, nonce)` is
  claimed for a single attempt. Two equal-price checkouts whose `payeeRef`
  values alias the same wallet cannot both take a receipt from one transfer.
  Store uniqueness for a USDC settlement keys on that wallet, not the alias.
  A store that recorded the transfer under any pre-upgrade `payeeRef` still
  unique-checks a later write of the same `transactionId` on that rail,
  including a replay through another alias of the same wallet. Stripe and
  Lightning omit `account` and stay `payeeRef`-scoped.
- **In-flight claim first:** `verify()` reconciles an existing per-attempt
  settlement claim before claiming the incoming authorization. A nonce owned
  by another checkout is a bad proof (`pending`), not a terminal `rejected`,
  so a concurrent legitimate payment on this attempt can still submit.

When the payment window closes with no settlement claimed, reconciliation
closes the claim, so a late proof is refused.

## MG-8 gate 8 (from YAR-227 item 8, QA S3)

| Part | In the SDK | Test that fails without it |
| --- | --- | --- |
| 8a: no mainnet advertised | Only `eip155:84532` can be configured; an offer naming any other network makes no challenge | "gate 8a" |
| 8b: no forgeable test proof | A receipt needs facilitator settlement plus the on-chain transfer to the pinned recipient for the exact amount | "gate 8b" (two tests) |
| 8c: no leftover Lightning hash | A Lightning attempt must be withdrawn and reconciled before USDC is offered, and a withdrawn or paid invoice is never shown again (fix in the Lightning adapter) | "gate 8c" |
| 8d: no raw provider error text | Facilitator and chain errors become statuses and fixed problem codes, never their messages | "gate 8d" |

The production lock is unchanged: every adapter and simulator is refused when
`NODE_ENV` names production. Removing any one guard listed in the MG-46 Jira
note fails a test.

## Not in this change

Base mainnet, a real facilitator or RPC client, the Circle wallet (MG-3), and
any change to the parking applications. Live payment rails stay gated on Legal
review and Gil's go.
