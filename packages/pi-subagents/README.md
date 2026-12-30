<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-subagents-header-narrow.svg">
  <img src="../../docs/images/pi-subagents-header.svg" alt="pi-subagents">
</picture>
</h1>

Run named helpers in the background from Pi's `codemode` tool. Each helper runs
as a separate Pi process and keeps its own saved conversation. Use a saved
parent session and enable `codemode`, for example with `--tools +codemode`.

```js
const started = await tools.pi__subagents__tools__spawn({
  name: "review",
  task: "Review the current diff for correctness. Report findings with lines.",
  tools: ["read", "grep"],
});
return started;
```

The answer comes back as a message. If main is idle, the message starts a turn
without selecting a different model. If you press Escape, the answer stays in
the conversation; Escape does not stop the helper. A cancelled waiting script
does not get a report for its own task, but it does not suppress a report for
a separate non-waited question.

| Tool suffix | Use |
| --- | --- |
| `spawn` | Start a named helper. Use `wait: true` for an inline answer or `once: true` to wait and then archive. With either, an object `schema` asks the helper to call `reply`. Use `context: "fork"` to copy the conversation before the current turn. |
| `send` | Message a helper by `to`. A running helper gets a steer; an idle helper continues its saved conversation, and so does an archived one if main sends the message. `wait: true` gives the answer to the script instead of reporting it. |
| `answer` | Check a helper by `name` without waiting. |
| `update` | Change the `model`, `location` or `tools` of a named helper. Folder and tool changes take effect next run, as does a model change made after the process exits. |
| `stop` | Stop a named helper, optionally with `archive: true`. |
| `list` | List helpers and available tool selectors. Add `archived: true` to include archived helpers. |

Prefix each suffix with `pi__subagents__tools__`. Helpers can use `send`,
`answer`, and `list`, but cannot create or reconfigure other helpers. A helper
can use `send` with `to: "main"` to ask a question or give an update. A helper
cannot message an archived helper; it is told to ask main.

