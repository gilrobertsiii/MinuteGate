# MinuteGate

MinuteGate is an Apache-2.0 HTTP 402 protocol and private TypeScript SDK prerelease. All examples use simulated payments or test providers.

- [SDK 0.2 contract and migration guide](docs/sdk-0.2.md) · typed exports, browser approval, merchant quotes, PostgreSQL and SQLite
- [Release 0.1 lab](docs/release-0.1.md) · two-biller SQLite gate and separate optional Stripe test CLI
- [Contract fixtures](contracts/) · synthetic API access and parking offers

This repository contains:

- [SPEC.md](SPEC.md): the MinuteGate HTTP 402 payment flow (draft 0.1).
- `src/`: a TypeScript PayPal sandbox client, an example 402 server, and an in-process PayPal
  mock.
- `examples/`: the quickstart and a two-terminal sandbox client and server.
- `test/`: end-to-end tests in mock mode.

## Quickstart

Requires Node.js 20 or newer.

```bash
git clone https://github.com/gilrobertsiii/MinuteGate.git
cd MinuteGate
npm install
npm run quickstart:mock     # full flow, no credentials
npm test                    # mock-mode tests
```

The commands above run the whole flow against an in-process PayPal mock, so no account is
needed. **To run against the real PayPal sandbox API** with your own sandbox app credentials and
a sandbox buyer account, follow section 3 of [QUICKSTART.md](QUICKSTART.md#3-paypal-sandbox-mode).

The PayPal example stores single-use references in memory. The separate SQLite lab persists mock receipts across restarts. Run `npm run verify:0.1` for local evidence and `npm run test:pack` for isolated package checks.

## Support and payments

MinuteGate is an open-source project shared under the Apache-2.0 license, provided "AS IS" without warranties. Support comes from the community through GitHub Issues and discussions on this repository, on a best-effort basis. There is no paid or dedicated support.

MinuteGate does not process, hold, or refund payments. Payments are handled by PayPal. Questions about a charge, refund, or dispute go to PayPal through your PayPal account. This demo uses the PayPal sandbox, and no real money moves.

PayPal and Venmo are trademarks of PayPal, Inc. Not affiliated with or endorsed by PayPal.

## License

Copyright 2026 Gil Roberts.

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

The browser entry points have no runtime dependencies. SQLite users install the optional peer `better-sqlite3`. PostgreSQL applications supply a compatible pool. Use `npm ci` in the source checkout to install the development drivers and test tools.
