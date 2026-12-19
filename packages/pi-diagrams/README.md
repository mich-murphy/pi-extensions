# `pi-diagrams`

Fits Mermaid diagrams into narrow terminal panes. When Pi leaves a diagram as source with a warning, the extension tries again without Mermaid accessibility annotations and with horizontal flowcharts turned top to bottom. It replaces the source and warning only if the result fits. This changes the display, not the saved message. Pi's `markdown.mermaid` setting still controls whether diagrams are drawn.

The extension asks the model to write diagrams that fit 56 columns. If a finished reply still contains diagrams that cannot fit or render, interactive and RPC sessions ask the model to redraw just those diagrams or use a list or table instead. This can add one model continuation per prompt. Print and JSON modes do not make that extra request.
