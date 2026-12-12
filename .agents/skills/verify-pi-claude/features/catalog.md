# Register and discover models

After Launch and Doctor, run `"$H" catalog --evidence "$E"`. It needs no credentials or prompts.

- `catalog-load`: the extension loads through `--extension` alone. `--no-extensions` still allows it.
- `catalog-list`: the command exits 0, and `catalog.stdout` lists provider `claude` with `claude-5.5-sonnet`, `claude-5.5-opus`, `claude-5.2-fable`, `claude-5.5-haiku`, and `claude-4.5-haiku`. All five carry the `Agent SDK` label, and `claude-4.5-haiku` sorts last because of `rank: 1`.
- The 5.x models show 1M context and 128K output. Haiku 4.5 shows 200K and 32K. All show thinking and images. Missing IDs or wrong columns fail.

Keep `catalog.command.json`, `catalog.stdout`, `catalog.stderr`, `catalog.exit`, and `catalog-results.json`, then run cleanup. Registration doesn't prove alias resolution or model turns; see [live](live.md).
