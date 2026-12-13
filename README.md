# Queue Management

Queue Management combines scheduled appointments and walk-in visits in one queue for service businesses. It gives staff a workspace to manage daily operations and lets customers book, check in and follow their visit in a browser.

**Release status: partial local release candidate.** The application is available for local evaluation with synthetic data. Production deployment, hosted security validation and regulated use require separate review.

## Features

- Appointment availability by branch, service and staff, with booking, rescheduling, cancellation and waitlist recovery.
- Hybrid queues with sequential tokens, check-in, staff dispatch, transfers and private wait estimates.
- Branded booking pages, QR links and public waiting displays that show token numbers.
- Passkey-based business accounts, branch-scoped staff permissions and separate platform administration.
- A booking assistant with typed English, Hindi and Hinglish input. It checks availability and asks the customer to confirm.
- Local reporting, customer and visit history, in-app notifications and a synthetic payment ledger.

## Architecture

The React and TypeScript interface is built with Vite. A Hono API on Cloudflare Workers uses D1-compatible SQLite migrations for transactional data. A Durable Object per queue lane sends WebSocket invalidations so clients can refresh authorised snapshots. Playwright exercises browser workflows using isolated local Workers and databases. The original feasibility prototype is in [`phase0-poc`](phase0-poc/README.md).

| Path | Purpose |
| --- | --- |
| [`application/src`](application/src/) | Frontend, API, business workflows and Worker bindings |
| [`application/migrations`](application/migrations/) | Ordered SQLite schema and constraints |
| [`application/tests`](application/tests/) | Unit, native SQLite, integration and browser tests |
| [`PRODUCT_REQUIREMENTS_ORIGINAL.md`](PRODUCT_REQUIREMENTS_ORIGINAL.md) | Authoritative product requirements |

## Screenshots

Both views use synthetic data.

![Waiting room display showing the token being served and the empty waiting list](docs/screenshots/waiting-display.png)

[View the mobile booking assistant](docs/screenshots/booking-assistant.png)

## Run locally

Use Node.js 24.14.0 or a later 24.x release, npm, and a browser with passkey support. From the repository root, run:

```sh
cd application
npm ci
node scripts/start-local.mjs
```

Open [http://localhost:8791](http://localhost:8791). The script builds the UI, applies migrations to local SQLite state and starts the loopback server. Use a synthetic workspace and sample visits. Stop the server with `Ctrl+C` before running the standalone browser suite on the same port.

## Testing

Run these commands from `application`:

```sh
npm ci
npx playwright install chromium
npm run typecheck
npm run lint
npm test
npm run test:sqlite
npm run test:migrations
npm run build
npm run test:identity
npm run test:integration
npm run test:browser
```

To verify packaging locally, run `npm run build:worker` followed by `npm run check:artifacts`. The Worker build command uses Wrangler dry-run. The last acceptance checkpoint recorded 135 passing tests, including one complete 23-case identity run.

## Current limitations

Production identity remains disabled in the shipping Worker. The isolated HTTPS candidate includes guest credential exchange and a linked queue snapshot. Recovery after losing both credentials and live socket handoff remain open. Unattended execution currently covers locally authorised appointment no-show processing. Compatible queue consolidation and expanded recurrence remain incomplete. Payments, provider messaging and integration delivery use local synthetic workflows or disabled adapters. Hosted capacity and comprehensive accessibility acceptance remain unverified.

Public waiting estimates use bounded simulation and report unavailable when the lane lacks a usable aggregate range. Staff can set service priority in hybrid scheduling modes while appointment precedence and aging rules still apply. See the [architecture overview](docs/ARCHITECTURE.md), [testing guide](docs/TESTING.md) and [release limitations](docs/LIMITATIONS.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and [SECURITY.md](SECURITY.md) for private reporting. This project's source uses the [MIT License](LICENSE). Third-party dependencies retain their own license terms.
