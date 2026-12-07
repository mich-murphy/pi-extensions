# Retry feature map

Sources: `packages/pi-retry/README.md`, `retry.ts`, and Pi's extension lifecycle.

| Feature | Journey | Required evidence |
| --- | --- | --- |
| Scheduling | `resume` | Warning and waiting widget before reset |
| Continuation | `resume`, real 60-second interval | Second request after reset, marker, and canned reply |
| Context | `resume` request 2 | Original task present. Failed attempt and marker absent. |
| On and off | `off`: off, on, limit, off | Notices, wait removed, no request after the interval |
| Prompt cancels | `prompt` | Cancel notice, replacement reply, exactly two requests |
| Extension work cancels | `extensionwork`, `extensionuser` | Replacement reply, no third request |
| Session or runtime replaced | `new`, `reload` | No stale request or widget after the interval |
| No schedule | `plain`, `error`, `success`, `missing`, `invalid`, `nan`, `past`, `far`, `mismatch`, `date` | No exception, widget, or extra request after the interval |
| Transient retry | `transient` | "Provider error" warning, widget, second request at least 59 seconds later without the failed attempt or marker |
| Stopped run isn't retried | `aborted`, with Esc during the pending reply | `Operation aborted`, no widget, one request |
| Print | `print` | ISO reset on stderr, failure exit, one request |
| JSON | `json` | Valid JSONL with an `entry_appended` reset entry, one request |
| Cleanup | Every run | Server stopped, owned PIDs exited, scratch removed |

A pass proves no live provider behaviour. Unit tests cover the combinations the journeys skip.
