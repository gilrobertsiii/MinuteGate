# MG-44 restart recovery drill

`npm run drill:recovery` (add `-- --engine postgres` with `MG_TEST_POSTGRES`
set) runs the SDK through its package exports against a deterministic,
file-backed test provider (`ledgerProvider` in `minutegate/testing`). Two
independent billers take part: the shared $55 parking quote and a $1.25
API-access quote. Crash scenarios kill a real worker process (exit 137) and a
fresh worker recovers on the same store. `npm test` runs the drill on SQLite
and on PostgreSQL, and `npm run test:pack` runs it against the installed
archive. FanParking can run it privately with no provider account.

The provider models idempotency keys: it charges at most once per provider
start key, finds a charge by start key, and voids a key that a lookup could not
find, so that key can never charge later. Every receipt is simulated settlement
evidence. None is a booking, and delivery here is a fake consumer that applies
one effect per resource (the real outbox is MG-48).

| Scenario | Expected |
| --- | --- |
| Crash after the claim, before the provider call | Lookup voids the key; the payer is asked again; 1 collection |
| Crash after provider success, before recording | Reconcile finds the charge; 1 collection, 1 receipt |
| Crash after the receipt is recorded | Retry with the same approval key returns the receipt |
| Lost provider response | Attempt is unavailable and blocks other methods until reconcile |
| Two workers, same approval | One attempt, one start key, 1 collection |
| Pending, then a restarted worker completes it | Same attempt, 1 collection |
| Quote expires before payment | No attempt, 0 collections |
| Cross-merchant isolation | One biller cannot read, reconcile or begin on the other's records |

Redacted output (SQLite, Dec 22, 2026; no quote IDs, start keys or
transaction IDs):

```
{"engine":"sqlite","biller":"parking","scenario":"crash before provider call, then pay again","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"parking","scenario":"crash after provider success","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"parking","scenario":"crash after receipt recorded","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"parking","scenario":"lost provider response","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"parking","scenario":"two workers, same approval","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"parking","scenario":"pending, then completed after restart","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"parking","scenario":"expired before payment","collections":0,"receipts":0,"deliveries":0,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"crash before provider call, then pay again","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"crash after provider success","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"crash after receipt recorded","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"lost provider response","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"two workers, same approval","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"pending, then completed after restart","collections":1,"receipts":1,"deliveries":1,"result":"pass"}
{"engine":"sqlite","biller":"api","scenario":"expired before payment","collections":0,"receipts":0,"deliveries":0,"result":"pass"}
{"engine":"sqlite","biller":"both","scenario":"cross-merchant isolation","collections":0,"receipts":0,"deliveries":0,"result":"pass"}
{"engine":"sqlite","scenarios":15,"collections":12,"receipts":12,"unexplained":0,"note":"simulated provider; receipts are settlement evidence, not bookings"}
```
