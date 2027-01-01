# MinuteGate HTTP 402 payment flow (spec 0.1, draft)

This document covers the legacy PayPal sandbox resource only. See the [SDK 0.2 draft](docs/sdk-0.2.md) for merchant quotes and the [two-biller lab](docs/release-0.1.md) for local SQLite receipts. No real money moves.

## Roles

- **Server**: hosts a resource and charges for access to it.
- **Client**: requests the resource and pays through PayPal (sandbox).
- **PayPal**: the PayPal Orders v2 API at the sandbox endpoint.

## 1. Payment required

A client requests a resource with no proof. The server answers `402 Payment Required`
with a JSON body:

```json
{
  "minutegate": "0.1",
  "amount": "1.00",
  "currency": "USD",
  "rate": { "unit": "session", "price": "1.00", "quantity": 1 },
  "reference": "mg_EXAMPLE123456789",
  "expiresAt": "2026-11-02T12:30:00.000Z",
  "methods": ["paypal-sandbox"],
  "proofHeader": "minutegate-payment",
  "description": "MinuteGate example resource (PayPal sandbox only)"
}
```

| Field | Meaning |
| --- | --- |
| `minutegate` | Protocol version, currently `0.1`. |
| `description` | Optional text; the example server always includes the sandbox resource description. |
| `amount` | Total to pay, decimal string with two places. |
| `currency` | ISO 4217 code. |
| `rate` | How the amount was priced: `unit` is `session` or `minute`, `price` is per unit, `quantity` is the number of units covered. `amount` = `price` x `quantity`. Per-minute figures in examples are illustrative. |
| `reference` | Single-use payment reference issued and stored by the server. After a rejected retry it may be the reference the client already holds (see section 4). |
| `expiresAt` | After this time the server no longer accepts the reference. |
| `methods` | Accepted payment methods. Spec 0.1 defines only `paypal-sandbox`. |
| `proofHeader` | Header name the client retries with. |
| `error` | Present only on a rejected retry (see section 4). |

The server keeps a record of each reference it issues: amount, currency, rate, expiry and
whether it has been used.

A request without a proof always gets a newly issued reference. A rejected retry gets the
reference it named, with its original terms, when the rejection was about the order and that
reference is still usable; otherwise it gets a newly issued one. Section 4 gives the rule.

## 2. Client pays through PayPal (sandbox)

1. **Create order**: `POST /v2/checkout/orders` with `intent: "CAPTURE"` and one purchase
   unit whose `amount` is the `amount` and `currency` from the 402 body and whose
   `custom_id` (and `reference_id`) is the MinuteGate `reference`.
2. **Approve**: the buyer opens the order's `approve` link and approves the payment as a
   PayPal sandbox buyer.
3. **Capture**: `POST /v2/checkout/orders/{id}/capture`.

In this sandbox demo the client and the example server use the same PayPal sandbox app
credentials, so the order is created on the server's own merchant account. Separating the
payer side from the merchant side is planned for a later version.

## 3. Retry with proof

The client repeats the original request with the proof header:

```
minutegate-payment: reference=mg_EXAMPLE123456789; order=EXAMPLE-ORDER-001
```

## 4. Server-side check

The order id in the header is a lookup key only. The server never grants access because a
client says an order exists or was captured. For each retry the server:

1. Parses the header; rejects malformed values (`malformed_proof`).
2. Looks up the reference in its own records; rejects unknown (`unknown_reference`), already
   used (`reference_used`) or expired (`reference_expired`) references, a reference with
   another check in flight (`reference_used`), and a reference that has spent its order
   checks (`reference_used`, see `maxLookupsPerReference` in section 5).
3. Rejects an order id that already unlocked a resource (`order_not_found`).
4. Fetches the order from PayPal with its own credentials:
   `GET /v2/checkout/orders/{id}`. An order PayPal does not return is rejected
   (`order_not_found`); a PayPal outage gives `paypal_unavailable`.
5. Requires exactly one purchase unit whose `custom_id` equals the reference in the header
   (`order_not_found`).
6. Requires order status `COMPLETED` with a capture in status `COMPLETED` (`not_captured`).
7. Requires the purchase unit amount and the capture amount to equal the issued currency
   (`currency_mismatch`) and amount (`amount_mismatch`).
8. On success, marks the reference and the order id as used and answers `200` with the
   resource. The PayPal capture id is returned in the `minutegate-receipt` header.

Steps 3, 4 and 5 share one code on purpose. An order id that PayPal does not have, one that is
tagged with another reference, and one that already unlocked another reference are all
answered `order_not_found`, so a client cannot use the codes to learn whether someone else's
order id exists. Steps 6 and 7 are reached only for an order tagged with the reference the
client presented, so they describe the client's own order. Servers before this rule sent
`order_reused` (step 3) and `reference_mismatch` (step 5); clients should treat any code they
do not recognize as a rejection.

Rejection codes:

