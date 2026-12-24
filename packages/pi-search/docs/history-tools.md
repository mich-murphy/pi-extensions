# Search tools and query syntax

This page is a reference for the tools that `pi-search` gives the model. To ask for an earlier detail yourself, see [Find an earlier detail](../README.md#find-an-earlier-detail).

## Tools

The following table lists the tools. Both are read-only, and return text and structured output for `codemode` scripts. In `codemode`, they're in the `history` namespace.

| Tool | Parameters | Effect |
| --- | --- | --- |
| `search_history` | `query`, `limit?` (up to 20, default 6), `priorUserOnly?` | Ranks matches by relevance. The top match can have the longest excerpt. |
| `read_history` | `id`, `before?` (up to 10), `after?` (up to 10) | Reads the text around an entry ID from `search_history`. |

The tools tell the model to answer directly if the conversation or summary already settles the question.

## Query syntax

A query can contain the following:

- **Keywords:** list alternatives in one query.
- **Phrase:** put part of the query in quotation marks. This ranks exact matches higher, but doesn't require them.
- **Regular expression:** to require a match, use `/REGEX/FLAGS` as the whole query. Replace `REGEX` with the pattern and `FLAGS` with any flags. The search ignores the sticky flag, and returns ranked excerpts, not every match.

To search only your messages that a compaction summarized, set `priorUserOnly` to `true`. To search the whole branch, leave it out.

## What a search covers

- A search reads recorded text on the current branch, including assistant replies, tool calls, and tool results. It can match file text that a tool result recorded.
- If an extension edits what the model sees, a search still reads the original text.
- A search skips its own call, or the `codemode` script that contains it. It can match earlier searches and other calls in the same message.
- A match in a tool call or result can include a short preview of the other one.
- A complex regular expression can be slow on a long branch.
- The index is in memory. After a restart or `/reload`, the extension builds it again when the tools are available.
