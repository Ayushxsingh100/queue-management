# Local testing

Use the setup in the [README](../README.md). Application tests cover native SQLite, Worker integration and Chromium workflows. Apply migrations and use synthetic data where tests need persisted state.

- Run `npm run typecheck`, `npm run lint`, `npm test` (`54` unit cases including ZIP/XML `.xlsx` and `.pdf` validation) and `npm run test:sqlite` (`52` native SQLite, concurrency, `PP-R01` invoice immutability, cross-lane daily token limits, `PUB-04`/`PUB-05` crash recovery and durable shard routing cases) from `application`.
- Run `npm run test:migrations` to exercise staged schema upgrades from v1 and v36 through v43 with foreign-key checks. Run `npm run build` before running browser suites.
- Run `npm run test:identity` (`31` isolated identity/candidate cases including `PP-R02` compromised-link recovery and `PP-R04` role-based accessibility), `npm run test:integration` (`4` Worker D1 cases) and `npm run test:browser` (`7` Chromium cases) separately so their loopback servers have their expected ports.
- Run `npm test` (`8` cases) and `npm run test:e2e` (`4` cases) from `phase0-poc` for the feasibility prototype.
- Run `npm run build:worker` and `npm run check:artifacts` for packaging and fixture exclusion. The build command is a Wrangler dry run.

Public CI uses a standard eligible runner, pinned checkout and Node setup, and a read-only repository token. It has no deployment step or artifact uploads. [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
