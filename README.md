# Samayvo Flow

A thoughtfully designed appointment scheduling, hybrid queue management and customer waiting experience platform.

**Company brand:** Samayvo (*Make time matter.*) · **Product:** Samayvo Flow (*Less waiting. Better service.*) · **Design philosophy:** Quiet Control · **Repository identifier:** `Ayushxsingh100/queue-management` (retained unchanged for existing schema, worker and package contracts).

**Release status: Accepted local release candidate — redesigned Samayvo Flow frontend, hosted evaluation disabled.**

- Application remains **undeployed**. Hosted evaluation (`EVALUATION_ENABLED="false"` by default) requires separate maintainer approval.
- Actual Cloudflare Access compatibility, genuine hosted Turnstile and WebAuthn behaviour, and hosted CPU/quota consumption remain to be verified under approved hosted testing.
- Native desktop screen-reader testing (NVDA / Narrator / VoiceOver) remains outstanding; no formal accessibility certification is claimed.
- Live payment processing, external SMS/WhatsApp/email delivery, statutory GST billing and unrestricted customer onboarding remain disabled.
- Formal company incorporation and trademark clearance for Samayvo / Samayvo Flow remain pending.

## Implemented Capabilities

- **Official website & progressive workspace (`Quiet Control`):** Six-page editorial product site (`/`, `/product`, `/solutions`, `/about`, `/security`, `/get-started`) alongside a role-aware operational workspace (`Today` timeline with integrated desktop inspector and mobile bottom sheet, `Live queue`, `Calendar`, `Customers`, `Team`, `Services`, `Insights`, `Finance` and `Settings`), supporting Light and Dark appearances.
- **Appointment availability & calendar (`v46`):** Branch-, service- and staff-scoped booking with progressive consumer steps (`Service & date` → `Time slot` → `Customer details` → `Review` → `Confirmed` / `Pending approval`), bounded recurrence, conflict preview, staff daily limits, leave handling, calendar Day/Week/List views and waitlist recovery.
- **Hybrid queue dispatch & staff station:** Sequential tokens, check-in flows, fair hybrid dispatch balancing, transfers, compatible lane consolidation, manual reordering/reassignment, focused staff service-station view with next-eligible customer preview, configurable QR codes and full-screen dark waiting-room displays (token numbers only, zero customer PII).
- **Identity, tenancy & synthetic evaluation safeguards:** WebAuthn passkeys, branch-scoped RBAC, isolated `/platform` administration (`PlatformDashboard` lazy split), staff-assisted guest credential recovery with compromised-link revocation/restoration (`LR-R01`), and dormant `wrangler.evaluation.jsonc` Turnstile/Cloudflare Access/activation-generation fencing.
- **Deterministic booking assistant:** Typed English, Hindi and Hinglish booking support with non-medical service discovery, hours/price answers, pre-confirmation editing and explicit customer confirmation.
- **Reporting & local synthetic finance:** CSV, native `.xlsx` and printable `.pdf` reports, CRM timelines, in-app/synthetic notification templates, immutable synthetic obligation/receipt/refund/invoice workflows and a bounded local job runner (`run-local-jobs.mjs`).

## Architecture

- **Frontend:** React + TypeScript + Vite (`src/frontend/design/` tokens & primitives) with route-level code splitting:
  - Official website entry chunk (`index-*.js`): `306.71 kB` (`95.77 kB` gzip)
  - Lazy business workspace & customer portal chunk (`phase2-*.js`): `393.87 kB` (`97.43 kB` gzip)
  - Lazy platform administration chunk (`platform-dashboard-*.js`): `24.92 kB` (`5.63 kB` gzip)
  - Combined redesigned JS: **`198.83 kB` gzip** (compared against `167.76 kB` gzip for the prior single application bundle before adding the 6-page website, icon suite and redesigned screens — reducing initial website load bytes while expanding total multi-surface UI payload). Measured local Chromium load metrics do not represent hosted production performance.
- **API, Data & Realtime:** Hono on Cloudflare Workers backed by 46 ordered D1/SQLite migrations (`application/migrations/`) and per-lane Durable Objects publishing signed cursor WebSocket invalidations. The original feasibility prototype lives in [`phase0-poc`](phase0-poc/README.md).

| Path | Purpose |
| --- | --- |
| [`application/src`](application/src/) | Frontend design system, website, workspace UI, Hono API, domain logic & Worker bindings |
| [`application/migrations`](application/migrations/) | Ordered SQLite/D1 schema migrations (`0001`–`0046`) |
| [`application/tests`](application/tests/) | Unit, native SQLite, migration, integration, browser, identity & UX regression suites |
| [`PRODUCT_REQUIREMENTS_ORIGINAL.md`](PRODUCT_REQUIREMENTS_ORIGINAL.md) | Preserved 19-module product specification (`443` requirements) |

## Preview Screenshots (Synthetic Data)

Both views display synthetic local records only.

![Samayvo Flow Today workspace with chronological timeline and integrated visit inspector](docs/screenshots/today-workspace.png)

![High-contrast dark waiting-room display showing token numbers without personal information](docs/screenshots/waiting-display.png)

[View synthetic mobile booking assistant preview](docs/screenshots/booking-assistant.png)

## Local Setup

Requires **Node.js 24.14.0** (pinned in `.github/workflows/ci.yml` and `package.json`), npm and a Chromium/passkey-capable browser:

```sh
cd application
npm ci
node scripts/start-local.mjs
```

Open [http://localhost:8791](http://localhost:8791). Stop the local dev server (`Ctrl+C`) before running isolated Playwright suites.

## Verification & Testing

From `application/`:

```sh
npm ci
npx playwright install chromium
npm run typecheck
npm run lint
npm run build
npm run build:worker
npm run check:artifacts
npm test
npm run test:sqlite
npm run test:migrations
npm run test:concurrency
npm run test:integration
npm run test:browser
npm run test:identity
```

And from `phase0-poc/`:

```sh
npm ci
npm test
npm run build
npm run test:e2e
```

Verified on local schema `v46` using Node.js `24.14.0`: **173 distinct documented suite cases** (`59` Vitest unit, `54` native SQLite, `4` Worker integration, `9` application browser, `35` isolated identity/evaluation Playwright cases including `samayvo-ux.spec.ts`, `8` Phase 0 unit and `4` Phase 0 browser cases), plus `4` additional repeated concurrency runs (`test:concurrency`, totaling `177` documented case executions) and staged migrations (`0001`–`0046`). Note that passing checks verify local synthetic behaviour and do not establish production security certification or hosted throughput.

## Security Boundaries & Limitations

Production identity, external payments, real SMS/WhatsApp/email delivery, statutory GST invoicing, unrestricted signup and automatic deployment remain intentionally disabled. Public wait estimates use bounded simulation, report unavailable when data is insufficient, and make no waiting-time guarantee. See [architecture overview](docs/ARCHITECTURE.md), [testing guide](docs/TESTING.md) and [release limitations](docs/LIMITATIONS.md).

## Licence, Brand Rights & Contributing

- Source code is licensed under the [MIT License](LICENSE) (`Copyright (c) 2026 Ayush Kumar Singh`). Third-party packages retain their own licences.
- Approved Samayvo / Samayvo Flow brand assets bundled for runtime use (`application/src/frontend/design/assets/` and `application/public/`) remain separate from third-party trademark registrations (clearance pending) and are included with maintainer authorisation solely for repository build and presentation.
- See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) for development conventions and private vulnerability reporting.
