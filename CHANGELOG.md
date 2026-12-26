# Changelog

All MinuteGate releases are private test packages. None is published to a
registry, and none authorizes live payments.

## 0.2.0-alpha.1 (prerelease, unpublished)

The merchant payment SDK for the FanParking integration (Sprint 2 and the SDK
sprint, MG-41 to MG-51). Built and verified against simulated providers only.

### Added

- **Merchant service and stores** (Sprint 2, PR #18): `merchantService` with
  `issue`, `begin`, `initiate`, `verify`, `reconcile` and `receipt`; SQLite
  and PostgreSQL stores with additive migrations; browser-safe `core` and
  `client` exports.
- **Durable attempts** (MG-41, PR #19): one attempt and its provider start key
  are claimed before any provider call; scoped transaction uniqueness;
  conflicting settlements are kept and open a compensation case.
- **Restart recovery** (MG-44, PR #20): a recovery drill with real worker
  crashes on both stores (`npm run drill:recovery`).
- **Provider events, reconciliation and the receipt outbox** (MG-47 and MG-48,
  PR #21): signed provider events through `ingest`, `reconcileDue` with
  bounded backoff and operator review, replayable deliveries with
  `deliveries` and `acknowledge`, and `status`.
- **Lightning** (MG-43, PR #22; fix in PR #24): an L402 adapter for test
  networks.
- **USDC on Base Sepolia** (MG-46 with MG-8 gate 8, PR #23): an x402 v2
  adapter through a merchant-configured facilitator.
- **Stripe** (MG-42, PR #25): read-only verification of merchant-created
  Stripe Embedded Checkout test sessions. A captured manual-capture payment
  stays pending for operator review.
- **Refund ledger** (MG-51, PR #26): full, partial and manual refunds against
  one verified settlement, capped at what was collected.
- **Operations** (MG-49, PR #27): `metrics`, a redacted `trace`, the `paused`
  rollback switch and an incident runbook.
- **Handoff kit** (MG-50): the joint acceptance suite (`npm run acceptance`)
  and the kit builder (`npm run handoff:kit`). Acceptance asserts one
  collection per paid quote, a replayed delivery with one effect, and that
  every settlement is a receipt or sits in a compensation case; failed rows
  carry step labels only. The builder builds from a clean `dist`, writes only
  under `handoff/` to directories it marked, keeps redacted evidence of a
  failing run without checksums, and ships the examples with package-export
  imports checked against the installed archive.

### Database migrations

Five additive steps, run once by `postgresStore(pool)` (or `sqliteStore`) on
a migration-capable connection. Workers then open PostgreSQL with
`{ migrate: false }`. No step alters or drops a table, and the 0.1 tables are
untouched.

### Not included

- No adapter authorizes live use, and the test registry refuses to start with
  `NODE_ENV=production`.
- No Stripe session creation or hold policy change (decision D1 is pending).
- PayPal 0.2 support (MG-45) is optional and not built.

## 0.1.0

The two-biller sandbox, durable receipts and the Stripe test lane (PR #15).
See docs/release-0.1.md.
