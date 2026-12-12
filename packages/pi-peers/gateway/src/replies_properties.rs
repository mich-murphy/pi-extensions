use super::{Answer, AnswerOutcome, Full, MAX_UPDATES, Replies};
use crate::transport::transport_properties::{reach, support};
use hegel::{TestCase, generators as gs};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use tokio::time::Instant;

const DEFAULT_WINDOW_SECONDS: u64 = 7200;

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
            self.grants
                .insert(key, (self.elapsed + DEFAULT_WINDOW_SECONDS, Vec::new()));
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
    window.elapsed = DEFAULT_WINDOW_SECONDS;
    window.answer(other_runtime, Answer::Reply);
    hit("expired-at-window");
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
    let edge = epoch + Duration::from_secs(DEFAULT_WINDOW_SECONDS);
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
    let retry_at = tc.draw(
        gs::integers::<u64>()
            .min_value(1)
            .max_value(DEFAULT_WINDOW_SECONDS - 1),
    );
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
            _ => {
                window.elapsed += tc.draw(gs::sampled_from(vec![
                    1,
                    DEFAULT_WINDOW_SECONDS - 1,
                    DEFAULT_WINDOW_SECONDS,
                    DEFAULT_WINDOW_SECONDS + 1,
                ]));
            }
        }
    }
}

#[test]
fn reply_grants_follow_each_exchange_from_first_send_to_expiry() {
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "reply-after-eight-updates",
            "expired-at-window",
            "duplicate-sent-after-reply-stays-closed",
            "different-runtime-same-id",
            "rollback-new-key",
            "replace-expired-at-cap",
        ],
        reply_case,
    );
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ReplySlot {
    Open,
    Pending(u32),
    Closed,
}

#[derive(Default)]
struct BudgetModel {
    spent_updates: usize,
    pending_updates: BTreeSet<u32>,
    reply: Option<ReplySlot>,
}

impl BudgetModel {
    fn can_authorize(&self, answer: Answer) -> bool {
        match (self.reply, answer) {
            (Some(ReplySlot::Open), Answer::Reply) => true,
            (Some(ReplySlot::Open), Answer::Update) => {
                self.spent_updates + self.pending_updates.len() < usize::from(MAX_UPDATES)
            }
            _ => false,
        }
    }
}

fn budget_request(local: &Value, remote: &Value, scope: &str, id: &str, kind: &str) -> Value {
    json!({
        "from": remote,
        "to": local,
        "scopeId": scope,
        "message": {"id": id, "kind": kind, "replyTo": {"messageId": id}},
    })
}

struct SettlementHarness<'a> {
    table: Replies,
    model: BudgetModel,
    scope: &'a str,
    now: Instant,
    update: Value,
    reply: Value,
    next_rid: u32,
}

