<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-router-header-narrow.svg">
  <img src="../../docs/images/pi-router-header.svg" alt="pi-router">
</picture>
</h1>

`pi-router` picks a model for each message that you send. You create a _virtual model_, select it in Pi like any other model, and its routing rule chooses the model that answers.

## How it works

Each virtual model has one routing rule. The following table lists the kinds of rule:

| Rule | How it picks a model |
| --- | --- |
| Static | Always uses the one model that you choose. |
| Decision | Asks a small decision model which of your 2 to 16 routes fits the message. |
| Custom | Runs JavaScript that you or Pi write. |

Decision and custom rules choose once for each message, and then keep that model while Pi works on the reply, for up to an hour. Your next message gets a new choice. The rule also chooses again during a reply if Pi compacts the session. After you send a message, output from `!` commands and messages that other extensions add don't cause a new choice.

A routing rule only picks the model. Without rewrite rules, the router doesn't
change your messages.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. In Pi, sign in to the providers that you want to use.
3. Run `/router`, and choose **New virtual model**.
4. Enter an ID, choose a routing rule, fill in its settings, and then choose **Save**.
5. Run `/model`, and select `router/ID`. Replace `ID` with the ID that you entered.

## Route by the kind of work

A Decision rule needs a decision model, such as `typesafe/jev-latest`, and a description of when to use each route. For example, you might describe one route as "Small edits and questions about one file" and another as "Changes that need a design or touch many files".

Put your safest choice first. The rule uses the first available route if the decision model fails, gives an invalid answer, or takes longer than 2 seconds. Pi warns you the first time that this happens in a session. To see the last choice and its reason, run `/router`, and choose the virtual model.

The rule keeps the model that it picks, even if the conversation is too long for that model. Pi then compacts the session to fit. For the summary itself, the rule considers only routes with room for it, if there are any.

The decision model's provider receives shortened text from up to six recent messages. That includes tool results, which can hold file contents or secrets. It doesn't receive the system prompt, images, or the model's thinking. It doesn't receive structured tool arguments, but Pi puts tool arguments into the text it sends to be summarized. Decision can see that text.

Pi adds the cost of each decision to the session total if it knows the decision model's price. It has no price for `typesafe/jev-latest`, so those decisions show as free.

### Keep one version of Jev

`typesafe/jev-latest` moves to newer versions of Jev, which can change your routing. To stay on one version and see its cost, add that version to `~/.pi/agent/models.json`. The following example adds Jev 1.16.0, which might be newer than the version that `typesafe/jev-latest` uses now, and might route some messages differently:

