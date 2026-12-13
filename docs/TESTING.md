# Local testing

Use the setup in the [README](../README.md). Application tests cover native SQLite, Worker integration and Chromium workflows. Apply migrations and use synthetic data where tests need persisted state.

- Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:sqlite` from `application`.
- Run `npm run test:migrations` to exercise staged schema upgrades. Run `npm run build` before running browser suites.
- Run `npm run test:identity`, `npm run test:integration` and `npm run test:browser` separately so their loopback servers have their expected ports.
- Run `npm test` and `npm run test:e2e` from `phase0-poc` for the feasibility prototype.
- Run `npm run build:worker` and `npm run check:artifacts` for packaging and fixture exclusion. The build command is a Wrangler dry run.

Public CI uses a standard eligible runner, pinned checkout and Node setup, and a read-only repository token. It has no deployment step or artifact uploads. [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
