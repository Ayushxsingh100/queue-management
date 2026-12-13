# Architecture overview

React and TypeScript provide the business workspace and customer views. A Hono API on Cloudflare Workers exposes booking, queue and administration APIs. SQLite-compatible D1 migrations enforce appointment occupancy, queue state transitions and financial invariants. Durable Objects publish visit-scoped WebSocket invalidations. Clients fetch current state and recover from interrupted realtime connections.

The application derives tenant and branch authority from the current principal. Guest credentials are visit-scoped, and the public waiting board projects token numbers and aggregate estimates. Private guest and staff views remain separate. The shipping Worker keeps production identity disabled. An isolated HTTPS candidate exercises protected routes with explicit local verifier and database bindings.

The scheduler uses branch opt-in and a local system grant for no-show processing. It uses a persisted lease and generation so a stale worker cannot finish a newer claim. Optional integrations and payments use synthetic or disabled transports. See [known limitations](LIMITATIONS.md) for release boundaries.
