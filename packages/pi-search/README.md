# `pi-search`

Lets the agent search the current session's history after compaction to recover details the summary leaves out.

## Get started

[Install the Pi extensions](../../README.md#get-started). The root package enables search by default, so you don't need to load this extension separately. To disable search even before the first compaction, run `/search off`.

## Commands

Use these commands to control history search:

| Command | Effect |
| --- | --- |
| `/search` | Toggles history search for the session. |
| `/search on` | Enables history search. This is the default. The tools appear when the active branch has a compaction. |
| `/search off` | Disables history search and withdraws the tools from the model. |

Pi saves the setting in the session file. It survives reopening, `/reload`, compaction, and `/tree`. A new session, fork, or clone starts with search on. If saving fails, the command reports the failure and applies the setting until Pi reopens the session.

## Tools

Both tools are read-only. They belong to the `history` namespace and return text and structured output for `codemode` scripts.

| Tool | Effect |
| --- | --- |
| `search_history` | Ranks matches by relevance and shows a long excerpt for the top hit. |
| `read_history` | Reads text around an entry ID from `search_history`. |

To search, use keywords, put a phrase in quotes to boost it, or use `/REGEX/FLAGS` to require a regular expression match. Replace `REGEX` with the pattern and `FLAGS` with any flags you need. Scans are global, not sticky.

To recover the user's original instructions, pass `priorUserOnly: true` to `search_history`. It searches only user messages summarized away by compaction. Check for later corrections in the visible conversation. To search the whole branch, including tool results and assistant replies, omit the option.

## How it works

The following diagram shows what the model and the search can read after a compaction:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/search-reach-narrow.svg">
  <img src="../../docs/images/search-reach.svg" alt="After a compaction, the model sees a summary of the earlier messages and the full recent messages. The search_history tool reads the full text of both.">
</picture>

**Figure 1.** Search reads the earlier messages that the model now sees only as a summary.

The model sees the tools only when search is on and the active branch has a compaction. Switching branches with `/tree` can withdraw the tools. The extension doesn't change the compaction summary. The search tool tells the model not to search when the visible conversation already answers the question.

The executing call or script can't match itself. Earlier searches and other calls in the same message remain searchable.

## Limitations

The tools search only the active branch of the current session, including entries summarized away by compaction. They don't read other sessions, subagent sessions, or files.

On a large session, a regular expression with nested or bounded wildcards, such as `/.{0,75}(a|b)/`, might take a few hundred milliseconds. The index lives in memory. The extension rebuilds it after a restart or `/reload`. The tools can truncate excerpts, linked previews, and reads.

## Learn more

See the [history search benchmark results](docs/benchmark.md#results-behind-the-default) for measured benefits and costs.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
