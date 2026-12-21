use super::*;
use crate::tailscale::{Failure, Peer, tests_support};
use crate::transport::transport_properties::{reach, support};
use hegel::{TestCase, generators as gs};
use std::os::unix::fs::DirBuilderExt as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const LOCAL: ConnectionId = ConnectionId(1);

struct Directory(PathBuf);

impl Directory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::fs::canonicalize("/tmp")
            .expect("temp root")
            .join(format!(
                "pg-rf-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .expect("private refresh directory");
        Self(path)
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Fixture {
    daemon: Daemon,
    tasks: JoinSet<()>,
    outputs: HashMap<ConnectionId, mpsc::Receiver<Output>>,
    _directory: Directory,
}

fn rid(n: u64) -> String {
    format!("{n:032x}")
}

fn peer(machine: &str) -> Value {
    json!({"machineId":machine,"sessionId":"session","runtimeNonce":rid(1)})
}

fn grant(team: &str) -> Peer {
    tests_support::peer(
        "beta",
        &json!([
            {"scopes":["team"],"allow":[team]}, {"scopes":["other"],"allow":["discover"]}
        ]),
    )
}

impl Fixture {
    fn new() -> Self {
        let directory = Directory::new();
        let config = json!({"machineId":"alpha","socketPath":directory.0.join("s"),"scopeIds":["team","other"],"policies":[],
            "remote":{"endpoint":{"mode":"connect","address":"127.0.0.1:1"},"tailscale":"/bin/sh"}});
        let daemon =
            Daemon::bind(Config::parse(config.to_string().as_bytes()).expect("fixture config"))
                .expect("private Unix listener");
        assert!(
            daemon.link.is_some(),
            "driver with a local placeholder executable"
        );
        let mut fixture = Self {
            daemon,
            tasks: JoinSet::new(),
            outputs: HashMap::new(),
            _directory: directory,
        };
        assert_eq!(fixture.attach(None), LOCAL);
        fixture.daemon.handle(
            LOCAL,
            json!({"v":2,"op":"register","rid":rid(1),"sessionId":"session",
            "runtimeNonce":rid(1),"scopeIds":["team","other"],"label":"local"}),
        );
        assert_eq!(fixture.next(LOCAL)["outcome"]["tag"], "ok");
        fixture
    }

    fn attach(&mut self, peer: Option<Peer>) -> ConnectionId {
        let id = ConnectionId(self.daemon.next_generation);
        self.daemon.next_generation += 1;
        let (output, receiver) = mpsc::channel(16);
        let kind = if peer.is_some() {
            ConnectionKind::Remote
        } else {
            ConnectionKind::Local
        };
        self.daemon
            .buffers
            .open(id, kind)
            .expect("fresh generation");
        let refresh_every = self.daemon.refresh_every();
        self.daemon.clients.insert(
            id,
            Client {
                output,
                abort: self.tasks.spawn(std::future::pending()),
                source: SourceEpoch::new(),
                descriptor: None,
                watch: None,
                link_events: None,
                closing: false,
                failed: false,
                remote: peer.map(|peer| Remote {
                    roster: Vec::new(),
                    snapshot_rid: rid(2),
                    established: true,
                    last_progress: Instant::now(),
                    ping: None,
                    scopes: vec!["team".into(), "other".into()],
                    peer,
                    refresh: Refresh::new(Instant::now(), refresh_every),
                    replies: crate::replies::Replies::default(),
                    refs: crate::intern::Refs::default(),
                    listening: true,
                }),
            },
        );
        self.outputs.insert(id, receiver);
        id
    }

    fn pop(&mut self, id: ConnectionId) -> Option<Value> {
        let role = if id == LOCAL {
            Role::AdapterDelivery
        } else {
            Role::RemoteLink
        };
        self.outputs
            .get_mut(&id)
            .expect("generation output")
            .try_recv()
            .ok()
            .map(|frame| wire::decode_frame(&frame.bytes, role).expect("valid gateway output"))
    }

    fn next(&mut self, id: ConnectionId) -> Value {
        self.pop(id).expect("queued output")
    }

    fn due(&self, id: ConnectionId) -> &Refresh {
        &self.daemon.clients[&id]
            .remote
            .as_ref()
            .expect("linked generation")
            .refresh
    }

    fn disconnect(&mut self, id: ConnectionId) {
        self.daemon.disconnect(id);
        self.outputs.remove(&id);
    }
}

fn pending_replacement(
    fixture: &mut Fixture,
    overdue: Duration,
    hit: &dyn Fn(&'static str),
) -> ConnectionId {
    let old = fixture.attach(Some(grant("push")));
    fixture.daemon.refresh_due(fixture.due(old).due);
    assert!(fixture.due(old).running);
    fixture.disconnect(old);
    let new = fixture.attach(Some(grant("discover")));
    let due = fixture.due(new).due;
    fixture.daemon.refresh_due(due);
    assert_eq!(
        fixture.daemon.refreshes.len(),
        2,
        "one in-flight task per generation"
    );
    fixture.daemon.refresh_due(due + overdue);
    assert_eq!(
        fixture.daemon.refreshes.len(),
        2,
        "an in-flight refresh must not stack"
    );
    hit("refresh-pending-while-due");
    fixture.daemon.refreshed(old, Err(Failure::NotFound));
    assert_eq!(
        fixture.daemon.remote_id(),
        Some(new),
        "old revocation must not close replacement"
    );
    assert!(
        fixture.due(new).running,
        "old result must not clear the replacement's pending marker"
    );
    hit("old-refresh-new-link");
    new
}

fn request(call: u64) -> Value {
    json!({"v":2,"op":"send","rid":rid(call),"from":peer("beta"),"to":peer("alpha"),"scopeId":"team","budgetMs":15000,
        "message":{"id":rid(call),"kind":"request","content":"body","format":"text"}})
}

fn exercise_grants(fixture: &mut Fixture, id: ConnectionId, call: u64, hit: &dyn Fn(&'static str)) {
    fixture.daemon.export(
        id,
        &json!({"v":2,"op":"discover","rid":rid(call),"scopeIds":["team"],"watch":true}),
    );
    assert_eq!(
        fixture.next(id)["outcome"]["value"]["peers"][0]["peer"],
        peer("alpha")
    );
    fixture.daemon.refreshed(id, Ok(grant("push")));
    let invalidated = fixture.next(id);
    assert_eq!(invalidated["rid"], rid(call));
    assert_eq!(
        invalidated["event"],
        json!({"tag":"invalidated","reason":"policy_changed"})
    );
    assert!(fixture.daemon.clients[&id].watch.is_none());
    hit("lost-watch");
    fixture.daemon.forward(id, request(call + 1));
    let delivery = fixture.next(LOCAL);
    assert_eq!(delivery["message"], request(call + 1)["message"]);
    fixture.daemon.refreshed(id, Ok(grant("discover")));
    fixture.daemon.forward(id, request(call + 2));
    assert_eq!(fixture.next(id)["outcome"]["code"], "forbidden");
    assert!(
        fixture.pop(LOCAL).is_none(),
        "next send must see revoked push grant"
    );
    hit("push-removed-next-send");
}

fn exercise_failures(
    fixture: &mut Fixture,
    id: ConnectionId,
    extra: Vec<bool>,
    hit: &dyn Fn(&'static str),
) {
    let mut previous_failed = false;
    for (index, failed) in [true, false, true]
        .into_iter()
        .chain(extra)
        .chain([true, true])
        .enumerate()
    {
        let result = if failed {
            Err(Failure::NotRunning)
        } else {
            Ok(grant("discover"))
        };
        fixture.daemon.refreshed(id, result);
        let closed = previous_failed && failed;
        assert_eq!(
            fixture.daemon.remote_id(),
            if closed { None } else { Some(id) }
        );
        if index == 2 {
            hit("fail-ok-fail");
        }
        if closed {
            hit("two-fail-close");
            break;
        }
        previous_failed = failed;
    }
}

#[test]
fn refresh_results_only_change_their_live_link_generation() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .build()
        .expect("isolated runtime");
    let _entered = runtime.enter();
    reach::reach_run(
        support::property_settings(120, 12345),
        &[
            "old-refresh-new-link",
            "fail-ok-fail",
            "two-fail-close",
            "lost-watch",
            "push-removed-next-send",
            "refresh-pending-while-due",
        ],
        |tc: &TestCase, hit| {
            let overdue = tc.draw(gs::integers::<u64>().min_value(1).max_value(60));
            let call = tc.draw(gs::integers::<u64>().min_value(10).max_value(100));
            let extra = tc.draw(gs::vecs(gs::booleans()).max_size(12));
            tc.note(&format!(
                "refresh checked {overdue}s after due; extra failure sequence {extra:?}"
            ));
            let mut fixture = Fixture::new();
            let id = pending_replacement(&mut fixture, Duration::from_secs(overdue), hit);
            fixture.daemon.refreshes.abort_all();
            exercise_grants(&mut fixture, id, call, hit);
            exercise_failures(&mut fixture, id, extra, hit);
        },
    );
}

#[tokio::test(start_paused = true)]
async fn a_retired_reply_forward_blocks_a_retry_with_the_same_message_id() {
    let mut fixture = Fixture::new();
    let id = fixture.attach(Some(grant("reply")));
    let local = peer("alpha");
    let remote = peer("beta");
    let original = rid(3);
    let sent = json!({"to":remote,"scopeId":"team","message":{"id":original}});
    assert_eq!(fixture.daemon.record_sent(id, &local, &sent), Ok(true));
    let mut answer = request(4);
    answer["message"]["kind"] = json!("reply");
    answer["message"]["replyTo"] = json!({"sender":local,"messageId":original});
    fixture.daemon.forward(id, answer.clone());
    let delivery = fixture.next(LOCAL);
    assert_eq!(delivery["message"], answer["message"]);
    fixture.daemon.retire(
        delivery["rid"].as_str().expect("forward rid"),
        "unavailable",
    );
    assert_eq!(
        fixture.next(id)["outcome"],
        json!({"tag":"unknown","messageId":rid(4),"code":"unavailable"})
    );
    for (call, message, kind) in [(5, 4, "reply"), (6, 6, "reply"), (7, 7, "update")] {
        answer["rid"] = json!(rid(call));
        answer["message"]["id"] = json!(rid(message));
        answer["message"]["kind"] = json!(kind);
        fixture.daemon.forward(id, answer.clone());
        assert!(fixture.pop(LOCAL).is_none(), "forwarded {kind} {message}");
        assert_eq!(
            fixture.next(id)["outcome"],
            json!({"tag":"not_admitted","messageId":rid(message),"code":"forbidden"})
        );
    }
}
