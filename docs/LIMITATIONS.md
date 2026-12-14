# Current limitations

Queue Management is a partial local release candidate. Use synthetic data on loopback. The public repository publishes source for review and development.

- Production identity, custom business subdomains (`M01.013`), online-payment-required booking (`M07.014`), external CRM connectors (`M17.010`), statutory GST invoicing and real external payment/SMS/WhatsApp/email transports remain disabled pending external provider and security approvals.
- The isolated HTTPS candidate provides atomic guest credential exchange, staff-assisted recovery (requiring explicit staff verification) and cookie-authorised queue WebSocket reconnection using a local verifier binding. Production-host passkey RP ID, hosted Durable Object hibernation and automated OTP recovery await external deployment review.
- Unattended local scheduling operates via `run-local-jobs.mjs` / `local-system-jobs.ts` against synthetic opt-in grants and bounded leases without hosted cron infrastructure.
- The public waiting board reports a rounded revision-keyed range only when the bounded simulation has enough data. It makes no individual service guarantee.
- Local D1/SQLite storage, latency and role-based Chromium accessibility checks do not establish hosted free-tier quotas or formal third-party accessibility certification.
