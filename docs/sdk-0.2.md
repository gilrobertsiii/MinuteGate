# MinuteGate 0.2 · merchant SDK draft

Private test release for Node 20, 22 and 24. Run on Node 24 for review.
The root export retains the 0.1 PayPal wire client and server. Import mock helpers
only from `minutegate/testing`. The 0.2 prerelease removes the deprecated root
aliases and refuses mock startup and the test registry in production.

## Consumer paths

| Import under minutegate | Responsibility |
| --- | --- |
| /core | Browser-safe terms, quote parser and proposed PaymentService types |
| /client | Inspect, approve and retry a merchant-controlled offer |
| /server | Construct a request-scoped service with trusted merchant configuration |
| /adapters | Register server-side test providers and inspect capabilities |
| /adapters/lightning | L402 invoices and preimage proofs on test networks (MG-43) |
| /adapters/usdc | x402 v2 USDC on Base Sepolia through a facilitator (MG-46, MG-8) |
| /adapters/stripe | Read-only checks of merchant-created Stripe test sessions (MG-42) |
| /stores | Storage interface and additive SQL migrations |
| /stores/sqlite | Local development with optional better-sqlite3 |
| /stores/postgres | Host-supplied pg-compatible pool with transaction support |

The merchant must authenticate the session for each operation, check grants and
resource ownership, and supply final prices. Use a dedicated authorized HTTPS
retry base. Never derive merchant configuration from the payer's JSON.
The service is scoped to a merchant, not an individual customer. The host must
check customer access before returning any stored result. Do not expose the raw
database, store or provider registry through an HTTP handler.

See examples/merchant.ts and contracts/{terms.schema,quote.schema,fixtures}.json.
Each biller may have multiple server-configured destinations, one per method.
The transaction currency is USD in positive integer cents. A method's asset,
network, conversion policy and recipient are fixed for the lifetime of the offer.
A provider challenge must bind the final native amount and its rate expiry
before collecting funds. No payment adapter in this release authorizes live use.

## J1 mapping and lifecycle

| Merchant v1 | 0.2 rule |
| --- | --- |
| checkoutId | resourceId, opaque and distinct from the generated quoteId |
| quote.totalCents | amountMinor in USD, calculated by merchant |
| rails | offers for enabled registered methods with merchant-resolved payees |
| expiresAt | Parse an absolute UTC instant to expiresAtMs. Floor to provider seconds. Never extend the hold. |
| retryUrl | Merchant constructs it from its configured base and encoded resource ID. Client pins the trusted origin and rejects redirects. |
| X-Agent-Grant | Client sends only on approved retry. Merchant checks authorization every time. Exclude it from persistence and logging. |

The schema constrains shape. Runtime checks also require a canonical HTTPS URL
and distinct method IDs. A method must fit the remaining deadline before
initiation. The existing Stripe CLI needs 31 minutes for a new session. A 30-minute
hold must use the merchant's existing session, or fail before creating another.
No Stripe creation or hold policy changes ship here.

The proposed PaymentService interface separates these operations:

1. issue(terms, key) persists a quote. Repeating the same key and equivalent
   terms in the same merchant/environment returns the same record. Changed
   terms conflict. An expired replay never extends the deadline.
2. begin(quoteId, method, key) atomically claims one attempt and its provider
   start key before I/O, or returns the original receipt if the quote is paid.
   Persist the approved key on the merchant side. The browser retry closure
   reuses the same key and cannot approve changed terms.
3. verify(attemptId, proof) consults the server-side provider. A submitted
   authorization alone cannot establish settlement. Lookup failures and
   timeouts are unavailable, with the original attempt still unresolved.
4. reconcile(attemptId) retrieves the original provider outcome. An open
   attempt blocks any new collection on the quote. Late and conflicting
   evidence is retained, and a second settlement opens a compensation case.
5. receipt(quoteId) retrieves the winning receipt. Its delivery event moves
   from pending to delivered or lost through deliveries() and acknowledge(),
   and status() reports paid and delivered separately. The merchant confirms
   inventory. Signed provider events arrive through ingest(), and
   reconcileDue() checks open attempts with bounded backoff (MG-47/48, see
   docs/mg-47-48-events-outbox.md).
6. refund(input, key) executes a merchant-approved full or partial return
   against one settlement, with requested, submitted, confirmed, failed and
   manual review states (MG-51, see docs/mg-51-refunds.md).

