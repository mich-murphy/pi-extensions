# `pi-vim`

Adds Vim keys to Pi's terminal prompt editor so you can move and edit in Normal mode.

## Get started

[Install the Pi extensions](../../README.md#get-started) and open Pi's terminal UI. Vim keys are on by default, and the editor starts in Insert mode. To switch to Normal mode, press <kbd>Esc</kbd> or <kbd>Ctrl</kbd>+<kbd>[</kbd>. When you submit a nonempty prompt from Normal mode, the editor returns to Insert mode.

## Commands

Use these commands to control Vim keys without saving the setting:

| Command | Effect |
| --- | --- |
| `/vim` | Toggles Vim keys. |
| `/vim on` | Enables Vim keys. |
| `/vim off` | Restores Pi's editor. |

## Edit in Normal mode

Use these keys to move, edit, and cancel pending commands:

| Normal mode keys | Action |
| --- | --- |
| `h`, `j`, `k`, `l` | Move left, down, up, or right, respectively. Use `j` and `k` to browse history, too. |
| `w`, `b`, `0`, `$` | Move to the next word, previous word, start of the line, or end of the line, respectively. |
| `i`, `a`, `I`, `A` | Insert at the cursor, after the cursor, at the start of the line, or at the end of the line, respectively. |
| `o`, `O` | Open a line below or above, respectively. |
| `x`, `D`, `C` | Delete a character, delete to the end of the line, or change to the end of the line, respectively. |
| `dd`, `cc` | Delete or change the line, respectively. |
| `dw`, `cw`, `diw`, `ciw` | Delete a word, change a word, delete an inner word, or change an inner word, respectively. |
| `u` | Undo. |
| `Esc` | Cancel pending keys. If none are pending, pass `Esc` to Pi. |

## Limitations

The keys use Pi's word boundaries. On whitespace, `diw` and `ciw` do nothing. The extension doesn't support counts, `.`, visual mode, registers, `p`, or search. Other keys pass through to Pi or do nothing.

The editor border shows the mode when there's room for the label and autocomplete is closed.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
