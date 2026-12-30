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

A rule only picks the model. It doesn't change your messages.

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

The decision model's provider receives shortened text from up to six recent messages. That includes tool results, which can hold file contents or secrets. It doesn't receive the system prompt, images, tool arguments, or the model's thinking.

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

## Limitations

- If a Static model isn't available, or a custom rule fails, the request fails. The extension doesn't switch models without telling you.
- If a model can't think within the virtual model's maximum thinking level, the request fails.
- Custom rules don't run on Windows.
- Pi tells the answering model that it's the virtual model, because Pi names the model that you selected.
- Pi's settings for a single model, such as `compaction.modelOverrides`, apply to `router/ID`, not to the model that answers. Set `reserveTokens` for the smallest context window among your routes. If it's larger than a model's window, Pi can compact the session after each answer from that model. To compact earlier on one model only, set a smaller `contextWindow` for it under `modelOverrides` in Pi's `models.json`, and remove its `reserveTokens` override. Pi compacts at the window minus `reserveTokens`. See [Pi issue 12265](https://github.com/earendil-works/pi/issues/12265).
- Pi shows a context window of `10M` for virtual models, in the footer until a model answers and in `pi --list-models`. It's a placeholder, not a size you can use: each request is checked against the window of the model that answers.
- If a custom rule picks a model that's too small for the conversation, Pi compacts the session to fit. Later messages to a larger model get only the summary. To make this less likely, have your rule skip a candidate if `estimatedInputTokens` is more than its `contextWindow` minus Pi's `reserveTokens` (16,384 by default), minus room for the answer, such as 8,192. Rules can't read `reserveTokens`, so if you change it, change your rule too.
- Changing models can cost more than staying with one, because the new model hasn't cached the conversation. Pi also doesn't keep the prompt cache warm for virtual models.

## Troubleshoot

If a virtual model isn't in `/model`, run `/router`, and check that it's enabled. If your default virtual model isn't available when Pi starts, Pi uses another model and tells you which one.

The extension saves virtual models and rules in `~/.pi/agent/pi-router.json`. If Pi reports a problem with that file when it starts, fix the file, or move it elsewhere to start again.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
