use super::*;
use hegel::{TestCase, generators as gs};
use std::collections::BTreeMap;
use std::os::unix::fs::DirBuilderExt as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::transport::transport_properties::{reach, support};

const LOCAL: ConnectionId = ConnectionId(1);
const LINK: ConnectionId = ConnectionId(2);
const WATCH: u64 = 3;
const IMPORT: u64 = 4;

fn rid(n: u64) -> String {
    format!("{n:032x}")
}

fn peer(machine: &str, n: u64) -> Value {
    json!({"machineId":machine,"sessionId":format!("session-{n}"),"runtimeNonce":rid(n)})
}

fn descriptor(machine: &str, n: u64, label: &str) -> Value {
    json!({"peer":peer(machine,n),"label":label,"scopeIds":["team","other"]})
}

fn fixture_remote(caps: &Value) -> Remote {
    Remote {
        roster: Vec::new(),
        snapshot_rid: rid(IMPORT),
        established: false,
        last_progress: Instant::now(),
        ping: None,
        scopes: vec!["team".into(), "other".into()],
        peer: crate::tailscale::tests_support::peer("beta", caps),
        refresh: Refresh::new(Instant::now(), crate::remote::DEFAULT_REFRESH_EVERY),
        replies: crate::replies::Replies::default(),
        refs: crate::intern::Refs::default(),
        listening: true,
    }
}

struct Fixture {
    daemon: Daemon,
    outputs: BTreeMap<u64, mpsc::Receiver<Output>>,
    _tasks: JoinSet<()>,
    _directory: RemoteDirectory,
}

struct RemoteDirectory(PathBuf);

