# Concurrent feedback writers added blank lines to a clean ledger

[CI on `4bb2d686`](https://github.com/mich-murphy/pi-extensions/actions/runs/49528660270) counted 67 newline-separated entries instead of 66, including the trailing empty string. The nonempty count passed. A Linux reproduction with four writers and 16 appends each also produced extra separators. In a diagnostic run, all 15 non-newline samples were at 4 KiB boundaries. Each later size was larger and its last byte was a newline. The sampled file size had pointed inside a buffered write, not at a torn row.

## Resolution

[The writer](../packages/pi-feedback/ledger.ts#L349) now samples size **before** enforcing mode `0600`. On Linux v7.2, [chmod](https://github.com/torvalds/linux/blob/v7.2/fs/open.c#L618-L654) takes the inode lock that [ext4 buffered writes](https://github.com/torvalds/linux/blob/v7.2/fs/ext4/file.c#L302-L320) hold while copying data. This lets a write already in progress finish before the tail check. Simply taking another size sample without this ordering still produced 67 entries in Linux stress testing.

If the sampled byte is not a newline and the end moved, the writer checks the new end. It keeps a separator for a stable unterminated row or when the read budget runs out. This is not a portable lock around check and append. Concurrent recovery can still add a blank line, and a later torn write can still hide a row.

## Replay

Run `node_modules/.bin/vitest run packages/pi-feedback/test/ledger-process.test.ts --repeats 99` on Linux. Both the clean and torn cases passed 100 iterations each after the change. [The deterministic tests](../packages/pi-feedback/test/ledger.test.ts) stage completion during the permission update and check the raw ledger and parsed events. Moving the update back before the size sample failed both tests.
