# Queue Management

Queue Management combines scheduled appointments and walk-in visits in one queue for service businesses. It gives staff a workspace to manage daily operations and lets customers book, check in and follow their visit in a browser.

**Release status: partial local release candidate.** The application is available for local evaluation with synthetic data. Production deployment, hosted security validation and regulated use require separate review.

## Features

- Appointment availability by branch, service and staff, including bounded multi-session recurrence, conflict preview, individual staff daily booking limits, rescheduling, cancellation and waitlist recovery.
- Hybrid queues with sequential tokens, check-in, staff dispatch, transfers, compatible lane consolidation preserving original tokens, service priorities and bounded private wait estimates.
- Branded booking pages, bounded staff and service photos (respecting public/private visibility), QR links and public waiting displays that show token numbers.
- Passkey-based business accounts, branch-scoped staff permissions, separate platform administration (including synthetic platform subscription invoicing and tenant integration policy oversight) and staff-assisted guest credential recovery.
- A deterministic booking assistant with typed English, Hindi and Hinglish input, category/description recommendations (non-medical), detail capture with pre-confirmation editing and explicit customer confirmation.
- Local reporting (with `.csv`, native `.xlsx` and printable exports), customer preferences and timeline history, configurable in-app/synthetic notification and email templates, opt-in follow-ups, upcoming-turn alerts, local synthetic payment status notifications and a bounded unattended local scheduler.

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

To verify packaging locally, run `npm run build:worker` followed by `npm run check:artifacts`. The Worker build command uses Wrangler dry-run. The verified schema v41 checkpoint recorded 140 passing application test cases (`50` unit, `50` native SQLite including `SIGKILL` scheduler crash recovery and tenant shard portability, `4` Worker integration, `7` browser, and `29` isolated identity Playwright cases) plus `12` passing `phase0-poc` cases (`8` unit, `4` end-to-end) and staged D1 migration verification (`0001`–`0041`).

## Current limitations

Production identity, external payments, real customer messaging/email delivery, custom business subdomains and external CRM connectors remain disabled or deferred pending hosted review. The isolated HTTPS candidate supports atomic guest credential exchange/device handoff, staff-assisted guest recovery (requiring staff verification rather than self-asserted contact lookups) and cookie-authorised appointment-to-queue WebSocket reconnection while keeping the shipping production entry disabled. Local unattended scheduling runs on synthetic businesses via explicit opt-in grants and bounded leases without hosted cron triggers. Hosted capacity and formal third-party accessibility certification remain unverified; role-based local accessibility checks cover synthetic workspace and customer workflows.

Public waiting estimates use bounded simulation and report unavailable when the lane lacks a usable aggregate range. Staff can set service priority in hybrid scheduling modes while appointment precedence and aging rules still apply. See the [architecture overview](docs/ARCHITECTURE.md), [testing guide](docs/TESTING.md) and [release limitations](docs/LIMITATIONS.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and [SECURITY.md](SECURITY.md) for private reporting. This project's source uses the [MIT License](LICENSE). Third-party dependencies retain their own license terms.