impl Drop for RemoteDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fixture_directory() -> RemoteDirectory {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let root = std::fs::canonicalize("/tmp").expect("canonical temp directory");
    let path = root.join(format!(
        "pi-remote-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&path)
        .expect("private remote fixture directory");
    RemoteDirectory(path)
}

impl Fixture {
    fn new(caps: &Value) -> Self {
        let directory = fixture_directory();
        let config = json!({"machineId":"alpha","socketPath":directory.0.join("s"),"scopeIds":["team","other"],
            "policies":[{"machineId":"alpha","scopeId":"team","permissions":["discover","push"]},
                {"machineId":"alpha","scopeId":"other","permissions":["discover","push"]}]});
        let mut daemon =
            Daemon::bind(Config::parse(config.to_string().as_bytes()).expect("config"))
                .expect("isolated socket");
        let mut tasks = JoinSet::new();
        let mut outputs = BTreeMap::new();
        for (id, kind) in [
            (LOCAL, ConnectionKind::Local),
            (LINK, ConnectionKind::Remote),
        ] {
            let (output, receiver) = mpsc::channel(256);
            daemon
                .buffers
                .open(id, kind)
                .expect("register fixture generation");
            daemon.clients.insert(
                id,
                Client {
                    output,
                    abort: tasks.spawn(std::future::pending()),
                    source: SourceEpoch::new(),
                    descriptor: None,
                    watch: None,
                    remote: (id == LINK).then(|| fixture_remote(caps)),
                    link_events: None,
                    closing: false,
                    failed: false,
                },
            );
            outputs.insert(id.0, receiver);
        }
        daemon.next_generation = LINK.0 + 1;
        let mut fixture = Self {
            daemon,
            outputs,
            _tasks: tasks,
            _directory: directory,
        };
        fixture.input(
            LOCAL,
            &json!({"v":2,"op":"register","rid":rid(1),"sessionId":"session-1",
            "runtimeNonce":rid(1),"scopeIds":["team","other"],"label":"local"}),
        );
        assert_eq!(
            fixture.next(LOCAL)["outcome"]["value"]["peer"],
            peer("alpha", 1)
        );
        fixture
    }

    fn input(&mut self, id: ConnectionId, value: &Value) {
        let bytes = value.to_string().into_bytes();
        let role = if id == LINK {
            Role::RemoteLink
        } else {
            Role::LocalClient
        };
        wire::decode_body(&bytes, role).expect("structurally valid test frame");
        let charge = self
            .daemon
            .buffers
            .reserve(id, BufferClass::Data, bytes.len())
            .expect("frame charge");
        self.daemon.event(Event::Frame { id, bytes, charge });
    }

    fn pop(&mut self, id: ConnectionId) -> Option<Value> {
        let queue = self
            .outputs
            .get_mut(&id.0)
            .expect("output for fixture connection");
        let role = if id == LINK {
            Role::RemoteLink
        } else {
            Role::AdapterDelivery
        };
        queue
            .try_recv()
            .ok()
            .map(|output| wire::decode_frame(&output.bytes, role).expect("valid output"))
    }

    fn next(&mut self, id: ConnectionId) -> Value {
        self.pop(id).expect("next queued frame")
    }

    fn remote(&self) -> &Remote {
        self.daemon.clients[&LINK]
            .remote
            .as_ref()
            .expect("linked fixture")
    }

    fn failed(&self) -> bool {
        self.daemon.clients[&LINK].failed
    }

    fn audited(&mut self, reason: &str) -> bool {
        self.daemon
            .events
            .record(
                &format!("link_failed:{reason}"),
                json!({}),
                Instant::now(),
                std::time::UNIX_EPOCH,
            )
            .is_none()
    }

    fn discover(&mut self, id: ConnectionId, call: u64, scopes: &[&str]) -> Vec<Value> {
        self.input(
            id,
            &json!({"v":2,"op":"discover","rid":rid(call),"scopeIds":scopes,"watch":true}),
        );
        let snapshot = self.next(id);
        assert_eq!(snapshot["rid"], rid(call));
        assert_eq!(snapshot["outcome"]["tag"], "ok");
        snapshot["outcome"]["value"]["peers"]
            .as_array()
            .expect("snapshot peers")
            .clone()
    }
}

fn snapshot(call: u64, descriptors: &[Value]) -> Value {
    json!({"v":2,"op":"result","rid":rid(call),"forOp":"discover","outcome":{"tag":"ok",
        "value":{"watching":true,"peers":descriptors}}})
}

fn event(call: u64, tag: &str, payload: &Value) -> Value {
    json!({"v":2,"op":"roster.event","rid":rid(call),"event":{"tag":tag,"peer":payload}})
}

fn request(from: &Value, to: &Value, scope: &str, call: u64) -> Value {
    json!({"v":2,"op":"send","rid":rid(call),"from":from,"to":to,"scopeId":scope,"budgetMs":15000,
        "message":{"id":rid(call),"kind":"request","content":"body","format":"text"}})
}

fn check_remote_delivery(fixture: &mut Fixture, frame: &Value, from: &Value, to: &Value) {
    fixture.input(LINK, frame);
    let delivery = fixture.next(LOCAL);
    assert_eq!(delivery["op"], "deliver");
    assert_eq!(delivery["from"], *from);
    assert_eq!(delivery["to"], *to);
    assert_eq!(delivery["message"], frame["message"]);
    assert!(!fixture.failed());
}

fn machine_binding_case(tc: &TestCase, hit: &dyn Fn(&'static str)) {
    let n = tc.draw(gs::integers::<u64>().min_value(5));
    let mode = tc.draw(gs::sampled_from(vec![
        "full",
        "compressed",
        "foreign-send",
        "foreign-snapshot",
        "foreign-upsert",
        "foreign-remove",
    ]));
    let foreign = tc.draw(gs::sampled_from(vec!["alpha", "gamma", "beta-lookalike"]));
    let mut fixture = Fixture::new(&json!([{"scopes":["team"],"allow":["discover","push"]}]));
    let from = peer("beta", n);
    let to = peer("alpha", 1);
    let impostor = descriptor(foreign, n, "beta");
    tc.note(&format!("mode={mode}, foreign={foreign}, session={n}"));
    if mode == "foreign-snapshot" {
        fixture.input(
            LINK,
            &snapshot(IMPORT, &[descriptor("beta", n, "valid"), impostor]),
        );
        assert!(
            fixture.failed(),
            "foreign roster snapshot must close the link"
        );
        assert!(fixture.remote().roster.is_empty());
        assert!(
            fixture.audited("foreign-roster"),
            "foreign snapshot must be audited"
        );
    } else {
        let initial = if mode == "full" {
            vec![]
        } else {
            vec![descriptor("beta", n, foreign)]
        };
        fixture.input(LINK, &snapshot(IMPORT, &initial));
        assert!(fixture.remote().established);
        match mode {
            "full" => {
                check_remote_delivery(&mut fixture, &request(&from, &to, "team", 5), &from, &to);
            }
            "compressed" => {
                let exported = fixture.discover(LINK, 6, &["team"]);
                assert_eq!(exported[0]["peer"], to);
                check_remote_delivery(
                    &mut fixture,
                    &request(&json!(0), &json!(0), "team", 5),
                    &from,
                    &to,
                );
            }
            wrong => check_wrong_machine(&mut fixture, wrong, &impostor, &to),
        }
    }
    hit(mode);
}

fn check_wrong_machine(fixture: &mut Fixture, mode: &str, impostor: &Value, to: &Value) {
    let frame = match mode {
        "foreign-send" => request(&impostor["peer"], to, "team", 5),
        "foreign-upsert" => event(IMPORT, "upsert", impostor),
        "foreign-remove" => event(IMPORT, "remove", &impostor["peer"]),
        _ => unreachable!("fixture mode"),
    };
    fixture.input(LINK, &frame);
    assert!(fixture.failed(), "{mode} must close the link");
    let reason = if mode == "foreign-send" {
        "foreign-source"
    } else {
        "foreign-roster"
    };
    assert!(
        fixture.audited(reason),
        "{mode} must be audited as {reason}"
    );
    assert!(
        fixture.pop(LOCAL).is_none(),
        "must not reach local recipient"
    );
}

#[test]
fn sender_and_roster_machine_are_bound_to_the_authenticated_link() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .build()
        .expect("isolated runtime");
    let _entered = runtime.enter();
    reach::reach_run(
        support::property_settings(120, 12345),
        &[
            "full",
            "compressed",
            "foreign-send",
            "foreign-snapshot",
            "foreign-upsert",
            "foreign-remove",
        ],
        machine_binding_case,
    );
}

#[derive(Debug, Clone, Copy)]
enum Grant {
    TeamPush,
    OtherDiscover,
    BothReply,
    TeamDiscoverAndReply,
    OtherPush,
    Malformed,
    Unknown,
}

impl Grant {
    fn fixture(self) -> (Value, &'static [(&'static str, &'static str)]) {
        match self {
            Self::TeamPush => (
                json!({"scopes":["team"],"allow":["push"]}),
                &[("team", "push"), ("team", "reply")],
            ),
            Self::OtherDiscover => (
                json!({"scopes":["other"],"allow":["discover"]}),
                &[("other", "discover")],
            ),
            Self::BothReply => (
                json!({"scopes":["team","other"],"allow":["reply"]}),
                &[("team", "reply"), ("other", "reply")],
            ),
            Self::TeamDiscoverAndReply => (
                json!({"scopes":["team"],"allow":["discover","reply"]}),
                &[("team", "discover"), ("team", "reply")],
            ),
            Self::OtherPush => (
                json!({"scopes":["other"],"allow":["push"]}),
                &[("other", "push"), ("other", "reply")],
            ),
            Self::Malformed => (
                json!({"scopes":["team","other"],"allow":["discover","push",false]}),
                &[],
            ),
            Self::Unknown => (
                json!({"scopes":["team","other"],"allow":["Push","*","unknown"]}),
                &[],
            ),
        }
    }
}

fn check_forbidden(fixture: &mut Fixture, frame: &Value) {
    fixture.input(LINK, frame);
    assert_eq!(
        fixture.next(LINK)["outcome"],
        json!({"tag":"not_admitted","messageId":frame["message"]["id"],"code":"forbidden"})
    );
    assert!(fixture.pop(LOCAL).is_none());
    assert!(!fixture.failed());
}

fn record_local_request(fixture: &mut Fixture, to: &Value, scope: &str, call: u64) {
    let mut outbound = request(&peer("alpha", 1), to, scope, call);
    outbound
        .as_object_mut()
        .expect("fixture request")
        .remove("from");
    fixture.input(LOCAL, &outbound);
    let forwarded = fixture.next(LINK);
    assert_eq!(forwarded["op"], "send");
    assert_eq!(forwarded["message"]["id"], rid(call));
}

fn answer_for(from: &Value, to: &Value, scope: &str, call: u64, original: u64) -> Value {
    let mut answer = request(from, to, scope, call);
    answer["message"]["kind"] = json!("reply");
    answer["message"]["replyTo"] = json!({"sender":to,"messageId":rid(original)});
    answer
}

fn update_for(from: &Value, to: &Value, scope: &str, call: u64, original: u64) -> Value {
    let mut update = request(from, to, scope, call);
    update["message"]["kind"] = json!("update");
    update["message"]["replyTo"] = json!({"sender":to,"messageId":rid(original)});
    update
}

fn grant_case(tc: &TestCase, hit: &dyn Fn(&'static str)) {
    let draws = [
        Grant::TeamPush,
        Grant::OtherDiscover,
        Grant::BothReply,
        Grant::TeamDiscoverAndReply,
        Grant::OtherPush,
        Grant::Malformed,
        Grant::Unknown,
    ];
    let grants = tc.draw(gs::vecs(gs::sampled_from(draws.to_vec())).max_size(6));
    let (encoded, pairs): (Vec<_>, Vec<_>) = grants.into_iter().map(Grant::fixture).unzip();
    let allows = |scope, verb| pairs.iter().any(|pairs| pairs.contains(&(scope, verb)));
    let mut fixture = Fixture::new(&json!(encoded));
    let from = peer("beta", 1);
    let to = peer("alpha", 1);
    fixture.input(LINK, &snapshot(IMPORT, &[descriptor("beta", 1, "remote")]));
    tc.note(&format!("grants={encoded:?}"));

    let discovered: Vec<_> = ["team", "other"]
        .into_iter()
        .filter(|scope| allows(scope, "discover"))
        .collect();
    let expected = if discovered.is_empty() {
        vec![]
    } else {
        vec![json!({"peer":to,"label":"local","scopeIds":discovered})]
    };
    assert_eq!(fixture.discover(LINK, 6, &["team", "other"]), expected);
    if allows("team", "push")
        && !allows("team", "discover")
        && allows("other", "discover")
        && !allows("other", "push")
    {
        hit("separate-entries");
    }
    if encoded.iter().any(|entry| {
        entry["allow"]
            .as_array()
            .is_some_and(|verbs| verbs.contains(&json!(false)))
    }) && !discovered.is_empty()
    {
        hit("malformed-among-valid");
    }
    for (i, scope) in [(0, "team"), (1, "other")] {
        let frame = request(&from, &to, scope, 10 + i);
        if allows(scope, "push") {
            check_remote_delivery(&mut fixture, &frame, &from, &to);
        } else {
            check_forbidden(&mut fixture, &frame);
        }
        record_local_request(&mut fixture, &from, scope, 20 + i);
        let answer = answer_for(&from, &to, scope, 30 + i, 20 + i);
        if allows(scope, "reply") {
            if !allows(scope, "push") {
                hit("reply-without-push");
            }
            check_remote_delivery(&mut fixture, &answer, &from, &to);
        } else {
            check_forbidden(&mut fixture, &answer);
        }
        check_forbidden(&mut fixture, &request(&from, &from, scope, 40 + i));
        if allows(scope, "push") {
            hit("transit-with-push");
        }
    }
}

#[test]
fn capability_entries_independently_control_roster_exports_local_delivery_and_transit() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .build()
        .expect("isolated runtime");
    let _entered = runtime.enter();
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "separate-entries",
            "malformed-among-valid",
            "reply-without-push",
            "transit-with-push",
        ],
        grant_case,
    );
}

