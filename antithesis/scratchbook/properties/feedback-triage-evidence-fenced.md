# feedback-triage-evidence-fenced

**Source:** `pi-feedback/triage-evidence.ts:103-133` (`excerptFrom` cleans call arguments and results with `cleanLedgerText`), `triage-evidence.ts:190-226` (`gatherEvidence`), `triage-evidence.ts:232-238` (`renderPrompt` escapes `<` as `\u003c` and wraps the JSON in one `data` element), `pi-feedback/prompts/triage.md:5-7`, `pi-feedback/ledger.ts:307-309` (`cleanLedgerText` = redact, make well-formed, clip). Added as a gap fill after the coverage-balance lens found no security-boundary property for the triage pipeline.

**Claim under test:** `README.md:123`: the evidence is "redacted and cut like ledger text" and placed "inside a `data` element marked untrusted". The prompt tells the model never to follow instructions inside it.

**Why it matters:** The triage model runs with `bash`, `edit` and `write` in a worktree that can be pushed and opened as a pull request. Ledger rows and session files hold text written by models and tools, so a forged `</data>` or an unredacted secret in the prompt reaches a model with write access, and the trace copies it to disk.

**Invariant:** **Always** (`feedback-triage-evidence-fenced`). For every ledger and session file, the rendered prompt contains exactly one opening `<data` tag and one `</data>` closing, the closing is the last `</data>` in the prompt, the JSON between them parses back to the bundle, and no secret the redactor recognises in the inputs appears in the prompt. Always fits because a single escape or leak is wrong.

**Instrumentation:** None exists. Workload-observable: `prompt.md` in the trace.

**Existing local check:** `packages/pi-feedback/test/triage.test.ts` › "renderPrompt" › "matches the golden prompt and fences untrusted evidence" (one fixed `</data>` payload in an example). `packages/pi-feedback/test/triage-cli.test.ts` › "gatherEvidence" › "quotes each failed call's arguments and result from its session file, redacted" (one fixed file). The redactor itself has Hegel tests in `packages/pi-feedback/test/redact-properties.test.ts`.

**Next local test:** Hegel. Generate bundle text with `<`, `</data>`, `{{evidence}}`, `$&` replacement patterns and secrets from the redactor's grammar, then check the rendered prompt. No failure injection is involved, so Antithesis adds nothing.

## Open Questions

None.
