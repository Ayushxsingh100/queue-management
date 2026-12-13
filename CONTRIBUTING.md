# Contributing

Use the setup and verification commands in the [README](README.md). Branch from `develop` for everyday changes and target it when proposing a pull request. Keep changes focused and record the commands and results relevant to the affected behaviour.

- Use synthetic tenants, customer records and payment references. Keep local environment files, database copies, credentials, test artifacts and review archives out of Git.
- Add schema changes as new migrations. Verify a fresh installation and an upgrade from the previous schema. Preserve tenant isolation and current-authority checks in both paths.
- Exercise concurrency, permissions and idempotency when changing queue, booking, identity or payment workflows.
- Include screenshots of user interface changes with synthetic data. Follow the [security reporting guidance](SECURITY.md) for vulnerabilities.

Changes to hosted infrastructure, live delivery, payments and production identity need explicit maintainer approval. See [AGENTS.md](AGENTS.md) for repository engineering constraints.