#[tokio::test]
async fn a_definitively_expired_answer_does_not_spend_the_reply_allowance() {
    let mut fixture = Fixture::new(&json!([{"scopes":["team"],"allow":["reply"]}]));
    let from = peer("beta", 1);
    let to = peer("alpha", 1);
    fixture.input(LINK, &snapshot(IMPORT, &[descriptor("beta", 1, "remote")]));
    record_local_request(&mut fixture, &from, "team", 6);
    let mut answer = answer_for(&from, &to, "team", 7, 6);
    answer["budgetMs"] = json!(500);
    fixture.input(LINK, &answer);
    assert_eq!(fixture.next(LINK)["outcome"]["code"], "expired");
    assert!(fixture.pop(LOCAL).is_none());
    answer["budgetMs"] = json!(15_000);
    fixture.input(LINK, &answer);
    if let Some(delivery) = fixture.pop(LOCAL) {
        assert_eq!(delivery["message"], answer["message"]);
    } else {
        assert_eq!(
            fixture.next(LINK)["outcome"],
            json!({"tag":"not_admitted","messageId":rid(7),"code":"forbidden"})
        );
        panic!("an expired answer spent the sole reply allowance without a forward");
    }
}

fn deliver_result(fixture: &mut Fixture, delivery: &Value, outcome: &Value) {
    fixture.input(
        LOCAL,
        &json!({"v":2,"op":"result","forOp":"deliver","rid":delivery["rid"],"outcome":outcome}),
    );
    assert_eq!(fixture.next(LINK)["outcome"], *outcome);
}

