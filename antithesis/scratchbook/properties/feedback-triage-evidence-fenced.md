# feedback-triage-evidence-fenced

**Source:** `pi-feedback/triage-evidence.ts:103-133` (`excerptFrom` cleans call arguments and results with `cleanLedgerText`), `triage-evidence.ts:190-226` (`gatherEvidence`), `triage-evidence.ts:232-238` (`renderPrompt` escapes `<` as `\u003c` and wraps the JSON in one `data` element), `pi-feedback/prompts/triage.md:5-7`, `pi-feedback/ledger.ts:307-309` (`cleanLedgerText` = redact, make well-formed, clip). Added as a gap fill after the coverage-balance lens found no security-boundary property for the triage pipeline.

**Claim under test:** `README.md:123`: the evidence is "redacted and cut like ledger text" and placed "inside a `data` element marked untrusted". The prompt tells the model never to follow instructions inside it.

**Why it matters:** The triage model runs with `bash`, `edit` and `write` in a worktree that can be pushed and opened as a pull request. Ledger rows and session files hold text written by models and tools, so a forged `</data>` or an unredacted secret in the prompt reaches a model with write access, and the trace copies it to disk.

**Invariant:** **Always** (`feedback-triage-evidence-fenced`). For every ledger and session file, the rendered prompt contains exactly one opening `<data` tag and one `</data>` closing, the closing is the last `</data>` in the prompt, the JSON between them parses back to the bundle, and no secret the redactor recognises in the inputs appears in the prompt. Always fits because a single escape or leak is wrong.

**Instrumentation:** None exists. Workload-observable: `prompt.md` in the trace.

**Existing local check:** `packages/pi-feedback/test/triage.test.ts` › "renderPrompt" › "matches the golden prompt and fences untrusted evidence" (one fixed `</data>` payload in an example). `packages/pi-feedback/test/triage-cli.test.ts` › "gatherEvidence" › "quotes each failed call's arguments and result from its session file, redacted" (one fixed file). The redactor itself has Hegel tests in `packages/pi-feedback/test/redact-properties.test.ts`.

**Next local test:** Hegel. Generate bundle text with `<`, `</data>`, `{{evidence}}`, `$&` replacement patterns and secrets from the redactor's grammar, then check the rendered prompt. No failure injection is involved, so Antithesis adds nothing.

## Local check (2026-12-16)

- Tests: `packages/pi-feedback/test/triage-properties.test.ts` › "triage properties" › "the rendered prompt has one closing </data>, its JSON round-trips, and the template around it is unchanged" and "no secret the redactor recognises in a ledger row or session excerpt reaches the rendered prompt"; `packages/pi-feedback/test/triage-cli.test.ts` › "gatherEvidence" › "redacts a token in a tool argument that follows a newline or tab".
- The redaction property writes secrets from twelve token kinds of the redactor's grammar into a signal's error, a user report's reason and a session excerpt's arguments and result, then runs `gatherEvidence` and `renderPrompt`.
- Failing before: Run against the `072dd237` source with the `c5a108b7` tests (seed 12345). Shrunk counterexample: `sk-ARGS00000000000000000000` after a newline in a tool argument (each field's secret carries its own tag). Only `arguments` leaked. `gatherEvidence` redacted `JSON.stringify(call.arguments)`, where the newline is already the two characters `\n`; the token rules' `(?<![A-Za-z0-9])` lookbehind sees the `n` and skips the token. The plain test failed the same way: `{"command":"echo\nsk-00000000000000000000 and\tghp_000000000000000000000000"}`.
- Fix (`aa845b16`, approved by the user: "fix it in triage-evidence.ts by redacting each string before JSON.stringify"): each string in the arguments is redacted before stringifying. `redact.ts` is unchanged.
- Passing after: both properties at 1000 cases and the plain test.

## Open Questions

- Should the redactor match a token that follows a literal `\n` or `\t` escape in raw text, such as a JSON string pasted into an error? `redact.ts` was left unchanged by request. `(needs human input)`
