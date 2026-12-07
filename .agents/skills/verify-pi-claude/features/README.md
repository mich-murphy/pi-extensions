# `pi-claude` verification map

Read the matching recipe before you drive a feature. All five model IDs are required.

- Follow Launch in [SKILL.md](../SKILL.md). `H` is the helper, and `E` is a fresh owned `/tmp` evidence directory.
- Use only owned instances. Run `launch` and `cleanup` even after a failure.
- Use the existing subscription sign-in. Model prompts need paid extra usage off and allowance left.
- Report blocked, failed, and passed separately. A filtered test never replaces the full live attestation.

| Feature | Proves |
| --- | --- |
| [Catalog](catalog.md) | Extension loading and model listing |
| [Status](status.md) | `/claude status` |
| [Usage](usage.md) | `/claude usage` without a prompt |
| [Live](live.md) | Text and `read` journeys, SDK metadata, and the upgrade gate |
| [Recovery](recovery.md) | Pi-owned recovery from invalid tool input |
| [Usage limit](usage-limit.md) | Offline reset notices through the production extension |
| [Cache](cache.md) | Live multi-turn cache reuse |
| [Offline gate](offline-gate.md) | Replaces live, recovery, and cache only when the account blocks them |
