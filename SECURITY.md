# Security policy

The current maintenance target is the partial local release candidate on `main`. Use synthetic data for evaluation. Hosted identity, live payment and external messaging require separate release approval.

## Report a vulnerability privately

Use [GitHub's private vulnerability reporting form](https://github.com/Ayushxsingh100/queue-management/security/advisories/new) where available. If the form is unavailable, contact the maintainer privately through a channel you already use. Include the affected commit, component, observed behaviour and impact. Redact customer information, session identifiers, recovery credentials and production secrets. Keep sensitive material out of public issues and pull requests.

## Testing scope

Limit security checks to local instances and systems you have permission to test. Use disposable databases and synthetic fixtures. The project treats authentication, tenant and branch isolation, guest access, transaction integrity, restore quarantine and payment evidence as release-critical boundaries.
