use super::{Answer, Full, Replies};
use crate::transport::transport_properties::{reach, support};
use hegel::{TestCase, generators as gs};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::time::Instant;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct Exchange(u8, u8, u8, u16);

impl Exchange {
    fn fields(self) -> (Value, Value, &'static str, String) {
        let Self(local, remote, scope, id) = self;
        (
            json!({"machineId":"alpha","sessionId":"local","runtimeNonce":format!("{local:032x}")}),
            json!({"machineId":"beta","sessionId":"remote","runtimeNonce":format!("{remote:032x}")}),
            ["team", "other"][usize::from(scope)],
            format!("{id:032x}"),
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Sent {
    Kept,
    RolledBack,
}

struct Window {
    table: Replies,
    epoch: Instant,
    elapsed: u64,
    grants: BTreeMap<Exchange, (u64, Vec<Answer>)>,
}

impl Window {
    fn new() -> Self {
        Self {
            table: Replies::default(),
            epoch: Instant::now(),
            elapsed: 0,
            grants: BTreeMap::new(),
        }
    }

    fn record(&mut self, key: Exchange, then: Sent) {
        let (local, remote, scope, id) = key.fields();
        let fresh = self
            .grants
            .get(&key)
            .is_none_or(|(until, _)| self.elapsed >= *until);
        let result = self.table.sent(
            &local,
            &remote,
            scope,
            &id,
            self.epoch + Duration::from_secs(self.elapsed),
        );
        assert_eq!(result, Ok(fresh), "record {key:?} at {}s", self.elapsed);
        if fresh && then == Sent::RolledBack {
            self.table.unsent(&local, &remote, scope, &id);
            self.grants.remove(&key);
        } else if fresh {
            self.grants.insert(key, (self.elapsed + 600, Vec::new()));
        }
        assert_eq!(self.table.len(), self.grants.len());
    }

    fn answer(&mut self, key: Exchange, kind: Answer) {
        let (local, remote, scope, id) = key.fields();
        if self
            .grants
            .get(&key)
            .is_some_and(|(until, _)| self.elapsed >= *until)
        {
            self.grants.remove(&key);
        }
        let expected = self.grants.get_mut(&key).is_some_and(|(_, history)| {
            let allowed =
                !history.contains(&Answer::Reply) && (kind == Answer::Reply || history.len() < 8);
            if allowed {
                history.push(kind);
            }
            allowed
        });
        let actual = self.table.answer(
            &remote,
            &local,
            scope,
            &id,
            kind,
            self.epoch + Duration::from_secs(self.elapsed),
        );
        assert_eq!(
            actual, expected,
            "{kind:?} for {key:?} at {}s",
            self.elapsed
        );
        assert_eq!(self.table.len(), self.grants.len());
    }
}

fn exercise_window(window: &mut Window, key: Exchange, retry_at: u64, hit: &dyn Fn(&'static str)) {
    let other_runtime = Exchange(key.0, key.1 ^ 1, key.2, key.3);
    let other_scope = Exchange(key.0, key.1, key.2 ^ 1, key.3);
    window.record(key, Sent::Kept);
    window.record(other_runtime, Sent::Kept);
    window.record(other_scope, Sent::RolledBack);
    window.answer(other_scope, Answer::Reply);
    hit("rollback-new-key");
    for _ in 0..8 {
        window.answer(key, Answer::Update);
    }
    window.elapsed = retry_at;
    window.record(key, Sent::Kept);
    window.answer(key, Answer::Update);
    window.answer(key, Answer::Reply);
    hit("reply-after-eight-updates");
    window.record(key, Sent::RolledBack);
    window.answer(key, Answer::Reply);
    hit("duplicate-sent-after-reply-stays-closed");
    window.record(other_runtime, Sent::Kept);
    window.answer(other_runtime, Answer::Update);
    hit("different-runtime-same-id");
    window.elapsed = 600;
    window.answer(other_runtime, Answer::Reply);
    hit("expired-at-600");
}

fn replace_one_expired_grant(epoch: Instant, key: Exchange) {
    let (local, remote, scope, id) = key.fields();
    let mut table = Replies::default();
    assert_eq!(table.sent(&local, &remote, scope, &id, epoch), Ok(true));
    let second = epoch + Duration::from_secs(1);
    for n in 0..4095 {
        assert_eq!(
            table.sent(&local, &remote, scope, &format!("{n:032x}"), second),
            Ok(true)
        );
    }
    let new = "00000000000000000000000000010000";
    let edge = epoch + Duration::from_secs(600);
    assert_eq!(
        table.sent(&local, &remote, scope, new, edge - Duration::from_secs(1)),
        Err(Full)
    );
    assert_eq!(table.sent(&local, &remote, scope, new, edge), Ok(true));
    assert_eq!(table.len(), 4096, "only the expired grant makes room");
    assert_eq!(table.sent(&local, &remote, scope, &id, edge), Err(Full));
    assert!(table.answer(
        &remote,
        &local,
        scope,
        "00000000000000000000000000000000",
        Answer::Reply,
        edge
    ));
}

fn reply_case(tc: &TestCase, hit: &dyn Fn(&'static str)) {
    let key = Exchange(
        tc.draw(gs::integers::<u8>()),
        tc.draw(gs::integers::<u8>()),
        tc.draw(gs::integers::<u8>().max_value(1)),
        tc.draw(gs::integers::<u16>().min_value(4096)),
    );
    let retry_at = tc.draw(gs::integers::<u64>().min_value(1).max_value(599));
    tc.note(&format!("exchange {key:?}, repeated at {retry_at}s"));
    let mut window = Window::new();
    exercise_window(&mut window, key, retry_at, hit);
    if tc.draw(gs::integers::<u8>().max_value(31)) == 0 {
        replace_one_expired_grant(window.epoch, key);
        hit("replace-expired-at-cap");
    }
    for _ in 0..tc.draw(gs::integers::<u8>().max_value(30)) {
        let variant = tc.draw(gs::integers::<u8>().max_value(3));
        let key = Exchange(key.0, key.1 ^ (variant & 1), key.2 ^ (variant >> 1), key.3);
        let step = tc.draw(gs::integers::<u8>().max_value(4));
        tc.note(&format!("step {step} on {key:?} at {}s", window.elapsed));
        match step {
            0 => window.record(key, Sent::Kept),
            1 => window.record(key, Sent::RolledBack),
            2 => window.answer(key, Answer::Update),
            3 => window.answer(key, Answer::Reply),
            _ => window.elapsed += tc.draw(gs::sampled_from(vec![1, 599, 600, 601])),
        }
    }
}

#[test]
fn reply_grants_follow_each_exchange_from_first_send_to_expiry() {
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "reply-after-eight-updates",
            "expired-at-600",
            "duplicate-sent-after-reply-stays-closed",
            "different-runtime-same-id",
            "rollback-new-key",
            "replace-expired-at-cap",
        ],
        reply_case,
    );
}