Quote issuance, retrieval, retention and test adapter dispatch shipped in
Sprint 2. MG-41 adds durable attempt claims, scoped transaction uniqueness and
settlement evidence (see docs/mg-41-attempts.md). MG-47 and MG-48 add signed
provider events, the reconciliation worker and the receipt outbox. MG-43 adds
the Lightning L402 adapter for test networks (see docs/mg-43-lightning.md).
MG-46 adds x402 v2 USDC on Base Sepolia with MG-8 gate 8 (see
docs/mg-46-usdc.md). MG-42 adds read-only verification of merchant-created
Stripe Embedded Checkout test sessions (see docs/mg-42-stripe.md). PayPal and
the refund ledger is MG-51 (see docs/mg-51-refunds.md). MG-49 adds operator metrics, a
redacted checkout trace and the pause switch (see docs/mg-49-runbook.md). MG-50 adds the
joint acceptance suite and the handoff kit (see docs/mg-50-handoff.md). PayPal is MG-45. Dispatch is a low-level contract test facility,
not an exactly-once collection mechanism. Only use synthetic, side-effect-free
test actions until the durable orchestration exists.

A v1 POST receives 402 with the original checkout, quote, methods and retry URL.
The merchant may convey the 0.2 offer separately. An invalid proof for an unpaid
hold can receive another challenge. An expired, conclusively unpaid hold gets
410. A verified payment without a booking is never a pass. Return 200 with
the original confirmation only after the merchant commits delivery. For
negotiated pending support use 202 with status lookup and Retry-After.
For an uncertain legacy result stop payment prompts and reconcile before
retrying any collection. No new response format is imposed on v1 callers.

Proof envelopes in the synthetic tests measure 705 ASCII bytes (L402 token
and preimage) and 1200 (x402 test payload). The respective envelope budgets
are 2048 and 8192 bytes, excluding header names and scheme. These are transport
checks; the Lightning adapter verifies L402 proofs itself (MG-43). Confirm provider sizes and intermediary limits
before live use. Legacy parsing limits remain unchanged.

## Persistence and rollback

Use sqliteStore(path) for a local file. Close after pending work drains.
SQLite serializes writers in-process and uses BEGIN IMMEDIATE for file locking.
Use postgresStore(pool) with a dedicated merchant schema/search path. On Neon
use a pool supporting a pinned client per transaction. The caller owns pool
shutdown. Transactions use READ COMMITTED and a tenant-scoped transaction
advisory lock to serialize capacity and key checks. Migrations use a separate
lock. Provider calls occur outside transactions.

Run initialization on one migration-capable connection before rolling out
workers. Subsequent workers can use postgresStore(pool,{migrate:false}).
The two additive DDL steps install mg_quotes then its dependent records.
IDs on each child are scoped by tenant, with a per-quote receipt constraint.
The legacy tables are untouched. Keep evidence backups. For rollback, stop
new starts, drain workers, restore the previous application and retain all mg_
tables for replay. Restore a database snapshot only in an isolated environment.
Choose a cutoff after the merchant replay window. Prune removes only expired
quotes without any child records. At capacity, refuse new quotes and review
retention. Never evict a pending attempt.

## Verification and provenance

Run npm ci, npm test, npm run quickstart:mock and npm run verify:0.1 with a
fresh evidence filename. The local two-biller gate returns the original receipt
on replay. The single-use PayPal resource rejects a replay. The latter now
reuses usable references after eligible failures and normalizes mismatched and
used orders to order_not_found (MG-27/29). See SPEC.md for exceptions.

Set MG_TEST_POSTGRES to a disposable database URL with CREATE SCHEMA rights
for PostgreSQL conformance. Each test creates and removes only a randomly
named test schema. The PostgreSQL case reports a skip when unconfigured. CI
runs it against a disposable PostgreSQL 17 service container.
npm run test:pack installs the private archive twice, checks browser imports
and reports its SHA-512 integrity. No package is published.

New SDK code and fixtures were written directly for MinuteGate under Apache-2.0
from the interoperability plan. No parking application source or assets were
copied. Fixtures are synthetic. Check redistribution rights before importing
any merchant implementation. Review the J1 mapping with the merchant before
treating it as an agreed production contract.
