<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-search-header-narrow.svg">
  <img src="../../docs/images/pi-search-header.svg" alt="pi-search">
</picture>
</h1>

When a session gets long, Pi replaces earlier messages with a summary, which is called compaction. `pi-search` lets the model look up details that the summary leaves out.

## How it works

The following diagram shows what the model can see, and what the search tool can read, after a compaction:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/search-reach-narrow.svg">
  <img src="../../docs/images/search-reach.svg" alt="After a compaction, the model sees a summary of the earlier messages and the full recent messages. The search_history tool reads the full text of both.">
</picture>

**Figure 1.** Search reads the earlier messages that the model now sees only as a summary.

The model gets the search tools only when search is on and the current branch has a compaction. If you switch branches with `/tree`, the tools can appear or disappear. The extension doesn't change the summary.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi. Search is on by default.

## Find an earlier detail

After a compaction, ask Pi a specific question, such as "What path did I give you for the billing ledger?" The model can search if the conversation and the summary don't answer the question.

If the model finds an earlier instruction, check whether you corrected it later.

## Turn search on or off

You can turn off search before the first compaction. The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/search` | Toggles search. |
| `/search on` | Turns search on. The model gets the tools when the current branch has a compaction. |
| `/search off` | Turns search off, and removes the tools from the model. |

Pi saves the setting with the session, so it survives `/reload`, reopening, compaction, and `/tree`. New, forked, and cloned sessions start with search on.

If Pi can't save the setting, the command tells you. The setting then lasts until you reload or reopen the session.

## Limitations

- The tools search only the current branch of the current session. They don't search other sessions, subagent sessions, or files.
- The tools skip images and the model's thinking.
- The tools can shorten long results.

## Learn more

- [Search tools and query syntax](docs/history-tools.md)
- [Benefits and costs of search (archived benchmark)](https://github.com/mich-murphy/pi-extensions/blob/73e5fa264aae097fe76fa741b6b0052b7e1c97e3/packages/pi-search/docs/benchmark.md#results-behind-the-default)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