| Code | Kind | Meaning |
| --- | --- | --- |
| `malformed_proof` | reference | The proof header did not parse. |
| `unknown_reference` | reference | The server has no record of the reference. |
| `reference_expired` | reference | The reference is past `expiresAt`. |
| `reference_used` | reference | The reference already unlocked a resource, has another check in flight, or has spent its order checks. |
| `order_not_found` | order | The order cannot unlock this reference: PayPal does not have it, it is tagged with another reference, or it already unlocked another reference. |
| `not_captured` | order | The order is not `COMPLETED` with a `COMPLETED` capture. |
| `currency_mismatch` | order | The order or capture currency differs from the issued currency. |
| `amount_mismatch` | order | The order or capture amount differs from the issued amount. |
| `paypal_unavailable` | order | PayPal could not be reached, timed out, or answered with an error other than 404 or 400; the check does not count against the reference. |

A rejected retry gets a `402` body with an `error` code from the table. Which reference it
carries:

- After `order_not_found`, `not_captured` or `paypal_unavailable`, the body repeats the
  reference the proof named, with its
  original `amount`, `currency`, `rate`, `expiresAt`, `methods` and `proofHeader`, when that
  reference is still usable: issued by this server, not used, strictly before its
  `expiresAt`, with order checks left under `maxLookupsPerReference`, and with no other check
  in flight. The client can pay, capture or retry against it. `paypal_unavailable` does not
  use up a check, so the reference stays usable across a PayPal outage.
- Otherwise the body carries a newly issued reference. That covers any reference-level code,
  `amount_mismatch` and `currency_mismatch` (the client's create-order request id is keyed on
  the reference, so a corrected order needs a new one), and a reference that is no longer
  usable, including one whose last order check was just spent.

## 5. Scope of 0.1

In this repository: the flow above, a TypeScript PayPal sandbox client, an example server, an
in-process PayPal mock for running without credentials, and tests.

Not in 0.1: non-sandbox PayPal endpoints, webhooks, refunds, persistent storage of
references, and any other payment method. In 0.1 the client pays before access, for the
amount in the 402 body. Charging once when the session ends is planned for a later version.
The example server keeps references in memory, so they reset when it restarts.
Memory is bounded: an expired or used reference (and the order id that used it) is
remembered for `retainSeconds` after it expires (default: the reference lifetime) so late
retries still get `reference_expired` or `reference_used`, then it is dropped and reads as
`unknown_reference`. At most `maxReferences` (default 10000) references are held.
At capacity a request requiring a new reference first sweeps immediately (it does not wait
for the sweep interval), then reclaims already-expired retained entries that have no check
in flight, oldest first. Only if the store is still full of unexpired or in-flight
references does it return 503 `reference_capacity` with Retry-After: 30. The in-process
API throws ReferenceCapacityError. Existing proofs still work, including a buyer's first
attempt. The per-client `clientIssueLimit` below keeps one client from filling the store
with unexpired references. Sweeps run at most every 30 seconds by default during traffic,
except that a full store always sweeps before refusing. Outbound PayPal calls time out after
`timeoutMs` (default 10000 ms) and surface as `paypal_unavailable`.

The example server also limits PayPal lookups:

- `maxLookupsPerReference` (default 3): order checks allowed for one reference. A check counts
  whether PayPal answers it or the server answers `order_not_found` from its own records (an
  order id it remembers as not found, or one that already unlocked a reference), so the
  remaining budget does not depend on whether an order exists. Past that, proofs for the
  reference get `reference_used` without a lookup. Lookups that end in `paypal_unavailable`
  are not counted.
- `notFoundTtlSeconds` (default 30, `0` disables) and `maxNotFoundEntries` (default 10000): an
  order id that PayPal reported as not found (HTTP 404 or 400), or that PayPal returned tagged
  with a reference other than the one presented, is refused with `order_not_found` without a
  new lookup for this long. A proof naming the reference the order is tagged with is always
  looked up, so a third party presenting someone else's order id cannot block its owner.
  Orders that fail steps 6 or 7 are not remembered, so a payer can capture or fix the order
  and retry.
- `clientFailureLimit` (default `{ maxFailures: 60, windowSeconds: 60, maxClients: 10000 }`,
  `false` disables): failed checks allowed per client per fixed window, keyed by the socket's
  remote address. Failures that end in `paypal_unavailable` are not counted. A client at the
  limit that sends a proof gets `429 Too Many Requests` with `Retry-After` and
  `{"error":"too_many_requests"}`.
- `clientIssueLimit` (default `{ maxReferences: 20, windowSeconds: 60, maxClients: 10000 }`,
  `false` disables): new references issued per client per fixed window. Only a newly issued
  reference counts; a `402` that repeats the proof's reference (section 4) does not. A client
  at the limit whose request needs a new reference gets the same `429` with `Retry-After`.
  With the defaults and a 15-minute reference lifetime, one client can hold at most 300
  unexpired references of the 10000 (~34 distinct addresses). Expired-but-retained
  entries are reclaimed at capacity before a 503, so retention does not double that bound.
- Both limits key on the socket's remote address. The `X-Forwarded-For` header is used only
  when the server is created with `trustForwardedFor: true`, and then only its last entry (the
  one the trusted proxy added).

