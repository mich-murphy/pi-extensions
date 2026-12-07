# Security policy

Only the latest commit on `main` gets fixes.

## Report a vulnerability

Report it through [GitHub private vulnerability reporting](https://github.com/mich-murphy/pi-extensions/security/advisories/new), not a public issue. Include the package, steps to reproduce, and the expected impact. Leave out real credentials. Responses are best effort.

The most useful reports cover:

- Credentials that leak into tool output, logs, errors, or unofficial endpoints.
- `pi-peers` sessions that connect or exchange messages outside their configured trust and policy.
- `pi-claude` running a tool without Pi's approval, or sending traffic to an endpoint other than Claude's.
