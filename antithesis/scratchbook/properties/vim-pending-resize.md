
# vim-pending-resize

**Source:** `pi-vim/index.ts:VimEditor; test/bombadil/vim.bombadil.ts:resizeOracle`.

Use the fixture editor in fullscreen mode. Capture the label as well as text and cursor; do not infer pending state from unchanged text alone. Require the guided sequence to complete.

**Workload:** Resize between operator and motion or cancellation while the editor is active. At the observation point, compare paired snapshots for every guided prefix and suffix.

**Local check:** `packages/pi-vim/test/bombadil/vim.bombadil.ts` (existing). No SDK instrumentation found. Proposed **Always** at the workload observer; use `vim-pending-resize` as the message and keep variable inputs in details.