```json
{
  "providers": {
    "typesafe": {
      "models": [
        {
          "type": "classifier",
          "id": "jev-1.16.0",
          "name": "Jev 1.16",
          "api": "typesafe-system-one",
          "baseUrl": "https://api.typesafe.ai/v1/",
          "contextWindow": 64000,
          "cost": { "input": 0.042, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

Restart Pi, and then choose `typesafe/jev-1.16.0` as the decision model in `/router`. For current versions and prices, see [TypeSafe's models](https://docs.typesafe.ai/models).

## Write a custom rule

Ask Pi for the rule that you want, such as "Add a routing rule that uses my large model when a message has an image." Pi can test a draft without publishing it or calling a model. When you publish a change, every virtual model that uses the rule switches to the new version.

A rule runs in a separate process, without access to your files or the network. Each time it runs, it can use 50 ms of processor time, and must finish within 1 second. A rule that asks a decision model runs twice, before and after the answer. Its source can be up to 256 KiB, and deeply nested function calls fail.

**Warning:** A custom rule sees your system prompt and conversation. If it asks a decision model a question, it can send that text to the decision model's provider. Read a rule before you publish it.

Deleting a rule erases the source of its active version only. Earlier versions stay in the settings file, so don't put secrets in a rule.

To read a rule's source, settings, and earlier versions, run `/router`, and choose **Routing rules**.

## Rewrite rules

In `/router`, open a virtual model, choose **Edit → Rewrite rules**, and select
up to eight rules. New models use none. A selection changes the request the
model sees, not your saved conversation or its answer. Every provider request
is rewritten, including follow-ups and retries. A new Decision or custom
routing choice uses the rewritten conversation. If the input and rules don't
change, that same result goes to the provider. A reused choice isn't judged again.
Decision checks which models have room using the conversation before rewriting.
Static routing doesn't read the conversation. Rules apply only to virtual
models; to use them with an ordinary model, create a Static virtual model for it.

In the agent loop, `maxTokens` and `cacheRetention` are available only at send
time, not in the routing preview. A decision model can see text that a rule
removes at send time. **Don't rely on those options for redaction.**

**Before downgrading:** Don't continue a protected session with an older router
or after losing `pi-router.json`. Pi can resume on the last physical model and
send the saved history without rewriting it. Restore the configuration and
check that the virtual model and its rules are selected before sending.

Built-ins only replace output when the result is shorter. Prefix a command with
`RADIUS_NO_PROCESS=1` to keep its original output (empty and `0` don't opt out).
Built-in output and helper signatures can differ from Radius.

| Rule | Limits |
| --- | --- |
| `compact_git_diff` | Starts at 25 lines; keeps up to 100 changed lines per file section and 500 diff lines overall, not counting Pi's truncation note. |
| `compact_git_status` | No minimum; keeps up to 15 files per section, or 10 for untracked files. |
| `compact_grep` | Starts at 30 lines; needs at least 90% recognizable numbered lines (all lines for unnumbered output). Keeps up to 200 matches overall, 25 per file and 250 UTF-16 code units per match line. |

`xargs` isn't supported.

`git status` is shortened only when it is the last command, so it rarely
applies when commands are combined. Merge, rebase, cherry-pick, bisect and
upstream-gone states are left unchanged. `rg` without `-n`, matches in files
with colons in their names, and hidden filenames across several files can
leave a search result unchanged. Built-ins leave other forms unchanged when
they can't tie the output to the command. A ripgrep configuration file that
hides filenames can make matches from several files count as one.

Use `/router` → **Rewrite rules** to see source, priority, model users and earlier
custom versions. A built-in's source view shows the shared implementation, not
its helper code. Lower priorities run first; rule IDs break ties. The default
built-in priorities are 1 (diff), 2 (status), and 3 (grep).

To add a custom rule, ask Pi to test it with `rewrite_rules_test`, publish it
with `rewrite_rules_publish`, then select it with `models_upsert`. The first
publish requires a signed 32-bit integer priority. Later versions replace the
source for all models using the rule and keep the priority unless specified.
Publishing doesn't run the source. A test runs only one rule, omits `profile`,
and doesn't call a model. Like the Radius API, it can test a built-in by ID,
even though the Radius rewrite-rules page says otherwise. The default test
model is the first available model.
A custom rule can't be deleted while an enabled virtual model uses it.
Deleting it erases only the active source; earlier versions stay in the
settings file.

A custom rule default-exports an object with a `rewrite(input)` method:

```js
export default {
  rewrite(input) {
    const prompt = input.request.context.systemPrompt ?? "";
    return { systemPrompt: `${prompt}\nKeep answers concise.` };
  },
};
```

Rules see the complete conversation, including images, tool-call arguments,
and tool schemas. `request.options` contains only the supplied `sessionId`,
`maxTokens`, `cacheRetention`, and `reasoning` (capped, omitted when off).
`profile` contains `id`, `maxThinkingLevel`, and `contextRewritingComponents`
(the selected rules); tests omit `profile`.

| Return value | Effect |
| --- | --- |
| `{ messages }`, `{ systemPrompt }`, or both | Replaces those fields. They can also be inside `context` or `request.context`. For each field, `request.context` wins over `context`, then the top level. |
| A message array | Replaces `messages`. |
| `null` or `undefined` | Uses edits made directly to `input.request.context`. |

Returning an object or array ignores other direct edits. Only messages and the
system prompt can change. Replacements must be a nonempty message array or a
string prompt, not a value that only becomes one in JSON. An undefined prompt
is ignored only if the original had no prompt. The router checks Pi's known
message fields; optional fields may be undefined, and unknown fields are not
validated. An already unmatched tool result can stay, but a rule can't add a
new result without its matching call. Pi doesn't send the original conversation
if a rule fails.
Live errors hide exceptions from rule execution, but can show text thrown
while a rule loads. Use `rewrite_rules_test` to see execution errors.

Rules cover manual and automatic compaction and branch summaries. Pi puts the
selected history into one user message, so a rule that checks only `toolResult`
messages won't see the tool output there. Redaction rules should check both
plain-string content and all text blocks. Currently one compaction can send
two requests, and each is rewritten and routed separately. Pi assumes a
128,000-token window for branch summaries from a virtual model with both a
custom routing rule and rewrite rules.

Other extensions' context hooks, Pi's image blocking, and automatic compaction
can change an agent-loop request after routing. Rules then run again before
sending. The routing rule can see text these changes remove.

Removing rules and changing the target aren't atomic for a request already
underway. It can send to the previous target with the new rewrite settings.
Wait for the request to finish before weakening rules or changing the target.

Currently, rewritten requests leave out tool `details`, nested call records,
and saved error and diagnostic text. Rules can still read these fields, and
Pi keeps them locally. A signed block can hold a copy of its text that a rule
can't edit: to remove that text, drop the entire block.

Leave the `router-rewrite` provider ID free if you use rewrite rules. If a
provider or `models.json` already uses it, only requests that need rewriting
fail. The other provider's models can still be targets.
If Pi isn't ready in time, the request fails with “Pi is not ready to send
rewritten requests. Try again after its models finish loading.” No unrewritten
request is sent.

Don't select or call internal `router-rewrite` models. Pi lets extension code
select a retained model object even after it's unlisted. A consumed chat
object can still be selected this way, but its next request fails. An object
made for a summary or another direct request can be reused by code holding it. Headers added by `before_provider_headers`
reach the target. Pi doesn't let the router distinguish them from headers
supplied by code that calls the internal model directly. The hook doesn't see
or remove the target's configured headers.

Custom rewrite rules have a 256 KiB source limit and 128 MiB of sandbox memory.
Custom rules run without network access, with up to 50 ms of CPU for loading
and rewriting. Converting the result to JSON can call rule code and counts
against the 1 second timeout, not the 50 ms CPU limit. Each custom rule adds a
delay to every request. Custom rules are not supported on Windows.

For prompt caching, return the same output for the same message every time.
Don't use time, random values, or the number of messages; don't handle older
messages differently as the conversation grows. Append fixed system-prompt
text and leave signed thinking blocks alone. Changing a selection, priority,
or version can cause a cache miss.

## Limitations

- If a Static model isn't available, or a custom rule fails, the request fails. The extension doesn't switch models without telling you.
- If a model can't think within the virtual model's maximum thinking level, the request fails.
- Don't run two live sessions through one Pi runtime in custom SDK code. The
  last session to register a virtual model can supply the wrong session ID to
  the other session's routing preview. Ordinary Pi and pi-subagents give each
  live session its own runtime.
- Pi tells the answering model that it's the virtual model, because Pi names the model that you selected.
- Pi's settings for a single model, such as `compaction.modelOverrides`, apply to `router/ID`, not to the model that answers. Set `reserveTokens` for the smallest context window among your routes. If it's larger than a model's window, Pi can compact the session after each answer from that model. To compact earlier on one model only, set a smaller `contextWindow` for it under `modelOverrides` in Pi's `models.json`, and remove its `reserveTokens` override. Pi compacts at the window minus `reserveTokens`. See [Pi issue 12265](https://github.com/earendil-works/pi/issues/12265).
- Pi shows a context window of `10M` for virtual models, in the footer until a model answers and in `pi --list-models`. It's a placeholder, not a size you can use: each request is checked against the window of the model that answers.
- If a custom rule picks a model that's too small for the conversation, Pi compacts the session to fit. Later messages to a larger model get only the summary. To make this less likely, have your rule skip a candidate if `estimatedInputTokens` is more than its `contextWindow` minus Pi's `reserveTokens` (16,384 by default), minus room for the answer, such as 8,192. Rules can't read `reserveTokens`, so if you change it, change your rule too.
- Changing models can cost more than staying with one, because the new model hasn't cached the conversation. Pi also doesn't keep the prompt cache warm for virtual models.

## Troubleshoot

If a virtual model isn't in `/model`, run `/router`, and check that it's enabled. If your default virtual model isn't available when Pi starts, Pi uses another model and tells you which one.

The extension saves virtual models and rules in `~/.pi/agent/pi-router.json`. If Pi reports a problem with that file when it starts, restore a good copy or fix it. Moving it aside starts over without your rules. Don't continue a protected session until the virtual model and its rewrite rules are restored.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
