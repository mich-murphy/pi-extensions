# `pi-diagrams`

Fits Mermaid diagrams into narrow panes without changing the saved message. If the replacement doesn't fit, Pi keeps the source and warning. Set `markdown.mermaid` to `off` to stop drawing diagrams; this doesn't disable model redraw requests.

In interactive and RPC sessions, Pi can ask for one automatic redraw per prompt if a diagram won't render or still exceeds 56 columns after Pi tries a compact layout. A redraw can trigger multiple model calls, for example if the model uses a tool. Print and JSON modes never request a redraw.
