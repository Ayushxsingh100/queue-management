# Local testing

Use the setup in the [README](../README.md). Application suites exercise native SQLite, Worker integration, loopback Chromium workflows, and isolated evaluation fixtures on Node.js `24.14.0`.

- Run `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:sqlite`, and `npm run test:concurrency` from `application`. Coverage includes WebAuthn, signed Cloudflare Access assertions, linked guest credential-family triggers (`LR-R01`), immutable finance ledgers (`PP-R01`), `SIGKILL` scheduler crash recovery, durable shard routing, and `v46` quarantined fixture restore.
- Run `npm run test:migrations` to validate staged schema upgrades from `v1` through `v46`, including activation-generation fencing and SQLite foreign-key checks. Run `npm run build` before browser suites.
- Run `npm run test:identity` (`35` cases, including `samayvo-ux.spec.ts`), `npm run test:integration` (`4` cases), and `npm run test:browser` (`9` cases, including editorial website reflow) separately so loopback Workerd processes bind cleanly without port conflicts.
- Run `npm test` (`8` cases) and `npm run test:e2e` (`4` cases) from `phase0-poc` for the original feasibility prototype.
- Run `npm run build:worker` and `npm run check:artifacts` to verify production Worker dry-run packaging and absence of synthetic fixture/development markers.

Public CI (`.github/workflows/ci.yml`) runs on a standard `ubuntu-24.04` GitHub Actions runner with pinned `actions/checkout` and `actions/setup-node` (`24.14.0`) and `contents: read` permissions, with zero deployment or upload steps.
