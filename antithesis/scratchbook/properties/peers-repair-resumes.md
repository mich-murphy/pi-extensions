
# peers-repair-resumes

**Source:** `pi-peers/onboarding/repair.ts:repairLedger, applyRepair`.

Seed a valid owned local installation and a verified binary. Snapshot settings, count backend acquisitions, then inspect files at reconnect. The previous example seeded only the metadata-first cut. The native parameterized test now enumerates journal plus zero, one or two record replacements, checking the snapshot at reconnect and after completion. This is finite enumeration, not a real crash or a randomized campaign. Instrument immediately before durableUnlink to identify the final cut.

**Workload:** Restart after journal creation, metadata rename or installed-record rename; allow a quiet apply. At the observation point, require successful Apply with zero acquisitions and a reconnect for every cut; at callback entry verify both records and digests, journal absence and unchanged configuration bytes.

**Local check:** `packages/pi-peers/test/onboarding-repair.test.ts` (native expansion). No SDK instrumentation found. Proposed **Always** at the workload observer; use `peers-repair-resumes` as the message and keep variable inputs in details.