The model defaults to main's selection at spawn time. To override it, supply
`{ provider, model, thinking }`. A location is `{ folder }` with an absolute
path on this machine; a null location inherits main's folder. Omitting `tools`
or passing `null` inherits the available tools except tools reserved for main. An empty array permits no tools (except a requested schema's `reply`).
Use `list` to see direct tool and namespace selectors. Selecting a direct tool
or namespace also grants codemode and messaging when codemode is available. Use
`"codemode"` alone to allow scripts and messaging without other tools. Unscoped
script-only and deferred tools are available only under inheritance; they are
not individual selectors.

The status line shows running, failed and inactive counts. `/subagents` lets
you message, stop, archive or restore a helper. `stop` from a script is quiet;
Stop from the menu sends one report to each sender whose questions had been
taken and were interrupted. Neither kind of stop hides an answer, failure or provider
abort that had already been recorded. Archived names can be reused, and a
helper cannot be restored while another active helper holds its name. A name
selects the active helper or, if none is active, the archived helper that held
that name most recently. Restoring counts as holding the name again. The menu
selects a conversation, even when names match, but archived helpers with the
same name and model look the same in it. It needs Pi's terminal interface.
Message sends your text as main, so main gets the answer as well.
If a helper archives while its Message box is open, sending restores it or
shows why it cannot be restored. Restore on its own does not start a run.

`/reload` keeps active helpers. Quitting or switching sessions stops them.
If a reload removes this extension or it fails to load, switching sessions
can't stop its helpers: they finish their current work, and normally stop
when you quit Pi, but a stuck one can keep running. Their reports wait until you open that session with the extension loaded.
Reopening shows undelivered answers and reports interrupted non-waited questions
without restarting them. An unread question is interrupted too, unless a Stop was holding it. Use `send`
to continue held work. A fork of the parent
session does not own its subagents. Child transcripts are ordinary Pi sessions
in `subagents/` beside the parent session file. Old `@gotgenes/pi-subagents`
records are not migrated.

## Limits

- Messages sent to a running helper currently skip other extensions' `input`
  handlers. The first task of a run still goes through them. Messages already
  queued when the helper prepares to start are included in its first model
  request after the first task. If a helper cannot start, or exits before
  accepting this batch, the first task fails and its sender is told why. Other
  unread questions start the next run, or get an error if a `once` helper
  archives.
- While `pi-retry` waits, the helper still counts as running and keeps its
  process. A usage-limit reset can be up to 24 hours away, plus the rounding
  and jitter before retrying. Scripts using `wait` or `once` can wait that
  long too. A stopped run does not retry. For a held request, the script keeps
  waiting until new input lets the helper answer, an explicit Archive
  withdraws the request, the script is cancelled, or the parent closes. A
  helper archiving itself does not withdraw held requests.
- Only `pi-retry` waits are recognised. If another extension retries after
  Pi settles, the helper's run ends as failed.
- Quitting Pi cancels waiting scripts. A question
  asked with `wait` never becomes a report: if its script has gone, a held one
  is still read when the helper next runs, but nobody is told the answer. Use
  `answer` to see it. Questions that get the same successful answer
  share one report per sender. Failures are reported per question. A question
  asked with `wait` doesn't replace a report: if you ask both a waited and a
  non-waited question, you get the answer both ways, because the script may
  have ended before the answer reached it. If the helper answers first and is
  then asked to provide JSON, receiving the JSON does not suppress a report
  of the earlier answer. A held `once` task still archives the helper
  after it finishes. If a `once` task ends and archives its helper, questions
  it did not read or hold get an error instead of disappearing: waited
  questions return the error to a live caller, and other questions get a report.
- If Pi cannot check its lock on the session at the moment you press Escape, it
  shows the error, and a waiting answer can arrive about a second later and
  start a turn.
- If another extension is still working when main finishes, Pi holds back the
  turn a report asks for. That turn starts once the extension is done, even if
  you pressed Escape. If Pi drops the turn, for example because something else
  it held back failed, that report, and any other report that would wake an idle
  main, wait until you reopen the session. `/reload` doesn't help, because Pi
  may still be holding the turn.
- A report asks for a turn once while the session is open, even after `/reload`.
  If Pi can't start that turn, or can't save the report to main's transcript, Pi
  shows its error and the report waits. It is offered again with main's next
  completed turn, with a newer report, or when you reopen the session.
- Helpers don't join `pi-peers`. A separate Pi started from a helper's shell
  can join as usual.
- Only one Pi can use a session's helpers at a time. If the owner crashes, wait
  about 10 seconds before reopening. If another Pi takes over while the first is
  suspended, the first stops its helpers when it notices and asks you to run
  `/reload`. A report's turn it had already requested can still run. Both Pis
  can then answer the same report on separate branches of the session, and act
  in the same folder. Reopening shows the branch written last; use `/tree` to
  find the other. To avoid this, close the first Pi before continuing elsewhere.
  Changes made by hand to the saved state file while Pi is open are overwritten.
- A run can be reported as interrupted if Pi crashes just after the helper
  answers. The answer is still in the helper's session. A failure the
  helper did not record is also reported as interrupted if Pi closes before saving it. If the transcript is
  missing or replaced by an unrelated conversation when the ending is saved,
  settlement uses the process outcome. Putting the original transcript back
  after that can cause a message the run already took to be delivered again.
- Stop holds unread messages that were already waiting when you requested it,
  including a first task the helper had not begun. If the helper was already
  shutting down because of its own failure, Stop does not replace that failure:
  the first task gets it. Held work is read first
  when another message wakes the helper, even after reopening the parent. A
  question sent while Stop is still settling can start the next run, or get
  an error if the one-time helper archives before it reads that question.
  Archive withdraws unread questions but does not discard incoming reports.
  A saved Archive holds unread reports immediately, even during shutdown. Reports
  arriving while archived and reports still outstanding on reopening are also
  held. Only a run adds them to the helper's transcript. Restore alone does not
  release them. The next question, or a new report to an active helper, wakes
  the helper and it reads held messages first. If a run fails without taking
  its first report, unread reports outstanding at exit are held. The
  oldest untaken, non-withdrawn question outstanding at exit, if any, gets that
  failure. A later arrival can wake an active helper, with the held work first.
  A later Stop can still cover it, and Archive still holds reports. On reopening,
  untaken questions follow the interruption rule instead.
  If Pi cannot continue a missing or unrelated transcript, it warns once for
  that sequence of failures. Restore the correct transcript and send another
  message to deliver retained reports.
- A helper that doesn't respond takes about 3 seconds to stop. A process an
  extension starts and detaches can outlive the helper. A known failure to
  clean up the helper's commands is reported as an error.
- A stuck helper can survive a parent crash. End it before you reopen the
  session.
- A run's full provider error goes to the questions it failed: each live
  waiting caller gets its error inline, and each non-waited question gets a
  report. Cancelled or vanished waiters don't get a report for their question.
- A helper started with a `schema` keeps its `reply` tool on later runs. A later
  `send` returns only its closing text; use `answer` to see the JSON.
- Two helpers can wait for each other indefinitely. Waiting for yourself or
  for main is refused, but mutual waits do not time out. Archive either helper
  to give the other an error, or stop one and send it a new message so it can
  read and answer the held question. Stop alone holds the question.
- Starting hundreds of helpers at once can exceed the 10-second start limit. Each
  one that does is reported as a failure.
  Startup waits for Pi to finish an in-progress compaction.
- If saving a running helper's model update fails, Pi stops the helper, but
  the helper may already have sent a request to the new model.
- If creating a helper fails or is cancelled, or Pi crashes during creation, an unused session
  file can be left
  in `subagents/`. Pi does not delete it.

This package uses Roam's `pi__subagents__tools__*` naming for codemode parity.
