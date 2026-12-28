# Changelog

All MinuteGate releases are private test packages. None is published to a
registry, and none authorizes live payments.

## 0.2.0-alpha.2 (unreleased)

Follow-ups to the non-blocking review notes on the SDK sprint PRs #21 to #28.
Additive and backward compatible: new options are optional, and no migration
step is added. Still simulated providers and test networks only.

### Added

- **Refund hooks** (PR #26 S1, S2): optional `authorizeRefund`,
  `authorizeOperator` and `verifyManualReference` service options. Each must
  return `true` to allow; anything else refuses before any state change.
  Default: allow, as before.
- **Lightning refund rate** (PR #26 S3): an optional, validated `rate` on the
  refund input, recorded on the refund (in its existing record) with the
  ceil-sat amount it gives, and shown by `trace`.
- **Lightning Address egress check** (PR #22): on by default. Hosts that
  resolve to loopback, private, link-local or metadata, CGNAT, multicast,
  reserved or documentation addresses are refused before any request, on the
  callback too. New `resolveHost` and `allowPrivateHosts` options.
- **`docs/pre-live-checklist.md`:** the duties the host application or a
  future live adapter must close before live use, with proposed owners. The
  handoff kit ships it.

### Changed

- Lightning: `challenge()` returns null once a valid preimage was seen;
  concurrent starts for one start key in one process share one call;
  `minSendable` and `maxSendable` must be integers in order; the payment hash
  is compared with `timingSafeEqual`; error response bodies are cancelled.
- USDC: a chain read that is not a well-formed transfer is unavailable, not
  "no payment", so it can no longer decline an attempt after `validBefore`.
  Payee and network lookups use own properties only.
- Stripe: the sandbox reader cancels the body of a non-OK response.
- Events and outbox: `ingest` rejects any event kind other than `status` and
  `reversed`; `acknowledge` accepts only `delivered` or `lost`;
  `deliveries` and `reconcileDue` refuse a non-positive or fractional limit
  and cap it at 1,000 (SQLite read `LIMIT -1` as no limit). The legacy start
  key backfill marks malformed and duplicate-key rows so they cannot starve
  good ones or loop, counts only rows it really inserted, and stops after
  1,000 batches per lookup (it carries on at the next lookup).
- Operations: `metrics` counts per method in a Map (a method named
  `constructor` gets its own counters); `trace({resourceId})` searches every
  quote, not the latest 1,000; `dispatch` refuses to run in production.
- Refunds: a settlement whose quote row is missing throws "Unknown quote".
- Testing: `encodeInvoice` is refused in production; the test ledger no
  longer writes a pending marker after a lookup voided the key.
- Acceptance and kit: every count in an acceptance row is read back; T05 adds
  a cross-method double payment; the kit builder runs without
  `npm_execpath`, redacts hosts and ports in failed-run output and resolves
  symlinks before checking `--out`.

### Behaviour to note when upgrading

- A Lightning Address payee now needs its host to resolve to a public
  address. Tests that mock `fetch` pass `resolveHost`; a local LNURL server in
  a test network sets `allowPrivateHosts: true`.
- Calls that passed invalid values JavaScript types allowed (an unknown
  acknowledge outcome, an unknown event kind, `deliveries(-1)`) now throw
  instead of storing or reading unchecked values.
- The egress check refuses IPv4-compatible (`::/96`), IPv4-translated
  (`::ffff:0:0:0/96`) and local-use NAT64 (`64:ff9b:1::/48`) addresses in
  any spelling, so `::8.8.8.8` is now refused. `allowPrivateHosts` must be
  a boolean; any other value is refused when the adapter is built.

### Database migrations

None. The refund rate lives in the refund's existing JSON record, and
backfill markers use the existing `mg_attempt_keys` table.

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
