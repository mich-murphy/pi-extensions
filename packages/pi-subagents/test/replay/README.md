# Historical replay

Replay uses the production coordinator with a fixture parent and a saved,
redacted workload. It substitutes synthetic task and answer text and never
calls a live model. It checks question order, exact deliveries and report
contents on retained branches, and uses scripts to determine expected
answers. The real-Pi mode also checks assistant output and only credits
inputs that precede a response in their run. The saved history contains no
sibling questions; report ordering involving siblings is tested separately.

From the checkout, in the offline Nix development shell with an isolated Pi
agent directory, run:

```sh
npm run replay -w pi-subagents --silent -- all < history.jsonl
node packages/pi-subagents/test/replay/run.ts 74 0.01 pi < history.jsonl
node packages/pi-subagents/test/replay/run.ts 74 0.01 node \
  node_modules/@earendil-works/pi-coding-agent/dist/cli.js < history.jsonl
```

The first command uses a virtual clock and simulated children. The other two
use real Pi children with a synthetic provider. Pi startup time does not
scale with the script clock: on Pi 1.11 and 1.12, session 74 at 1/1000 gave
false `did not launch` defects, while at 1/100 it did not. Keep the launch
check enabled and use 1/100 for this session. For session 25, use only the
extracted busiest 260-second slice at recorded speed (`25 1`), not the full
session at 1/1000. The real-process replay refuses to exceed 50 children.
Keep the recorded input outside the repository.

Select `all` or a comma-separated list of session numbers. Replay derives
expected missing-target skips independently from each plan's spawn targets
and compares call markers, actions, reasons and multiplicities. The saved
full workload has 30 missing-target skips and no missing-sender skips. An
unavailable caller is a defect, not a reason to revise the expected skips.
Each stdout row contains counts, sizes and timing. Stderr names defects using
only synthetic names and markers, never recorded text. A defect or missing
selected session yields a nonzero exit. These results cover the replayed
workload, not every delivery or shutdown interleaving.
