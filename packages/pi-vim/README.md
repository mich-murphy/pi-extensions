# `pi-vim`

Adds a Vim-style Normal mode to Pi's prompt editor in the terminal UI.

## Usage

The editor starts in Insert mode and returns to it after each prompt. For Normal mode, press `Esc` or `Ctrl+[`. The bottom border shows the mode. To toggle Vim keys for this session, run `/vim`, `/vim on`, or `/vim off`.

| Key | Action |
| --- | --- |
| `h` `j` `k` `l` | Left, down, up, right; `j` `k` browse history |
| `w` `b` `0` `$` | Next word, previous word, line start, line end |
| `i` `a` `I` `A` | Insert at or after the cursor, at line start, or at line end |
| `o` `O` | Open a line below or before |
| `x` `D` `C` | Delete a character, delete to line end, or change to line end |
| `dd` `cc` | Delete or change the line |
| `dw` `cw` `diw` `ciw` | Delete or change a word or an inner word |
| `u` | Undo |
| `Esc` | Cancel a pending command, otherwise interrupt as in Pi |

Other keys keep their Pi meaning or do nothing.

## Differences from `vim`

Words follow Pi's boundaries. Undoing `dd` takes two `u` presses. `diw` and `ciw` do nothing on whitespace. Counts, `.`, visual mode, registers, `p`, and search aren't supported.
