# Queue feasibility prototype

This local experiment uses two synthetic businesses, one branch and one lane each. It exercises one-resource appointment conflicts, scoped data, duplicate/concurrent token issuance, a SQLite-backed hibernation-capable room and authoritative reconnect. It has no live integration. Work from this folder with Node 24 LTS (validated with 24.14.0) and npm 11.18.0.

~~~powershell
$env:WRANGLER_SEND_METRICS = 'false'
npm ci --no-audit --no-fund
npx --no-install playwright install chromium
npm run build
npm test
npm run test:e2e
~~~

Playwright applies local migrations, seeds the fixed fixtures and runs/stops the loopback server. It expects port 8787 to be available. The build does a Wrangler dry run and emits a local bundle. Browser dependencies are fetched by Playwright. If package tarballs are stale, retry npm with --prefer-online.

For manual inspection after building:

~~~powershell
npm run db:migrate
npm run db:seed
npm run dev
~~~

Open [the loopback demo](http://127.0.0.1:8787/) and select **Open local fixture**. Use two tabs and issue a walk-in token. The test routes and browser serve the same origin. Seed SQL is repeatable. Queue state persists in .wrangler/state and test runs add synthetic tokens. The appointment route is API-only and accepts integer half-open intervals for fixed staff. The fixture selector is a test mechanism. Keep the server bound to loopback, leave the placeholder binding local and never provide production credentials. Snapshots show the latest 50 demo tokens.

Drizzle generates the table migration and tracks the custom SQL migration. Run npm run db:generate for schema diff. Do not edit applied migrations. See the [public testing guide](../docs/TESTING.md) for the regression commands.
