# MG-43: Lightning L402 adapter (test networks only)

`minutegate/adapters/lightning` gives the SDK side of L402: an invoice bound to
the checkout, a signed checkout token, and preimage proof checks. Live Lightning
stays disabled. The adapter refuses mainnet, and every Lightning helper is
refused when `NODE_ENV` names production. The simulated node and invoice encoder
are in `minutegate/testing`.

## Flow

1. `svc.begin(quoteId, "lightning", key)`, then `svc.initiate(attemptId)`. The
   adapter reads a fresh rate, makes one invoice for the attempt's start key and
   returns `pending`. A retried start returns the same invoice.
2. `ln.challenge(attempt.startKey)` returns the 402 header,
   `L402 macaroon="<token>", invoice="<bolt11>"`, with the amount, expiry, rate
   and rounding. The token goes in the `macaroon` slot for wire compatibility
   with L402 clients. It is an HMAC-SHA256 token, not a macaroon.
3. The payer pays and retries with `Authorization: L402 <token>:<preimage>`.
   The proof size limit, 2048 bytes, is unchanged.
4. `svc.verify(attemptId, proof)` settles once. The transaction ID is the
   payment hash, so one payment can never satisfy two quotes or attempts (MG-41).

## What is checked

When the invoice is made, it must match the frozen offer before anyone sees it:

- **Network:** `regtest`, `signet` or `testnet`, and the same as the offer's.
- **Amount:** exact in millisatoshis.
- **Expiry:** no later than the hold.
- **Payment hash:** for the merchant's own node, it must match the hash of the derived preimage.
- **Description hash:** the checkout binding, or a Lightning Address's metadata.
- **Signature:** made by the expected node key.

The reader never recovers a key from the signature: it checks against the key
that must have signed. It passes the BOLT 11 specification's test vector.

A proof is checked for:

- **format:** shape and size
- **token:** signature and fields
- **checkout:** quote and start key
- **network**
- **payee**
- **hash:** the record and the preimage
- **amount:** recomputed from the recorded rate and the frozen price
- **invoice:** the stored invoice is decoded and checked again

`ln.checkProof(quote, proof)` returns the first problem it finds, so the
merchant can answer with another 402 challenge.

An invalid proof never resolves the attempt. `verify` answers `pending`,
because the invoice may still be paid. Only reconciliation by start key
declines an attempt, after the invoice expires.

A settlement from this adapter names the start key it was paid for. A valid
proof from an earlier attempt on the same quote never settles the current
attempt, whose own invoice may still be payable: the SDK leaves the current
attempt as it is (`Settlement.startKey`, checked in `advance`).

Two starts for the same key can race and read different rates. If a start
fails after another one stored the key's invoice, the attempt stays
`pending` on that invoice. If no invoice was stored, the start cancels
anything it left open at the node before it answers.

## Conversion

- **Rate:** `rate()` returns `{source, centsPerBtc, atMs}`. A rate older than
  `maxRateAgeMs` (60 s by default) is refused, and no invoice is made.
- **Rounding:** up to the whole satoshi (`ceil-sat`), so the payee never gets
  less than the price. For example, $55.00 at $6,543,210.00 per bitcoin is
  840.56 sats, charged as 841.
- **Record:** the rate source, the rate, the time and the rounding are stored
  with the invoice and returned by `challenge`.

## Payees

- **`{kind: "node"}`:** an invoice from the merchant's own node. The preimage
  is derived from the secret and the start key, so a retry finds the same
  invoice. A lookup asks the node, which also recovers a payment whose payer
  never sent the proof.
- **`{kind: "address", address, pubkey}`:** a host's Lightning Address
  (LUD-16), pinned to the node key that must sign its invoices. The callback
  must stay on the address's own host. Requests use `redirect: "error"`, no
  credentials and a timeout. Before each request the host name is resolved
  and every address must be public (an SSRF egress check, on by default):
  loopback, private, link-local and cloud metadata, CGNAT, multicast,
  reserved and documentation ranges are refused, including IPv4-mapped and
  NAT64 forms and IP-literal hosts. `resolveHost` replaces the resolver (tests
  use it); `allowPrivateHosts: true` turns the check off for a local LNURL
  server in a test network only. The answer's `minSendable` must be a safe
  integer of at least 1 and `maxSendable` an integer no lower than it.
  Concurrent starts for one start key in one process share one host request,
  so the host is asked for one invoice. Once `verify` has seen a valid
  preimage, `challenge` never shows that invoice again. The host's invoice cannot be looked up, so a
  valid preimage that `verify` saw is recorded in the invoice book, and a
  reconciliation after a lost `verify` answer still settles it. Under D3
  (Gil, Dec 21), a payment with no preimage by the invoice's expiry counts as
  unpaid, and the attempt is declined. A payer who did pay goes to support,
  which can confirm their preimage with `checkProof` even after expiry. There
  is no automatic credit. The refund rule is in MG-51.

## Fallback

The MG-41 guard keeps an open Lightning attempt blocking every other method.
`ln.withdraw(startKey)` reports whether a fallback is safe yet:

- **`withdrawn`:** nothing can be paid any more. Either no invoice was ever
  made (the key is voided), the node cancelled it, or it has expired.
  Reconcile the attempt, then offer another method.
- **`paid`:** the node shows the invoice settled. Reconcile it. Never fall back.
- **`wait`:** a host invoice may still be paid until `expiresAtMs`.

A lookup that finds no invoice voids the start key. If a slow start finishes
after that, its invoice is cancelled and the attempt is declined, so nothing
payable is left behind.

## Reconciliation window

A Lightning attempt is `pending` until its invoice settles or expires. Set the
reconcile schedule so that it outlasts the invoice. The window is
`reconcileBaseMs × (2^maxReconcileRetries − 1)`. Otherwise the attempt reaches
operator review while the invoice is still legitimately open. For example, a
600 s invoice with the 5 s default base needs 7 retries (635 s). You can also
call `svc.reconcile(attemptId)` when the payer comes back.

## Invoice book

The adapter keeps its own record of invoices by start key. `memoryInvoiceBook()`
serves one process. `fileInvoiceBook(dir)` lets separate processes, such as a
restarted worker, share records, for tests and drills. In both, writing an
invoice and voiding a key are exclusive: whichever comes first wins.

## Not in this change

- Live Lightning, any real node client (LND or CLN), or any change to the
  parking applications.
- A durable shared book for production. This adapter is a test provider until
  live payment rails clear Legal review and Gil gives the go.
