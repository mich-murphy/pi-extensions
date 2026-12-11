//! Coalesced structured operator events on stderr, without payloads, paths or credentials.
use std::collections::HashMap;
use std::io::Write;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tokio::time::Instant;

/// At most one line per event key in this window; the rest are counted and reported later.
pub(crate) const WINDOW: Duration = Duration::from_secs(30);

#[derive(Debug, Default)]
pub(crate) struct Events {
    last: HashMap<String, (Instant, u64)>,
}
impl Events {
    /// Returns the timestamped line to write, or `None` when it is coalesced into a later one.
    ///
    /// # Panics
    ///
    /// In debug builds, panics if the event supplies `ts`, which is reserved for the logger.
    /// Release builds overwrite a supplied `ts`.
    pub(crate) fn record(
        &mut self,
        key: &str,
        mut event: Value,
        now: Instant,
        wall_time: SystemTime,
    ) -> Option<Value> {
        debug_assert!(event.get("ts").is_none(), "ts is reserved for the logger");
        let previous = self.last.get(key).copied();
        if let Some((at, suppressed)) = previous
            && now.saturating_duration_since(at) < WINDOW
        {
            self.last
                .insert(key.to_owned(), (at, suppressed.saturating_add(1)));
            return None;
        }
        let suppressed = previous.map_or(0, |(_, suppressed)| suppressed);
        self.last.insert(key.to_owned(), (now, 0));
        if suppressed > 0 {
            event["suppressed"] = Value::from(suppressed);
        }
        let millis = wall_time
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        event["ts"] = Value::from(u64::try_from(millis).unwrap_or(u64::MAX));
        Some(event)
    }

    /// Writes a coalesced operator event to stderr with the current wall-clock timestamp.
    pub(crate) fn emit(&mut self, key: &str, event: Value) {
        if let Some(event) = self.record(key, event, Instant::now(), SystemTime::now())
            && let Ok(mut line) = serde_json::to_vec(&event)
        {
            line.push(b'\n');
            let _ = std::io::stderr().write_all(&line);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Ensures wall-clock adjustments neither extend nor shorten the monotonic window.
    #[test]
    fn repeated_events_are_coalesced_and_counted() {
        let mut events = Events::default();
        let start = Instant::now();
        let wall_start = UNIX_EPOCH + Duration::from_millis(1_234_567);
        let first = events.record(
            "overloaded:buffers",
            json!({"event":"overloaded"}),
            start,
            wall_start,
        );
        assert_eq!(first, Some(json!({"event":"overloaded","ts":1_234_567})));
        for offset in 1..=100 {
            let line = events.record(
                "overloaded:buffers",
                json!({"event":"overloaded"}),
                start + Duration::from_millis(offset),
                wall_start + WINDOW,
            );
            assert_eq!(
                line, None,
                "a flood inside the monotonic window writes nothing"
            );
        }
        assert!(
            events
                .record(
                    "forward_timeout",
                    json!({"event":"forward_timeout"}),
                    start,
                    wall_start,
                )
                .is_some(),
            "other keys are independent"
        );
        let later = events.record(
            "overloaded:buffers",
            json!({"event":"overloaded"}),
            start + WINDOW,
            wall_start - Duration::from_millis(1),
        );
        assert_eq!(
            later,
            Some(json!({"event":"overloaded","suppressed":100,"ts":1_234_566}))
        );
    }

    /// Ensures even a null timestamp from an event producer is rejected.
    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "ts is reserved for the logger")]
    fn timestamp_is_reserved() {
        Events::default().record(
            "forward_timeout",
            json!({"event":"forward_timeout","ts":null}),
            Instant::now(),
            UNIX_EPOCH,
        );
    }

    /// Checks that release builds replace a timestamp supplied by a producer.
    #[test]
    #[cfg(not(debug_assertions))]
    fn release_logger_overwrites_a_supplied_timestamp() {
        assert_eq!(
            Events::default().record(
                "forward_timeout",
                json!({"event":"forward_timeout","ts":null}),
                Instant::now(),
                UNIX_EPOCH,
            ),
            Some(json!({"event":"forward_timeout","ts":0}))
        );
    }
}
