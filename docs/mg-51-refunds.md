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
  refund day's rate (the MG-43 `amountMsat` helper rounds up to the whole
  satoshi). The operator then confirms with the payment's reference.
- **USDC on Base (MG-46):** final once included, so the refund goes to manual
  review. The operator returns the funds and confirms with the transfer hash.
- **Stripe card (MG-42):** read-only in this phase, so the refund goes to
  manual review until a Stripe refund writer exists. That writer needs the
  MG-52 test account, Legal review and Gil's go.

## Gates

Customer-facing refund handling stays gated on Legal review and Gil's go
(Legal CLEAR conditions, 18265). This change is the test-mode ledger only.
