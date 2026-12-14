# Local testing

Use the setup in the [README](../README.md). Application tests cover native SQLite, Worker integration and Chromium workflows. Apply migrations and use synthetic data where tests need persisted state.

- Run `npm run typecheck`, `npm run lint`, `npm test` (`58` unit cases including evaluation `HE-01`–`HE-06` invitation-only boundaries, expiring server gate sessions, Turnstile `siteverify`, bootstrap expiry, hosted RP WebAuthn, ZIP/XML `.xlsx` and `.pdf` validation) and `npm run test:sqlite` (`54` native SQLite, concurrency, `LR-R01` linked guest credential-family triggers, `PP-R01` invoice immutability, cross-lane daily token limits, `PUB-04`/`PUB-05` crash recovery, durable shard routing and quarantined `v45` synthetic fixture restore) from `application`.
- Run `npm run test:migrations` to exercise staged schema upgrades from v1 and v36 through `v45` with foreign-key checks. Run `npm run build` before running browser suites.
- Run `npm run test:identity` (`34` isolated identity/candidate/evaluation cases including Workerd multi-isolate DO WebSocket limits, Chromium explicit Turnstile widget/CSP flows, `LR-R01` bidirectional family revocation & WebSocket closure, `PP-R02` compromised-link recovery and `PP-R04` role-based accessibility), `npm run test:integration` (`4` Worker D1 cases) and `npm run test:browser` (`7` Chromium cases) separately so their loopback servers have their expected ports.
- Run `npm test` (`8` cases) and `npm run test:e2e` (`4` cases) from `phase0-poc` for the feasibility prototype.
- Run `npm run build:worker` and `npm run check:artifacts` for packaging and fixture exclusion. The build command is a Wrangler dry run.

Public CI uses a standard eligible runner, pinned checkout and Node setup, and a read-only repository token. It has no deployment step or artifact uploads. [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
