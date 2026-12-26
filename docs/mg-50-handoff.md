# MG-50: SDK prerelease and FanParking handoff kit

This is the MinuteGate side of the joint handoff. It covers the reference
methods built in the SDK sprint. Nothing in it is published, and it activates
no live payment. Every result in the kit comes from simulated providers.
Provider sandbox results, when they exist, are recorded separately. Live use
needs its own production authorization.

## Build the kit

From a clean checkout of `main`, on Node 24:

```sh
npm ci
MG_TEST_POSTGRES=postgres://… npm run handoff:kit -- --reviewer "<name>"
```

The builder:

1. packs the private archive (`npm pack`, never `npm publish`)
2. installs it in a clean consumer with `better-sqlite3` and `pg`
3. runs the acceptance suite and the restart recovery drill against the
   installed archive, on SQLite and, when `MG_TEST_POSTGRES` points at a
   disposable database, on PostgreSQL
4. writes the kit to `handoff/minutegate-<version>/` (ignored by git)

Without `MG_TEST_POSTGRES`, the PostgreSQL runs are recorded as not run. A
tree with uncommitted changes is flagged in `evidence/summary.json`.

| Kit path | Contents |
| --- | --- |
| `archive/` | The pinned `.tgz`. Its SHA-512 integrity is in `evidence/summary.json`. |
| `docs/CHANGELOG.md` | Version and changes |
| `contracts/` | JSON schemas (`terms`, `quote`), the x402 v2 contract and redacted fixtures |
| `docs/` | The SDK guide, this handoff note, the runbook and each method's notes |
| `examples/` | Both example consumers: `merchant.ts` (server) and `client.ts` (payer) |
| `evidence/` | Acceptance and drill output per store, and `summary.json` with commit, version, Node version, reviewer and outcomes |
| `SHA256SUMS` | A checksum of every file in the kit |

`npm run test:pack` also installs the archive twice, once as a pure JS
consumer and once with SQLite, and checks the browser bundle.

## Migration

The SDK uses its own `mg_` tables, created by five additive migration steps.
No step alters or drops a table, and the 0.1 tables are untouched.

1. Back up the merchant database.
2. Run `postgresStore(pool)` once on a migration-capable connection, with a
   dedicated schema or search path. It takes a migration lock.
3. Start workers with `postgresStore(pool, { migrate: false })`, so DDL never
   runs alongside live transactions.

## Rollback

1. Turn on the `paused` service option. New quotes, attempts and provider
   starts stop. Verification, reconciliation, provider events, deliveries
   and refunds go on (see docs/mg-49-runbook.md).
2. Keep `reconcileDue` and the delivery consumer running until
   `metrics().methods[*].openAttempts` and `paidUndelivered` are 0.
3. Restore the previous application version for new checkouts.
4. Keep every `mg_` table. Migrations are additive, so the tables stay
   readable, and they hold the evidence for replay and refunds. Restore a
   database snapshot only in an isolated environment.

The `paused` flag is read from the host on every call and is not stored. A
host that restarts, or runs several instances, must supply the same value to
each one.

## Acceptance results (MinuteGate side)

`npm run acceptance` runs T01 to T10 from the shared integration plan
through the package exports, with simulated providers. FanParking's side of
each scenario (grants, holds, Spot Passes, the customer's view) needs the
reference merchant and its fixtures (YAR-913), so it is listed as not run in
each row's notes.

| Test | MinuteGate result | Not covered here |
| --- | --- | --- |
| T01 Fresh checkout | Pass: one collection, one receipt, one delivery; another merchant sees nothing | Grant check, hold and pass count |
| T02 Duplicate POST and parallel retries | Pass: one quote, one attempt, one collection; the same receipt after restart | Hold and confirmation codes |
| T03 Wrong amount, method, destination or expiry | Pass: no receipt, no collection | Wrong customer, expired grant |
| T04 Crash around provider response and booking commit | Pass: lost response and restart recover the same receipt; a delivery replayed after a crash has one effect. The recovery drill adds crashes before and after the provider call. | The booking commit itself |
| T05 Two methods settle | Pass: one receipt, two settlements, one compensation case | The second settlement is recorded through the store, as the simulated ledger cannot charge a second method while the first is open |
| T06 Delayed and out-of-order events | Pass: a replay is a no-op and state never regresses | |
| T07 Lost stall, late payment, hold boundary | Pass: paid in time but seen late keeps the receipt; paid late opens a case; lost inventory opens a case | Stall release |
| T08 Method parity | Not run: card, Apple Pay, fallback, Lightning and Base USDC each need their own sandbox or test-network run | Everything |
| T09 Cancellation and partial return | Pass: two partial returns within the collection; one over the cap refused; manual review closed by a named operator | Customer-facing status |
| T10 Rollback with active checkouts | Pass: while paused, new quotes and attempts are refused, and events, delivery and refunds continue | Restoring the former checkout owner |

Each row in `evidence/acceptance-<store>.jsonl` records the method,
environment, provider mode, counts and outcome. `evidence/summary.json`
records the commit, version, archive integrity, Node version and reviewer.

## Readiness: every method is blocked

| Method | Evidence today | What blocks readiness |
| --- | --- | --- |
| Stripe card and Apple Pay | Read-only session checks against fixtures (MG-42) | A dedicated Stripe sandbox run (MG-52 test keys), D1 timing, device eligibility |
| Lightning (L402) | Simulated node in the repository tests (MG-43) | A test-network run, a tested settlement source when the preimage never returns (D3), rate expiry |
| USDC on Base Sepolia (x402 v2) | Simulated chain and facilitator in the repository tests (MG-46) | A facilitator run on Base Sepolia, a trusted lookup after a timeout |
| Refunds | Test-mode ledger (MG-51) | Legal review and Gil's go before customer-facing refund handling (Legal 18265), an authenticated approver |

## Merchant decisions still open

- **D1 timing:** Gil chose a 35-minute card hold with 31 minutes to pay, and
  agent holds stay at 30. The real sandbox clock still has to be tested
  (initial, delayed and resumed creation), and FanParking has to agree.
- **D2 allocations:** collection and remittance of the difference between the
  total and host proceeds, tax responsibility and refunds per jurisdiction and
  method. Finance and Legal approve. Until then, every method stays in test
  mode.
- **D3 recovery:** Gil's answers are recorded. FanParking approves all Stripe
  refunds and owns disputes. USDC is final once included on Base. A
  Lightning payment with no preimage is treated as unpaid and the payer
  contacts support. FanParking still has to confirm these, and the Lightning
  settlement source is untested.
- **Provider approvals:** the Stripe sandbox account and keys (MG-52), the
  Base Sepolia facilitator and the Lightning test node.
- **Operations:** the runbook's alert owners and thresholds are proposals for
  Gil and FanParking operations.
- **Pilot scope:** one provider, one merchant cohort, transaction and daily
  limits, exception deadlines and a support window (plan section 5).

## Evidence boundary

The kit proves the SDK's own behaviour with simulated providers on the stated
commit. It says nothing about deployed settings, provider approvals or live
transactions. A passing row is never a provider result.