#[tokio::test(start_paused = true)]
async fn a_refused_reply_allows_a_replacement_but_a_pending_or_admitted_reply_does_not() {
    let mut fixture = Fixture::new(&json!([{"scopes":["team"],"allow":["reply"]}]));
    let from = peer("beta", 1);
    let to = peer("alpha", 1);
    fixture.input(LINK, &snapshot(IMPORT, &[descriptor("beta", 1, "remote")]));
    record_local_request(&mut fixture, &from, "team", 6);
    let first = answer_for(&from, &to, "team", 7, 6);
    let mut replacement = answer_for(&from, &to, "team", 8, 6);
    fixture.input(LINK, &first);
    let delivery = fixture.next(LOCAL);
    check_forbidden(&mut fixture, &replacement);
    deliver_result(
        &mut fixture,
        &delivery,
        &json!({"tag":"not_admitted","messageId":rid(7),"code":"overloaded","resource":"inbox"}),
    );

    fixture.input(LINK, &replacement);
    let delivery = fixture.next(LOCAL);
    deliver_result(
        &mut fixture,
        &delivery,
        &json!({"tag":"admitted","messageId":rid(8),"correlation":"verified","durable":false}),
    );
    replacement["rid"] = json!(rid(9));
    check_forbidden(&mut fixture, &replacement);
}