The PayPal client refuses a plain-http base URL (such as the in-process mock) when
`NODE_ENV` names production (trimmed, case-insensitive). The mock is exported from `minutegate/testing`; the 0.2 prerelease removes the deprecated main-entry aliases.

## Wire examples and parser behavior

All identifiers below are placeholders. Requests to the resource are GET requests;
other methods or paths receive JSON `404` with `{"error":"not_found"}`.
Every response from the example server has `content-type: application/json`.
Unexpected server exceptions receive `500` with `{"error":"internal_error"}`.
A client over the per-client failure limit (section 5) that sends a proof receives `429`
with a `Retry-After` header and `{"error":"too_many_requests"}`.

### Request the resource

```http
GET /resource HTTP/1.1
Host: localhost:3000
```

The response is `HTTP/1.1 402 Payment Required`, with the JSON body in section 1.
The reference lifetime defaults to 900 seconds. Each request without a proof issues a new
reference.
`requestResource` casts the JSON to `PaymentRequired`; it does not validate the shape
at runtime. A non-402 response returns `required: null`.

### Create the sandbox order

Against the sandbox provider, the request body is:

```http
POST /v2/checkout/orders HTTP/1.1
Content-Type: application/json
PayPal-Request-Id: create-mg_EXAMPLE123456789

{"intent":"CAPTURE","purchase_units":[{"reference_id":"mg_EXAMPLE123456789","custom_id":"mg_EXAMPLE123456789","description":"MinuteGate sandbox payment","amount":{"currency_code":"USD","value":"1.00"}}]}
```

An illustrative provider response (unrelated fields omitted) is:

```http
HTTP/1.1 201 Created
Content-Type: application/json

{"id":"EXAMPLE-ORDER-001","status":"CREATED","links":[{"rel":"approve","href":"https://example.com/sandbox-checkout","method":"GET"}]}
```

The example.com address illustrates the returned link only. It is not a sandbox
endpoint. Provider authentication headers are omitted. `startPayment` checks that
`methods` includes `paypal-sandbox`, rejects expiry at or before the client clock,
creates the order, and returns its first `approve` or `payer-action` link.
The buyer opens that link and confirms in the provider's sandbox UI. This interactive
step has no MinuteGate HTTP response contract.

### Capture, then retry

After buyer confirmation, `finishPayment` makes this provider request before retrying:

```http
POST /v2/checkout/orders/EXAMPLE-ORDER-001/capture HTTP/1.1
Content-Type: application/json
PayPal-Request-Id: capture-EXAMPLE-ORDER-001

{}
```

Illustrative provider response, with unrelated fields omitted:

```http
HTTP/1.1 201 Created
Content-Type: application/json

{"id":"EXAMPLE-ORDER-001","status":"COMPLETED","purchase_units":[{"custom_id":"mg_EXAMPLE123456789","amount":{"currency_code":"USD","value":"1.00"},"payments":{"captures":[{"id":"EXAMPLE-CAPTURE-001","status":"COMPLETED","amount":{"currency_code":"USD","value":"1.00"}}]}}]}
```

```http
GET /resource HTTP/1.1
Host: localhost:3000
minutegate-payment: reference=mg_EXAMPLE123456789; order=EXAMPLE-ORDER-001
```

After an independent provider lookup and successful checks:

```http
HTTP/1.1 200 OK
Content-Type: application/json
minutegate-receipt: EXAMPLE-CAPTURE-001

{"message":"Access granted to the MinuteGate example resource.","reference":"mg_EXAMPLE123456789"}
```

`retryWithProof` returns the status, decoded body (null on JSON parse failure), and
receipt header (null when absent). It does not automatically pay for the reference in the
body. A rejected retry gets the full section 1 body with the applicable `error`, without a
receipt header; the body carries the same reference or a new one under the rule in
section 4, so a client should compare `reference` with the one it holds before creating
another order. The server rejects expiry strictly after the stored timestamp; the client
rejects at the timestamp too, and the server offers a reference again only before it.

### Proof grammar as implemented

`formatProof` emits `reference=<reference>; order=<orderId>` without validation.
`parseProof` rejects absent/empty values, values longer than 256 characters, any
semicolon-separated piece without `=`, missing required fields, and invalid identifiers.
Reference syntax is `mg_` plus 8–64 ASCII letters, digits, underscores or hyphens.
Order syntax is 1–64 uppercase ASCII letters, digits or hyphens. Values are unquoted.
Keys are case-sensitive; keys and values are trimmed. Field order is flexible.
Extra fields containing `=` are ignored, and the last duplicate key wins. A trailing
semicolon is rejected. These are current parser behaviors, not stronger validation
promises. Strict duplicate/unknown-field rejection is not implemented.

An in-flight check also reserves its reference: a concurrent retry receives
`reference_used`. The reservation is cleared after the check, including a failed lookup.
Reference/order tracking is process-local, not shared across replicas. The server
compares decimal amount strings exactly, so `1.0` does not match `1.00`.
