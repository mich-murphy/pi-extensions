# `pi-vim`

## Usage

The terminal prompt editor starts in Insert mode. Press `Esc` or `Ctrl+[` for Normal mode; submitting a prompt returns to Insert. The editor border shows the mode. `/vim` toggles Vim keys; `/vim on` and `/vim off` set them for this session.

| Normal keys | Action |
| --- | --- |
| `h` `j` `k` `l` | Left/down/up/right; `j`/`k` also browse history |
| `w` `b` `0` `$` | Next/previous word, line start/end |
| `i` `a` `I` `A` | Insert at/after cursor, at line start/end |
| `o` `O` | Open a line below/above |
| `x` `D` `C` | Delete character; delete/change to line end |
| `dd` `cc` | Delete/change line |
| `dw` `cw` `diw` `ciw` | Delete/change word or inner word |
| `u` | Undo |
| `Esc` | Cancel pending keys, otherwise pass Escape to Pi |

## Differences from `vim`

Words follow Pi boundaries; `diw` and `ciw` do nothing on whitespace. No counts, `.`, visual mode, registers, `p`, or search. Other keys pass through to Pi or do nothing.
