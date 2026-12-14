# Queue Management

Queue Management combines scheduled appointments and walk-in visits in one queue for service businesses. It gives staff a workspace to manage daily operations and lets customers book, check in and follow their visit in a browser.

**Release status: hosted preparation baseline, evaluation disabled.** Local synthetic evaluation is available. The Phase 15A activation safeguards are pending independent review. Hosted evaluation, production deployment and regulated use require separate approval.

## Features

- Appointment availability by branch, service and staff, including bounded multi-session recurrence, conflict preview, individual staff daily booking limits, service calendars, staff leave approvals, delayed appointment notices, rescheduling, cancellation and waitlist recovery.
- Hybrid queues with sequential tokens, check-in status, staff dispatch balancing, transfers, manual ordinal reordering, compatible staff reassignment, lane break windows, department grouping, configurable late rules, compatible lane consolidation preserving original tokens, service priorities and bounded private wait estimates.
- Branded booking and branch-scoped `/book/:slug/b/:branch` pages, isolated `/embed/:slug` iframe widget, bounded staff and service photos (respecting public/private visibility), branded QR links and configurable public waiting displays.
- Passkey-based business accounts, branch-scoped staff permissions, separate platform administration (search/pagination, onboarding progress, support resolution, announcement expiry, synthetic platform subscription invoicing and tenant integration policy oversight) and staff-assisted guest credential recovery with compromised-link revocation and restoration.
- A deterministic booking assistant with typed English, Hindi and Hinglish input, category/description recommendations (non-medical), policy/contact Q&A, detail capture with pre-confirmation editing and explicit customer confirmation.
- Local reporting (with `.csv`, native `.xlsx`, downloadable `.pdf`, cross-period retention and combined peak hours), customer preferences/alias spend reconciliation and timeline history, configurable in-app/synthetic notification and email templates, opt-in follow-ups, upcoming-turn alerts, local synthetic payment status notifications and a bounded unattended local scheduler.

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

To verify packaging locally, run `npm run build:worker` followed by `npm run check:artifacts`. The Worker build command uses Wrangler dry-run. The verified schema `v45` baseline (with Phase 14.1 invitation-only hosted evaluation hardening) recorded `169` passing automated cases: `157` application test cases (`58` unit including `HE-01`–`HE-06` invitation-only access, server-expiring gate sessions, Turnstile `siteverify`, bootstrap expiry and hosted-RP WebAuthn checks, `54` native SQLite including `LR-R01` linked credential-family triggers, `PP-R01` financial triggers, `PUB-04`/`M04.058`, `PUB-05` `SIGKILL` scheduler crash recovery, durable SQLite shard routing and quarantined `v45` evaluation restore, `4` Worker integration, `7` browser, and `34` isolated identity/evaluation Playwright cases including Workerd multi-isolate DO WebSocket limits, real Chromium explicit Turnstile widget/CSP flows, `LR-R01` bidirectional family revocation & WebSocket closure, `PP-R02` compromised-link recovery and `PP-R04` role-based accessibility) plus `12` passing `phase0-poc` cases (`8` unit, `4` end-to-end) and staged D1 migration verification (`0001`–`0045`).

## Current limitations

Production identity, external payments, real customer messaging/email delivery, custom business subdomains and external CRM connectors remain disabled or deferred pending hosted review. The isolated evaluation template (`wrangler.evaluation.jsonc`) defaults to disabled (`EVALUATION_ENABLED="false"`, placeholder host/keys) and enforces invitation-only access, Turnstile verification, scoped document CSP (`evaluationSecurityHeaders`), single-business cap and `revoke-all` session/socket controls without claiming guaranteed global propagation timings (`<= 5s`) or global edge WAF rate-limiting without Cloudflare dashboard rules. Local unattended scheduling runs on synthetic businesses via explicit opt-in grants and bounded leases without hosted cron triggers. Hosted capacity and formal third-party accessibility certification remain unverified; role-based local accessibility checks cover synthetic workspace and customer workflows.

Public waiting estimates use bounded simulation and report unavailable when the lane lacks a usable aggregate range. Staff can set service priority in hybrid scheduling modes while appointment precedence and aging rules still apply. See the [architecture overview](docs/ARCHITECTURE.md), [testing guide](docs/TESTING.md) and [release limitations](docs/LIMITATIONS.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and [SECURITY.md](SECURITY.md) for private reporting. This project's source uses the [MIT License](LICENSE). Third-party dependencies retain their own license terms.
