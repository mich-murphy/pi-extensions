# feedback-area-reregisters-on-change

**Source:** `pi-feedback/report-area.ts:78-80` (`sameAreas`), `report-area.ts:154-177` (`list`), `pi-feedback/feedback.ts:600-612` (`refreshAreas` at `session_start`), `feedback.ts:621-624` (`before_agent_start`), `feedback.ts:573-576` (the toggle's `expose` also registers the tool, with the latest parameters). Found by the protocol-contracts pass.

**Claim under test:** `README.md:46`: the extension rebuilds the list at `session_start` and each `before_agent_start`, and "registers the tool again only when the list changed… because a changed tool declaration costs a prompt-cache miss."

**Mechanism:** `list()` puts the three fixed areas first, then sorts the rest by code unit, so the order doesn't depend on registry order. A connected MCP tool and a pending namespace both map to `mcp:<server>` (`report-area.ts:62-66`, `:167-169`), so a server moving from pending to connected doesn't change the list. Manifests are cached for the life of the extension (`report-area.ts:86-91`). `expose` registers on toggle changes; that is a visibility change, not an area change, and the parent's candidate doesn't cover it.

**Invariant:** **Always** (`feedback-area-reregisters-on-change`). Over any sequence of registry changes and lifecycle events, the number of area-driven registrations equals the number of times the computed list differed from the last registered list. Every registration's `area` enum equals `list()` at that moment, and registrations through `expose` carry the current enum. Always fits because an extra or missing registration is wrong each time.

**Antithesis angle:** Low. The computation is synchronous within Pi's event loop. MCP servers connecting at arbitrary points give some ordering variety, but a generator covers that.

**Instrumentation:** None exists. Workload-observable by counting `registerTool` calls in a fake Pi.

**Existing local check:** `packages/pi-feedback/test/report-areas.test.ts` › "re-registers the tool only when the set of areas changes" (one fixed sequence: start, two runs, reload, MCP connect and disconnect), "keeps the tool hidden when the areas change while recording is off", "builds the areas from the registry at session_start, sorted after the fixed ones".

**Next local test:** Hegel. Generate sequences of tool, command and namespace additions and removals interleaved with `session_start`, `before_agent_start` and toggles, and count registrations against a reference.

## Local check (2026-12-16)

- Test: `packages/pi-feedback/test/report-areas.test.ts` › "report areas" › "re-registers the tool exactly when the computed areas change, always with the current enum and exposure". Steps add own-package and outside tools, connecting and connected MCP servers, remove any of them (a `forget` helper added to `fake-pi.ts`), and interleave `session_start`, `before_agent_start`, `on` and `off`.
- Oracle: a reference area list and registration count; after every step the count, the tool's enum and its exposure must match.
- Result: passes at 1000 cases; reaches removal of an area and a change while hidden.

## Open Questions

None.
