---
name: verify-pi-claude
description: Verify the pi-claude provider through real `pi` model listing, isolated RPC slash commands, and live subscription text/deferred-tool journeys. Use before merging provider or SDK changes; distinguishes passed evidence from rate-limit blockers.
---

# Verify `pi-claude`

Read [the feature map](features/README.md) first.

- Don't merge the pull request until a complete `all` run passes. Partial, filtered, mocked, and blocked runs don't count.
- Never claim live success from unit tests, metadata, an old attestation, or a command's acceptance response.
- If the account blocks `live`, `recovery`, and `cache` (`all` exits 2), the [offline gate](features/offline-gate.md) replaces those three stages. Report it as the offline gate, never as live success.

## Launch

You need the checkout's `node_modules`, Node 22 or later, Python 3, `pi` on `PATH`, and `claude` on `PATH`, signed in to a Claude subscription. If anything is missing, stop and report it. Don't install anything, sign in, read credentials, copy auth files, or print the environment.

From the repository root, run:

```sh
H="$PWD/.agents/skills/verify-pi-claude/scripts/verify.py"
E="$(mktemp -d /tmp/pi-claude-proof-XXXXXX)"
"$H" launch --evidence "$E"
"$H" doctor --evidence "$E"
"$H" catalog --evidence "$E"
```

`launch` creates an isolated agent directory and workspace, recorded in `$E/state.json`. Ready means `doctor` and `catalog` pass.

Pi runs in the scratch workspace with only this extension loaded, `--offline`, and basic host variables. `HOME` stays, so Claude Code uses its existing sign-in. `--offline` doesn't stop SDK requests or prompts.

`doctor` is read-only and doesn't check authentication. Missing authentication is a blocker. Rerun `doctor` whenever anything looks wrong.

## Drive

```sh
"$H" catalog --evidence "$E"
"$H" commands --evidence "$E"
"$H" metadata --evidence "$E"
"$H" usage-limit --evidence "$E"
"$H" live --evidence "$E" --approve-recovery-live
"$H" cache --evidence "$E"
"$H" recovery --evidence "$E" --approve-recovery-live
```

| Action | Checks | Recipe |
| --- | --- | --- |
| `catalog` | `pi --list-models claude` lists all five IDs. | [catalog](features/catalog.md) |
| `commands` | An RPC client sends `/claude status` and `/claude usage` and captures the real `notify` messages. | [status](features/status.md), [usage](features/usage.md) |
| `metadata` | The metadata-only live test passes with no prompt. Skipped tests aren't live proof. | [live](features/live.md) |
| `usage-limit` | Offline synthetic SDK messages through the production extension. Not live quota proof. | [usage-limit](features/usage-limit.md) |
| `live` | Refreshes usage, then runs text and `read` journeys and the unfiltered `npm run test:claude-upgrade`, then `recovery`. | [live](features/live.md) |
| `recovery` | Fault-injected live missing arguments and the offline real-parser fixture. Both must pass. | [recovery](features/recovery.md) |
| `cache` | Live multi-turn cache reuse. | [cache](features/cache.md) |

`live`, `recovery`, and `cache` refresh usage first. They refuse to prompt while any allowance is exhausted or paid extra usage is on. `live`, `recovery`, and `all` need `--approve-recovery-live` after you review the probe sources, or they block before any prompt.

For the merge proof, use a fresh evidence directory, and don't use `set -e`:

```sh
E="$(mktemp -d /tmp/pi-claude-proof-XXXXXX)"
"$H" launch --evidence "$E"
"$H" all --evidence "$E" --approve-recovery-live
RESULT=$?
"$H" cleanup --evidence "$E"
printf 'verification exit=%s; evidence=%s\n' "$RESULT" "$E"
```

Exit 0 means passed, 1 failed, and 2 blocked. Only `all` exit 0, with doctor, catalog, status, usage, metadata, usage-limit, live, recovery, and cache all passed, satisfies the merge gate. Unexpected API errors are failures. If `all` exits 2 because the account blocks prompts, keep the evidence and follow the [offline gate](features/offline-gate.md).

## Evidence

- Evidence lives in `$E`, mode `0700`, and survives cleanup. It can hold allowances and local paths, so review it before sharing.
- Proof needs both the action and its resulting state.
- The upgrade gate runs in a package copy. Its attestation goes to evidence, never into the checkout.
- Uncovered: the `/model` picker, keyboard UI, installation, images, cancellation, and diagnostics output.
- No tracked file may change. Check `git status --short` before and after.
- Prompts use included allowance. If another account user exhausts it, stop and report the blocker. Never turn on billing.

## Clean up

```sh
"$H" cleanup --evidence "$E"
test -s "$E/catalog.stdout"
test -s "$E/cleanup.json"
```

Cleanup removes only owned scratch and processes. Run it after failures too. Never stop a process by name or a shared Pi or Claude process, and never delete `$E`.

Keep the feature map current when model IDs or entry points change.
