# Current limitations

Samayvo Flow (`Ayushxsingh100/queue-management`) is an **accepted local release candidate with hosted evaluation disabled** (`EVALUATION_ENABLED="false"`). Use synthetic data on loopback. The public repository publishes sanitised source for independent inspection and development only.

- **Deployment & Hosted Services:** The application remains undeployed. Hosted Cloudflare Workers/D1 provisioning, Cloudflare Access compatibility verification, genuine hosted Turnstile sitekey/secret enforcement, production-host WebAuthn RP ID binding, and hosted CPU/free-tier quota measurements remain unverified pending separate maintainer approval.
- **Disabled Operational Capabilities:** Production identity, unrestricted customer signup, live payment gateways, statutory GST invoicing, custom business subdomains (`M01.013`), external CRM connectors (`M17.010`), and real external SMS/WhatsApp/email transports remain intentionally disabled.
- **Accessibility & Assistive Technology:** Automated Chromium contrast, label, keyboard Tab/Escape, focus restoration, `320px` reflow, and `200%` text-zoom checks pass across roles, but interactive speech verification using native screen readers (NVDA, Narrator, VoiceOver) was not run in automated CI and remains required prior to external pilot acceptance. No formal WCAG certification is claimed.
- **Queue Estimates & Scheduling:** Public waiting displays report a bounded simulation range only when sufficient data is available and make no individual wait-time guarantee. Unattended local scheduling operates via `run-local-jobs.mjs` strictly on synthetic opt-in grants without hosted cron triggers.
- **Brand Clearance:** Samayvo / Samayvo Flow brand clearance and company incorporation are not yet completed and are not claimed.
