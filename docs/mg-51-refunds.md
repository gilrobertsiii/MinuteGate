# MG-51: refunds against verified receipts

The SDK executes and records refunds that the merchant approves. The
application keeps cancellation and tax policy. Under D3 (Gil, Dec 21),
FanParking approves every refund and owns disputes.

## API (on `merchantService`)

- **`settlements(quoteId)`:** every settlement of the quote: the winner
  (`won`), extra ones (`conflict`), `late` and `reversed`.
- **`refund({settlementId, amountMinor, reason, approvedBy}, requestKey)`:**
  starts a refund, or resumes the one this key already started. A changed
  payload under the same key is a conflict. `approvedBy` is required: it
  names who approved the refund.
- **`reconcileRefund(id)`:** asks the provider, by refund ID, about a
  submitted refund whose answer was lost.
- **`resolveManualRefund(id, "confirmed" | "failed", {operator, reference})`:**
  lets an operator close a manual review with evidence.
- **`refunds(quoteId)` and `getRefund(id)`.**

## Who approves (S1, S2)

`approvedBy` and the operator are labels the host passes in. The SDK cannot
authenticate them, so the host must: under D3, FanParking approves every
refund, and its application must check the signed-in user before calling.
Three optional service options let the host refuse inside the call as well.
Each must return `true` to allow; anything else refuses before any state
changes. By default all three are absent and behaviour is as before.

- **`authorizeRefund({requestKey, input})`:** called on every `refund` call,
  new or resumed. A refusal throws "Refund not authorized".
- **`authorizeOperator({refund, outcome, operator})`:** called before
  `resolveManualRefund`. A refusal throws "Operator not authorized".
- **`verifyManualReference({refund, reference, operator})`:** called before a
  manual review is confirmed, so the host can check the reference (the
  payment hash of returned sats, or the USDC transfer hash) against its node
  or the chain. A refusal throws "Manual reference not verified". Failing a
  review needs no check. Without this hook the reference is recorded as
  given: live Lightning and USDC refunds need one
  (docs/pre-live-checklist.md).

## Lightning refund rate (S3)

Under D3 a Lightning refund pays the USD value in sats at the refund day's
rate. Pass that rate as `rate: {source, centsPerBtc, atMs}` with the refund.
The SDK checks it (a source of 1 to 128 characters, a positive whole number of
cents per bitcoin, no more than 24 hours old and not from the future), refuses
it for any other method, and records it on the refund with the amount it
gives under the MG-43 rounding: `rate.amountMsat`, rounded up to the whole
satoshi (`rounding: "ceil-sat"`). It is stored in the refund's own record
(`mg_refunds.body`), so no migration is needed, and `trace` shows it. A resume
may leave the rate out; one that names a different rate is a conflict. The
rate stays optional, so existing calls keep working: the host must pass it
for Lightning refunds.

Reasons: `cancellation`, `partial_cancellation`, `duplicate_settlement`,
`late_payment`, `inventory_lost` and `goodwill`. Duplicate and late refunds
must target the extra or late settlement, never the winner. A refund is traced
to the quote's compensation case when it returns a settlement in the case, or
answers the case's own reason.

## States

`requested`, then `submitted`, then `confirmed` or `failed`. Any of these can
also go to `manual_review`, which leads to `confirmed` or `failed`.

- **One submission:** the SDK claims the submission (`submitted`) before any
  provider call, so only one caller ever submits. The provider is keyed by
  refund ID.
- **Confirmed needs evidence:** either the provider's reference, or an
  operator's reference in a manual review, which must also name the operator.
  There is no refund receipt without one.
- **Failed releases the amount:** a failed refund frees its amount for a
  later refund. Only the answer to the refund's own submission can fail it.
  A lookup may run while that submission is still in flight, so a lookup
  that says "failed" moves the refund to manual review instead, and the
  amount stays reserved.
- **No overdraw:** refunds on one settlement never add up past what it
  collected, even when they run at the same time. Each change runs in the
  tenant's store transaction.
- **No refund after reversal:** a `reversed` settlement cannot start a
  refund, resume one still in `requested`, be submitted, or be
  operator-confirmed from `manual_review`. An operator can still fail the
  review. Provider confirmation of an already-`submitted` refund still
  records: the provider may have executed it before the reversal arrived.
- **Redacted audit:** each refund keeps an audit of state, actor (merchant,
  provider or operator) and time, plus a short fingerprint of any reference,
  never the reference or provider text.

No new table: refunds use `mg_refunds` from migration step 2, so reserved
step 6 stays unused.

## Per method today

- **Methods with a refund capability (`Adapter.refunds`):** the refund is
  submitted and reconciled by refund ID.
- **Lightning (MG-43):** a payment cannot be reversed, so the refund goes to
  manual review. Under D3, the operator pays the USD value in sats at the
  refund day's rate, recorded on the refund as above (the MG-43 `amountMsat`
  helper rounds up to the whole satoshi). The operator then confirms with the
  payment's reference.
- **USDC on Base (MG-46):** final once included, so the refund goes to manual
  review. The operator returns the funds and confirms with the transfer hash.
- **Stripe card (MG-42):** read-only in this phase, so the refund goes to
  manual review until a Stripe refund writer exists. That writer needs the
  MG-52 test account, Legal review and Gil's go.

## Gates

Customer-facing refund handling stays gated on Legal review and Gil's go
(Legal CLEAR conditions, 18265). This change is the test-mode ledger only.