impl SettlementHarness<'_> {
    fn new(key: Exchange) -> Self {
        let (local, remote, scope, id) = key.fields();
        let now = Instant::now();
        let mut table = Replies::default();
        assert_eq!(table.sent(&local, &remote, scope, &id, now), Ok(true));
        Self {
            table,
            model: BudgetModel {
                reply: Some(ReplySlot::Open),
                ..BudgetModel::default()
            },
            scope,
            now,
            update: budget_request(&local, &remote, scope, &id, "update"),
            reply: budget_request(&local, &remote, scope, &id, "reply"),
            next_rid: 1,
        }
    }

    fn step(&mut self, tc: &TestCase, hit: &dyn Fn(&'static str)) {
        match tc.draw(gs::integers::<u8>().max_value(9)) {
            0 => {
                let expected = self.model.can_authorize(Answer::Update);
                let actual = self
                    .table
                    .authorize_answer(&self.update, self.scope, Answer::Update, self.now)
                    .is_ok();
                assert_eq!(actual, expected, "pre-queue update check");
                if actual {
                    hit("refused-before-queue");
                }
            }
            1..=4 => self.try_reserve_update(hit),
            5 | 6 if !self.model.pending_updates.is_empty() => self.settle_pending_update(tc, hit),
            7 => {
                let outcome = draw_outcome(tc);
                self.table
                    .settle_answer(&self.update, "stale-update", outcome);
                hit("stale-update-rid-ignored");
            }
            8 if self.model.reply == Some(ReplySlot::Open) => self.try_reserve_reply(),
            8 => self.settle_pending_reply(tc, hit),
            _ => {
                assert_eq!(
                    self.table
                        .authorize_answer(&self.update, self.scope, Answer::Update, self.now)
                        .is_ok(),
                    self.model.can_authorize(Answer::Update)
                );
                assert_eq!(
                    self.table
                        .authorize_answer(&self.reply, self.scope, Answer::Reply, self.now)
                        .is_ok(),
                    self.model.can_authorize(Answer::Reply)
                );
            }
        }
    }

    fn try_reserve_update(&mut self, hit: &dyn Fn(&'static str)) {
        let expected = self.model.can_authorize(Answer::Update);
        let actual = self
            .table
            .authorize_answer(&self.update, self.scope, Answer::Update, self.now)
            .is_ok();
        assert_eq!(actual, expected, "queued update check");
        if actual {
            let rid = self.next_rid;
            self.next_rid += 1;
            self.table.reserve_answer(&self.update, &format!("u{rid}"));
            self.model.pending_updates.insert(rid);
        } else if self.model.reply == Some(ReplySlot::Open)
            && self.model.spent_updates + self.model.pending_updates.len()
                == usize::from(MAX_UPDATES)
        {
            hit("cap-blocks-ninth");
        }
    }

    fn settle_pending_update(&mut self, tc: &TestCase, hit: &dyn Fn(&'static str)) {
        let pending: Vec<u32> = self.model.pending_updates.iter().copied().collect();
        let rid = tc.draw(gs::sampled_from(pending));
        let outcome = draw_outcome(tc);
        match outcome {
            AnswerOutcome::Refused => hit("refused-after-queue"),
            AnswerOutcome::Unknown => hit("unknown-spends-update"),
            AnswerOutcome::Admitted => {}
        }
        self.table
            .settle_answer(&self.update, &format!("u{rid}"), outcome);
        self.model.pending_updates.remove(&rid);
        if !matches!(outcome, AnswerOutcome::Refused) {
            self.model.spent_updates += 1;
        }
    }

    fn try_reserve_reply(&mut self) {
        let expected = self.model.can_authorize(Answer::Reply);
        let actual = self
            .table
            .authorize_answer(&self.reply, self.scope, Answer::Reply, self.now)
            .is_ok();
        assert_eq!(actual, expected, "reply check");
        if actual {
            let rid = self.next_rid;
            self.next_rid += 1;
            self.table.reserve_answer(&self.reply, &format!("r{rid}"));
            self.model.reply = Some(ReplySlot::Pending(rid));
        }
    }

    fn settle_pending_reply(&mut self, tc: &TestCase, hit: &dyn Fn(&'static str)) {
        let Some(ReplySlot::Pending(rid)) = self.model.reply else {
            return;
        };
        let outcome = draw_outcome(tc);
        if matches!(outcome, AnswerOutcome::Refused)
            && (self.model.spent_updates > 0 || !self.model.pending_updates.is_empty())
        {
            hit("reply-reopens-with-updates");
        }
        self.table
            .settle_answer(&self.reply, &format!("r{rid}"), outcome);
        self.model.reply = Some(match outcome {
            AnswerOutcome::Refused => ReplySlot::Open,
            AnswerOutcome::Admitted | AnswerOutcome::Unknown => ReplySlot::Closed,
        });
    }
}

fn draw_outcome(tc: &TestCase) -> AnswerOutcome {
    match tc.draw(gs::integers::<u8>().max_value(2)) {
        0 => AnswerOutcome::Refused,
        1 => AnswerOutcome::Admitted,
        _ => AnswerOutcome::Unknown,
    }
}

fn settlement_case(tc: &TestCase, hit: &dyn Fn(&'static str)) {
    let key = Exchange(
        tc.draw(gs::integers::<u8>()),
        tc.draw(gs::integers::<u8>()),
        tc.draw(gs::integers::<u8>().max_value(1)),
        tc.draw(gs::integers::<u16>().min_value(4096)),
    );
    let mut harness = SettlementHarness::new(key);
    let steps = tc.draw(gs::integers::<usize>().min_value(16).max_value(64));
    for _ in 0..steps {
        harness.step(tc, hit);
    }
}

#[test]
fn update_reservations_and_settlements_enforce_the_eight_update_cap() {
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "refused-before-queue",
            "refused-after-queue",
            "unknown-spends-update",
            "cap-blocks-ninth",
            "stale-update-rid-ignored",
            "reply-reopens-with-updates",
        ],
        settlement_case,
    );
}
