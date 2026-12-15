
# coffee-late-child-ignored

**Source:** `pi-coffee/coffee-lifecycle.ts:registerCoffee, hold, forget`.

Inject the Darwin platform and a controlled child at spawnCaffeinate. Deliver a current-child exit as a positive restart control. This tests ownership, not whether macOS actually prevents sleep.

**Workload:** Turn off then on while busy, then deliver the old child’s notice. At the observation point, compare live child identity and stop counts after each delayed notice.

**Local check:** `packages/pi-coffee/test/lifecycle-properties.test.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `coffee-late-child-ignored` as the message and keep variable inputs in details.
