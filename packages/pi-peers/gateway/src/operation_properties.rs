use super::*;
use crate::transport::transport_properties::{reach, support};
use hegel::generators as gs;
use std::os::unix::fs::DirBuilderExt as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const SENDER: ConnectionId = ConnectionId(1);
const SECOND: ConnectionId = ConnectionId(2);
const RECEIVER: ConnectionId = ConnectionId(3);
const REMOTE: ConnectionId = ConnectionId(4);

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::fs::canonicalize("/tmp").unwrap().join(format!(
            "pi-operations-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .unwrap();
        Self(path)
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Pending {
    origin: ConnectionId,
    request: String,
    delivery: Value,
}

struct Fixture {
    daemon: Daemon,
    outputs: HashMap<ConnectionId, mpsc::Receiver<Output>>,
    pending: Vec<Pending>,
    target: Value,
    next: u64,
    tasks: JoinSet<()>,
    _directory: Directory,
}

impl Fixture {
    fn new() -> Self {
        let directory = Directory::new();
        let config = json!({"machineId":"alpha","socketPath":directory.0.join("s"),"scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["push"]}]});
        let daemon = Daemon::bind(Config::parse(config.to_string().as_bytes()).unwrap()).unwrap();
        let mut fixture = Self {
            daemon,
            outputs: HashMap::new(),
            pending: Vec::new(),
            target: Value::Null,
            next: 10,
            tasks: JoinSet::new(),
            _directory: directory,
        };
        fixture.attach(SENDER, "sender", None);
        fixture.attach(SECOND, "second", None);
        fixture.attach(RECEIVER, "receiver", None);
        fixture.target = fixture.daemon.descriptor(RECEIVER).unwrap()["peer"].clone();
        fixture.attach(REMOTE, "remote", Some(remote()));
        fixture
    }

    fn attach(&mut self, id: ConnectionId, session: &str, remote: Option<Remote>) {
        let (output, receiver) = mpsc::channel(1);
        self.outputs.insert(id, receiver);
        let kind = if remote.is_some() {
            ConnectionKind::Remote
        } else {
            ConnectionKind::Local
        };
        self.daemon.buffers.open(id, kind).unwrap();
        self.daemon.clients.insert(
            id,
            Client {
                output,
                abort: self.tasks.spawn(std::future::pending()),
                source: SourceEpoch::new(),
                descriptor: None,
                watch: None,
                remote,
                link_events: None,
                closing: false,
                failed: false,
            },
        );
        if id != REMOTE {
            self.daemon.handle(id, json!({"v":2,"op":"register","rid":rid(1),"sessionId":session,"runtimeNonce":rid(2),"scopeIds":["team"],"label":session}));
            assert_eq!(self.read(id)["outcome"]["tag"], "ok");
        }
    }

    fn read(&mut self, id: ConnectionId) -> Value {
        let output = self
            .outputs
            .get_mut(&id)
            .unwrap()
            .try_recv()
            .expect("expected connection frame");
        serde_json::from_slice(&output.bytes[4..]).unwrap()
    }

    fn submit(&mut self, origin: ConnectionId) {
        let request = rid(self.next);
        self.next += 1;
        let mut send = json!({"v":2,"op":"send","rid":request,"to":self.target,"scopeId":"team","budgetMs":15000,"message":{"id":request,"kind":"update","content":"x","format":"text"}});
        let overloaded = self.pending.len() == 256
            || (origin != REMOTE
                && self
                    .pending
                    .iter()
                    .filter(|entry| entry.origin == origin)
                    .count()
                    == 8);
        if origin == REMOTE {
            send["from"] = json!({"machineId":"beta","sessionId":"remote","runtimeNonce":rid(2)});
            self.daemon.remote_frame(origin, send);
        } else {
            self.daemon.handle(origin, send);
        }
        if overloaded {
            assert!(
                matches!(
                    self.outputs.get_mut(&RECEIVER).unwrap().try_recv(),
                    Err(mpsc::error::TryRecvError::Empty)
                ),
                "receiver must not get an operation over the limit"
            );
            let response = self.read(origin);
            assert_eq!(response["rid"], request);
            assert_eq!(
                response["outcome"],
                json!({"tag":"not_admitted","code":"overloaded","resource":"operations","messageId":request})
            );
        } else {
            let delivery = self.read(RECEIVER);
            assert_eq!(delivery["op"], "deliver");
            assert_eq!(delivery["message"]["id"], request);
            self.pending.push(Pending {
                origin,
                request,
                delivery,
            });
        }
        self.check();
    }

    fn receipt(&mut self, index: usize) {
        let entry = self.pending.remove(index);
        let outcome = json!({"tag":"admitted","messageId":entry.request,"correlation":"none","durable":false});
        self.daemon.handle(RECEIVER, json!({"v":2,"op":"result","rid":entry.delivery["rid"],"forOp":"deliver","outcome":outcome}));
        let reply = self.read(entry.origin);
        assert_eq!(reply["rid"], entry.request);
        assert_eq!(reply["outcome"], outcome);
        self.check();
    }

    fn disconnect(&mut self, origin: ConnectionId) {
        self.daemon.disconnect(origin);
        self.pending.retain(|entry| entry.origin != origin);
        self.check();
    }

    fn check(&self) {
        assert_eq!(
            self.daemon.forwards.len(),
            self.pending.len(),
            "pending operation count"
        );
    }
}

fn rid(n: u64) -> String {
    format!("{n:032x}")
}

fn remote() -> Remote {
    Remote {
        roster: Vec::new(),
        snapshot_rid: rid(3),
        established: true,
        last_progress: Instant::now(),
        ping: None,
        scopes: vec!["team".to_owned()],
        peer: crate::tailscale::tests_support::peer(
            "beta",
            &json!([{"scopes":["team"],"allow":["push"]}]),
        ),
        refresh: Refresh::new(Instant::now(), crate::remote::DEFAULT_REFRESH_EVERY),
        replies: crate::replies::Replies::default(),
        refs: crate::intern::Refs::default(),
        listening: true,
    }
}

fn local_limit(fixture: &mut Fixture, receipt: usize, hit: &dyn Fn(&'static str)) {
    for _ in 0..9 {
        fixture.submit(SENDER);
    }
    fixture.submit(SECOND);
    hit("local-8-with-global-space");
    fixture.receipt(receipt);
    fixture.submit(SENDER);
    fixture.submit(SENDER);
    hit("release-by-receipt");
}

fn mixed_limit(fixture: &mut Fixture, local_count: usize, hit: &dyn Fn(&'static str)) {
    for _ in 0..local_count {
        fixture.submit(SENDER);
    }
    for _ in local_count..256 {
        fixture.submit(REMOTE);
    }
    fixture.submit(SECOND);
    fixture.submit(REMOTE);
    hit("global-256-mixed");
    fixture.disconnect(SENDER);
    fixture.submit(SECOND);
    for _ in 1..=local_count {
        fixture.submit(REMOTE);
    }
    hit("release-by-disconnect");
}

#[test]
fn local_and_remote_sends_share_pending_operation_slots() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "global-256-mixed",
            "local-8-with-global-space",
            "release-by-receipt",
            "release-by-disconnect",
        ],
        |tc, hit| {
            let schedule = tc.draw(gs::integers::<u8>().max_value(15));
            let _context = runtime.enter();
            let mut fixture = Fixture::new();
            if schedule == 0 {
                let local_count = tc.draw(gs::integers::<usize>().min_value(1).max_value(8));
                tc.note(&format!("mixed limit with {local_count} local operations"));
                mixed_limit(&mut fixture, local_count, hit);
            } else {
                let receipt = tc.draw(gs::integers::<usize>().max_value(7));
                tc.note(&format!("local limit with receipt for operation {receipt}"));
                local_limit(&mut fixture, receipt, hit);
            }
        },
    );
}
