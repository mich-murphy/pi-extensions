<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-vim-header-narrow.svg">
  <img src="../../docs/images/pi-vim-header.svg" alt="pi-vim">
</picture>
</h1>

`pi-vim` adds Vim keys to Pi's prompt editor.

## How it works

The editor starts in Insert mode, where you type as usual. In Normal mode, keys move the cursor and edit text. When you submit or clear a prompt from Normal mode, the editor returns to Insert mode.

The border shows the mode if there's room and autocomplete is closed.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Open Pi's terminal UI. Vim keys are on by default.
3. To switch to Normal mode, press <kbd>Esc</kbd> or <kbd>Ctrl</kbd>+<kbd>[</kbd>.

## Edit in Normal mode

In the following table, keys that insert, open, or change text also switch to Insert mode:

| Keys | Action |
| --- | --- |
| `h`, `l` | Move left or right. |
| `j`, `k` | Move down or up by screen line. At the start of the first one, `k` replaces your text with an earlier prompt. To go back, press `j` on the last one. |
| `w`, `b` | Move to the next or previous word. |
| `0`, `$` | Move to the start or end of the line. |
| `i`, `a` | Insert at or after the cursor. |
| `I`, `A` | Insert at the start or end of the line. |
| `o`, `O` | Open a line below or above. |
| `x` | Delete a character. |
| `D`, `C` | Delete or change to the end of the line. |
| `dd`, `cc` | Delete or change the line. |
| `dw`, `cw` | Delete or change to the end of the word. From whitespace, this includes the next word on the line. |
| `diw`, `ciw` | Delete or change the word under the cursor. |
| `u` | Undo. |
| <kbd>Esc</kbd> | Cancel a partly typed command. Otherwise, send <kbd>Esc</kbd> to Pi. |

## Turn Vim keys on or off

The following table lists the commands. Switching editors discards undo steps and prompt history.

| Command | Effect |
| --- | --- |
| `/vim` | Toggles Vim keys. |
| `/vim on` | Turns Vim keys on. |
| `/vim off` | Restores Pi's editor. If another extension has replaced or wrapped the Vim editor, that editor stays, and a wrapped one keeps its Vim keys. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with Vim keys on.

## Limitations

- Counts, `.`, visual mode, registers, `p`, and search aren't supported.
- Unlike in Vim, `dw` leaves the space after the word.
- On whitespace, `diw` and `ciw` do nothing, and the editor stays in Normal mode.
- Undoing `dd` can take two presses of `u`.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
