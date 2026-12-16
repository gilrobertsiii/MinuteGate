# MinuteGate 0.1 test-only verification

Use Node 24 for the reviewer run. `npm ci` installs the pinned local SQLite binding for the opt-in test gate. Run `npm test`, `npm run quickstart:mock` and `npm run verify:0.1`. The evidence command writes a new, redacted JSON file and will not overwrite an earlier run. To choose a different filename, pass it after `--`. Prepare dependencies first if running without network. Existing PayPal sandbox and `GET /resource` wire paths remain unchanged.

The local smoke gives a synthetic paid API call and a synthetic parking quote different biller, payee and resource identifiers. It verifies the pending and mismatched cases and proves a settled quote yields the same local synthetic entitlement after restart. The SQLite file is for a disposable lab; there is no production database, audit retention policy or distributed store. When the configured capacity is reached, it refuses new quotes instead of discarding unresolved payments. The sample HTTP gate listens on 127.0.0.1; it is not a public checkout or a real parking flow.

## Optional real-box review, separately authorized

Use a dedicated Stripe Sandbox. Do not use live charges or any FanParking account. Provide `STRIPE_TEST_SECRET_KEY` via an approved local secret mechanism; never include it in the command line or evidence. Pick a new disposable database path in a private directory for a new synthetic case, and keep the same path during that case. Do not publish the database or the printed Checkout URL.

1. Run `MINUTEGATE_REALBOX=stripe-sandbox npm run sandbox:stripe -- start /path/to/private/case.sqlite`. The test quote is USD 1.25 and has an explicit one-hour deadline. A repeat start resumes the existing Checkout Session, if open, instead of making another payable session. The legacy PayPal quote timer is unchanged.
2. Before completing checkout, use `verify` with the same path and confirm no entitlement is granted.
3. Privately open the Checkout URL, complete checkout with [Stripe test payment details](https://docs.stripe.com/testing), then return to the terminal. A local redirect does not indicate payment; no HTTP callback service is required. Rerun `verify` with the same path. It reads the Session and captured test charge server-side and persists a synthetic entitlement only if they match the quote.
4. Close the process and rerun `verify`. The completed entitlement must remain stable. Also test expired unpaid handling and recovery of a timely payment after an interrupted client. Record exact commit, account mode and pass/fail/not-run, not URLs, payment IDs or other sensitive values.

No credentialed Stripe or PayPal run is implied by passing CI. The local evidence output explicitly reports the real-box run as not run. If checkout cannot be verified, reconcile the same attempt; do not create a second checkout to resolve an uncertain result.