#[tokio::test]
async fn a_reply_that_could_not_be_queued_does_not_spend_the_reply_allowance() {
    let mut fixture = Fixture::new(&json!([{"scopes":["team"],"allow":["reply"]}]));
    let from = peer("beta", 1);
    let to = peer("alpha", 1);
    fixture.input(LINK, &snapshot(IMPORT, &[descriptor("beta", 1, "remote")]));
    record_local_request(&mut fixture, &from, "team", 6);
    let (closed, _) = mpsc::channel(1);
    let swap = |fixture: &mut Fixture, output| {
        let client = fixture.daemon.clients.get_mut(&LOCAL).expect("local");
        std::mem::replace(&mut client.output, output)
    };
    let open = swap(&mut fixture, closed);
    fixture.input(LINK, &answer_for(&from, &to, "team", 7, 6));
    assert_eq!(
        fixture.next(LINK)["outcome"],
        json!({"tag":"not_admitted","messageId":rid(7),"code":"overloaded","resource":"buffers"})
    );
    swap(&mut fixture, open);
    let replacement = answer_for(&from, &to, "team", 8, 6);
    fixture.input(LINK, &replacement);
    assert_eq!(fixture.next(LOCAL)["message"], replacement["message"]);
}

#[tokio::test(start_paused = true)]
async fn refused_updates_do_not_spend_the_update_allowance() {
    let mut fixture = Fixture::new(&json!([{"scopes":["team"],"allow":["reply"]}]));
    let from = peer("beta", 1);
    let to = peer("alpha", 1);
    fixture.input(LINK, &snapshot(IMPORT, &[descriptor("beta", 1, "remote")]));
    record_local_request(&mut fixture, &from, "team", 6);

    for call in 10..19 {
        let mut expired = update_for(&from, &to, "team", call, 6);
        expired["budgetMs"] = json!(500);
        fixture.input(LINK, &expired);
        assert_eq!(fixture.next(LINK)["outcome"]["code"], "expired");
        assert!(fixture.pop(LOCAL).is_none());
    }

    let mut deliveries = Vec::new();
    for call in 20..28 {
        let update = update_for(&from, &to, "team", call, 6);
        fixture.input(LINK, &update);
        deliveries.push((call, fixture.next(LOCAL)));
    }
    check_forbidden(&mut fixture, &update_for(&from, &to, "team", 28, 6));

    let (refused_call, refused_delivery) = deliveries.remove(0);
    deliver_result(
        &mut fixture,
        &refused_delivery,
        &json!({"tag":"not_admitted","messageId":rid(refused_call),"code":"overloaded","resource":"inbox"}),
    );
    let replacement = update_for(&from, &to, "team", 29, 6);
    fixture.input(LINK, &replacement);
    let replacement_delivery = fixture.next(LOCAL);
    assert_eq!(replacement_delivery["message"], replacement["message"]);
    deliveries.push((29, replacement_delivery));
    check_forbidden(&mut fixture, &update_for(&from, &to, "team", 30, 6));

    let (retired_call, retired_delivery) = deliveries.remove(0);
    fixture.daemon.retire(
        retired_delivery["rid"].as_str().expect("forward rid"),
        "unavailable",
    );
    assert_eq!(
        fixture.next(LINK)["outcome"],
        json!({"tag":"unknown","messageId":rid(retired_call),"code":"unavailable"})
    );
    for (call, delivery) in deliveries {
        deliver_result(
            &mut fixture,
            &delivery,
            &json!({"tag":"admitted","messageId":rid(call),"correlation":"verified","durable":false}),
        );
    }
    check_forbidden(&mut fixture, &update_for(&from, &to, "team", 31, 6));

    let final_reply = answer_for(&from, &to, "team", 32, 6);
    fixture.input(LINK, &final_reply);
    let reply_delivery = fixture.next(LOCAL);
    assert_eq!(reply_delivery["message"], final_reply["message"]);
}

