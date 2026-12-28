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

1. removes `dist` and builds fresh, so no stale build output enters the
   archive
2. packs the private archive (`npm pack`, never `npm publish`)
3. installs it in a clean consumer with `better-sqlite3` and `pg`, and saves
   that consumer's `npm ls --json --all`
4. copies both examples with their imports rewritten to the package exports,
   and checks that they resolve (esbuild bundle) and type-check (tsc) against
   the installed archive
5. runs the acceptance suite and the restart recovery drill against the
   installed archive, on SQLite and, when `MG_TEST_POSTGRES` points at a
   disposable database, on PostgreSQL
6. writes the kit to `handoff/minutegate-<version>/` (ignored by git)

Without `MG_TEST_POSTGRES`, the PostgreSQL runs are recorded as not run. A
tree with uncommitted changes is flagged in `evidence/summary.json`.

`--out` must name a directory inside `handoff/`, checked after symlinks are
resolved, so a link inside `handoff/` that points elsewhere is refused. The
builder writes a `.minutegate-kit` marker into every kit it makes, and refuses
to replace an existing directory that has no marker. It runs npm through the
npm that launched it (`npm run handoff:kit`) or, when started directly with
`node scripts/handoff-kit.mjs`, the `npm` on `PATH`.

A failing run does not stop the builder. The run's output is redacted (IDs,
start keys, transaction IDs and the database URL removed) and kept in
`evidence/`, with a redacted tail of its error output (hosts and ports are
redacted too). A run fails when it
exits non-zero (the drill's summary has no fail count) or, for acceptance,
when its summary shows a failed scenario, an unexplained collection or
settlement, or a duplicate delivery. `summary.json` is still written, with
`outcome: "fail"`; `SHA256SUMS` is not written, and the builder exits 1. A
kit without `SHA256SUMS` is evidence of a failure, not a handoff.

| Kit path | Contents |
| --- | --- |
| `archive/` | The pinned `.tgz`. Its SHA-512 integrity is in `evidence/summary.json`. |
| `docs/CHANGELOG.md` | Version and changes |
| `contracts/` | JSON schemas (`terms`, `quote`), the x402 v2 contract and redacted fixtures |
| `docs/` | The SDK guide, this handoff note, the runbook and each method's notes |
| `examples/merchant.ts` | The 0.2 merchant example: a host-resolved session issues a quote through `merchantService`, with a placeholder method that only answers pending. Its imports point at `minutegate/adapters`, `/server`, `/stores` and `/core`. |
| `examples/client.ts` | The 0.1 PayPal sandbox payer (the two-terminal 0.1 flow, against the 0.1 example server, which is not in the kit). Its imports point at `minutegate`. It is not a 0.2 payer; the kit has no 0.2 payer example. |
| `evidence/` | Acceptance and drill output per store, `consumer-npm-ls.json`, and `summary.json` with commit, version, Node version, reviewer, the examples check (imports rewritten, any left unmapped, resolves, type-checks) and outcomes |
| `.minutegate-kit` | Marker that the builder made this directory |
| `SHA256SUMS` | A checksum of every file in the kit; written only when every run passed |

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
| T01 Fresh checkout | Pass: exactly one collection, one receipt and one delivered effect; another merchant sees nothing | Grant check, hold and pass count |
| T02 Duplicate POST and parallel retries | Pass: one quote, one attempt, exactly one collection and one delivered effect; the same receipt after restart | Hold and confirmation codes |
| T03 Wrong amount, method, destination or expiry | Pass: no receipt, no collection | Wrong customer, expired grant |
| T04 Crash around provider response and booking commit | Pass: lost response and restart recover the same receipt, with exactly one collection; the delivery is seen again after a crash before acknowledgement (two deliveries seen) and has one effect. The recovery drill adds crashes before and after the provider call. | The booking commit itself |
| T05 Two methods settle (methods `sim` and `alt`) | Pass, two parts. Same method: a second signed status event for the same attempt, with another transaction ID, goes through `ingest`: one receipt, two settlements, one `duplicate_settlement` case covering the extra one. Across methods: a `sim` attempt declined by reconciliation, then `alt` settles, then a signed `sim` event reports a payment for the declined attempt: the `alt` receipt stays the winner and the `sim` settlement is the case's extra one | Two methods paid while both attempts are open: `begin` refuses a second method while one attempt is open, by design, so that case cannot arise through the SDK |
| T06 Delayed and out-of-order events | Pass: reconciliation before the webhook adds nothing; a replay is a no-op; a stale event never regresses state; reconciliation after settlement does not re-settle (one settlement, no case) | |
| T07 Lost stall, late payment, hold boundary | Pass (1-second holds): paid in time but seen late keeps the receipt; paid late opens a case and no receipt; lost inventory opens a case | Stall release |
| T08 Method parity | Not run: card, Apple Pay, fallback, Lightning and Base USDC each need their own sandbox or test-network run | Everything |
| T09 Cancellation and partial return | Pass: exactly one collection; two partial returns within it; one over the cap refused; manual review closed by a named operator; a failed return frees its amount, which a new return uses, and the cap still refuses one more unit | Customer-facing status |
| T10 Rollback with active checkouts | Pass: while paused, new quotes and attempts are refused, and events, delivery (one effect) and refunds continue | Restoring the former checkout owner |

After the scenarios, the run checks the whole ledger and store. Every
simulated collection must have a receipt. Every settlement of every quote the
run created must be that quote's winning receipt or be listed in its
compensation case. Every quote must have at most one delivered receipt ID,
and only its own. The summary line reports `collections`, `unexplained`,
`settlementsChecked`, `unexplainedSettlements`, `duplicateDeliveries` and
`replayedDeliveries`, and the run exits 1 if any check fails.

Each row in `evidence/acceptance-<store>.jsonl` records the method,
environment, provider mode, observed counts and outcome. A failed row records
only the label of the step that failed and the error class, never the error
text, which can quote IDs. Every count in a row is read back from the store
or the ledger after the step, never written in as a constant.
`evidence/summary.json` records the commit, version, archive integrity, Node
version and reviewer. Without `--reviewer`, the reviewer is recorded as
`unreviewed`: a kit built that way is evidence of a run, not a reviewed
handoff.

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
