# Local testing

Use the setup in the [README](../README.md). Application tests cover native SQLite, Worker integration and Chromium workflows. Apply migrations and use synthetic data where tests need persisted state.

- Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:sqlite` from `application`. Coverage includes signed Access assertions, linked guest credential-family triggers, invoice immutability, process-crash recovery, durable shard routing and quarantined synthetic fixture restoration.
- Run `npm run test:migrations` to exercise staged schema upgrades through v46, including authority invalidation and foreign-key checks. Run `npm run build` before browser suites.
- Run `npm run test:identity`, `npm run test:integration` and `npm run test:browser` separately so their loopback servers have their expected ports. The identity suite includes cross-isolate invitation races, WebSocket closure after hibernation, guest-family recovery and Chromium Turnstile and passkey workflows.
- Run `npm test` (`8` cases) and `npm run test:e2e` (`4` cases) from `phase0-poc` for the feasibility prototype.
- Run `npm run build:worker` and `npm run check:artifacts` for packaging and fixture exclusion. The build command is a Wrangler dry run.
- Run `node scripts/measure-evaluation-resources.mjs` from `application` after the UI build, using Node.js 24.14.0. It runs a disposable Workerd/D1 fixture and reports SQL statements, metadata row counts, room requests and simulated Turnstile calls for successful and rejected journeys. Hosted CPU, Access latency and account quotas require separate measurement.

Public CI uses a standard eligible runner, pinned checkout and Node setup, and a read-only repository token. It has no deployment step or artifact uploads. [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