fn indexed_peer(key: u64, revision: u64) -> Value {
    let mut descriptor = descriptor("beta", key, &format!("revision-{revision}"));
    descriptor["peer"]["sessionId"] = json!(format!("session-{}", key / 2));
    descriptor
}

fn assert_watch(fixture: &mut Fixture, tag: &str, descriptor: &Value) {
    let payload = if tag == "remove" {
        descriptor["peer"].clone()
    } else {
        let mut projected = descriptor.clone();
        projected["scopeIds"] = json!(["team"]);
        projected
    };
    assert_eq!(fixture.next(LOCAL), event(WATCH, tag, &payload));
}

fn assert_model(fixture: &mut Fixture, model: &BTreeMap<u64, Value>) {
    let remote = fixture.remote();
    assert_eq!(remote.roster.len(), model.len());
    for expected in model.values() {
        assert!(
            remote
                .roster
                .iter()
                .any(|(actual, _, _)| actual == expected),
            "missing {expected}"
        );
    }
    assert!(fixture.pop(LOCAL).is_none(), "no additional watch effects");
}

#[derive(Debug, Clone, Copy)]
enum Change {
    Upsert,
    Remove,
    StaleUpsert,
    StaleRemove,
}

fn apply_change(
    fixture: &mut Fixture,
    model: &mut BTreeMap<u64, Value>,
    change: Change,
    key: u64,
    revision: u64,
) -> bool {
    let descriptor = indexed_peer(key, revision);
    let call = match change {
        Change::Upsert | Change::Remove => IMPORT,
        _ => IMPORT + 1,
    };
    let (tag, payload) = match change {
        Change::Upsert | Change::StaleUpsert => ("upsert", &descriptor),
        Change::Remove | Change::StaleRemove => ("remove", &descriptor["peer"]),
    };
    fixture.input(LINK, &event(call, tag, payload));
    let overflow =
        call == IMPORT && tag == "upsert" && model.len() == 30 && !model.contains_key(&key);
    assert_eq!(
        fixture.failed(),
        overflow,
        "action={change:?}, key={key}, occupancy={}",
        model.len()
    );
    if call == IMPORT && !overflow {
        if let Some(prior) = model.remove(&key) {
            assert_watch(fixture, "remove", &prior);
        }
        if tag == "upsert" {
            assert_watch(fixture, "upsert", &descriptor);
            model.insert(key, descriptor);
        }
    }
    assert_model(fixture, model);
    !overflow
}

fn roster_case(tc: &TestCase, hit: &dyn Fn(&'static str)) {
    let initial = tc.draw(gs::sampled_from(vec![1, 3, 29, 30]));
    let duplicate = initial < 30 && tc.draw(gs::booleans());
    let shift = tc.draw(gs::integers::<u16>());
    let start = u64::from(shift) * 2;
    tc.note(&format!(
        "initial={initial}, start={start}, duplicate={duplicate}"
    ));
    let mut model: BTreeMap<_, _> = (start..start + initial)
        .map(|key| (key, indexed_peer(key, 0)))
        .collect();
    let mut entries: Vec<_> = model.values().cloned().collect();
    let mut fixture = Fixture::new(&json!([]));
    assert_eq!(fixture.discover(LOCAL, WATCH, &["team"]).len(), 1);

    fixture.input(LINK, &snapshot(IMPORT + 1, &entries));
    assert!(
        !fixture.remote().established,
        "stale snapshot changes nothing"
    );
    assert_model(&mut fixture, &BTreeMap::new());
    if duplicate {
        entries.push(indexed_peer(start, 1));
        fixture.input(LINK, &snapshot(IMPORT, &entries));
        assert!(fixture.failed());
        assert!(!fixture.remote().established);
        assert_model(&mut fixture, &BTreeMap::new());
        hit("duplicate-initial-atomic");
        return;
    }
    fixture.input(LINK, &snapshot(IMPORT, &entries));
    assert!(fixture.remote().established);
    for descriptor in &entries {
        assert_watch(&mut fixture, "upsert", descriptor);
    }
    assert_model(&mut fixture, &model);
    roster_churn(tc, hit, &mut fixture, &mut model, start);
}

fn roster_churn(
    tc: &TestCase,
    hit: &dyn Fn(&'static str),
    fixture: &mut Fixture,
    model: &mut BTreeMap<u64, Value>,
    start: u64,
) {
    assert!(apply_change(fixture, model, Change::StaleRemove, start, 1));
    hit("stale-watch-ignored");
    let count = tc.draw(gs::integers::<u64>().min_value(1).max_value(10));
    for revision in 2..2 + count {
        let action = tc.draw(gs::sampled_from(vec![
            Change::Upsert,
            Change::Remove,
            Change::StaleUpsert,
            Change::StaleRemove,
        ]));
        let key = start + tc.draw(gs::sampled_from(vec![0, 1, 28, 29, 30]));
        tc.note(&format!(
            "action={action:?}, key={key}, revision={revision}, size={}",
            model.len()
        ));
        let existed = model.contains_key(&key);
        let at_cap = model.len() == 30;
        if !apply_change(fixture, model, action, key, revision) {
            hit("distinct-at-cap-closes");
            break;
        }
        if matches!(action, Change::Upsert) && at_cap && existed {
            hit("same-key-at-cap-replaced");
        }
        if matches!(action, Change::Remove) && existed {
            hit("projected-remove");
        }
    }
}

#[test]
fn remote_watch_generation_and_exact_keys_bound_roster_churn() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .build()
        .expect("isolated runtime");
    let _entered = runtime.enter();
    reach::reach_run(
        support::property_settings(130, 12345),
        &[
            "stale-watch-ignored",
            "duplicate-initial-atomic",
            "same-key-at-cap-replaced",
            "distinct-at-cap-closes",
            "projected-remove",
        ],
        roster_case,
    );
}

#[path = "remote_name_binding_properties.rs"]
mod name_binding;
