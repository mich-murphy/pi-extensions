use super::*;
use crate::transport::transport_properties::{reach, support};
use hegel::generators as gs;
use std::os::unix::fs::DirBuilderExt as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const ID: ConnectionId = ConnectionId(1);
const RID: &str = "00000000000000000000000000000003";

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::fs::canonicalize("/tmp").unwrap().join(format!(
            "pi-watch-{}-{}",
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

#[derive(Clone, Copy, Debug)]
enum Schedule {
    Complete,
    ByteLimit,
    CountLimit,
}

struct Fixture {
    daemon: Daemon,
    output: mpsc::Receiver<Output>,
    descriptor: Value,
    expected: Vec<u8>,
    pending: std::collections::VecDeque<(u64, usize)>,
    active: Option<u64>,
    _tasks: JoinSet<ConnectionId>,
    _peer: UnixStream,
    _directory: Directory,
}

impl Fixture {
    fn new(session: &str, label: &str) -> Self {
        let directory = Directory::new();
        let config = json!({"machineId":"alpha","socketPath":directory.0.join("s"),"scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["discover"]}]});
        let mut daemon =
            Daemon::bind(Config::parse(config.to_string().as_bytes()).unwrap()).unwrap();
        let (stream, peer) = UnixStream::pair().unwrap();
        let (events, _) = mpsc::channel(1);
        let mut tasks = JoinSet::new();
        daemon.accept(stream, &events, &mut tasks).unwrap();
        let (output, mut receiver) = mpsc::channel(1);
        daemon.clients.get_mut(&ID).unwrap().output = output;
        daemon.handle(ID, json!({"v":2,"op":"register","rid":"00000000000000000000000000000001","sessionId":session,"runtimeNonce":"00000000000000000000000000000002","scopeIds":["team"],"label":label}));
        assert_eq!(frame(&receiver.try_recv().unwrap())["outcome"]["tag"], "ok");
        let descriptor = daemon.descriptor(ID).unwrap().clone();
        let expected = serde_json::to_vec(&json!({"v":2,"op":"roster.event","rid":RID,"event":{"tag":"upsert","peer":descriptor}})).unwrap();
        Self {
            daemon,
            output: receiver,
            descriptor,
            expected,
            pending: std::collections::VecDeque::new(),
            active: None,
            _tasks: tasks,
            _peer: peer,
            _directory: directory,
        }
    }

    fn start(&mut self) {
        self.daemon.handle(
            ID,
            json!({"v":2,"op":"discover","rid":RID,"scopeIds":["team"],"watch":true}),
        );
        let opened = frame(&self.output.try_recv().unwrap());
        assert_eq!(opened["outcome"]["value"]["watching"], true);
        self.active = Some(self.daemon.clients[&ID].watch.as_ref().unwrap().generation);
        self.check();
    }

    fn unwatch(&mut self) {
        self.daemon.handle(
            ID,
            json!({"v":2,"op":"unwatch","rid":"00000000000000000000000000000004","watchRid":RID}),
        );
        assert_eq!(
            frame(&self.output.try_recv().unwrap())["outcome"]["tag"],
            "ok"
        );
        self.active = None;
        self.check();
    }

    fn totals(&self) -> (usize, usize) {
        self.pending
            .iter()
            .filter(|(generation, _)| Some(*generation) == self.active)
            .fold((0, 0), |(count, bytes), (_, size)| {
                (count + 1, bytes + size)
            })
    }

    fn check(&self) {
        let watch = self.daemon.clients[&ID].watch.as_ref();
        assert_eq!(watch.map(|active| active.generation), self.active);
        if let Some(watch) = watch {
            assert_eq!(
                (watch.events, watch.bytes),
                self.totals(),
                "pending frames for the active watch"
            );
        }
        assert!(!self.daemon.clients[&ID].failed);
    }

    fn append(&mut self) -> Option<&'static str> {
        let size = self.expected.len() + 4;
        let (count, bytes) = self.totals();
        let limit = match (count == 256, bytes + size > 128 * 1024) {
            (true, false) => Some("count-only-overflow"),
            (false, true) => Some("byte-only-overflow"),
            (true, true) => panic!("fixture must isolate the two limits"),
            (false, false) => None,
        };
        self.daemon.publish(&self.descriptor, "upsert");
        let output = self
            .output
            .try_recv()
            .expect("watch event or explicit invalidation");
        if limit.is_some() {
            assert_eq!(
                frame(&output)["event"],
                json!({"tag":"invalidated","reason":"overflow"})
            );
            assert_eq!(output.watch, None);
            self.active = None;
        } else {
            assert_eq!(&output.bytes[4..], self.expected);
            assert_eq!(output.watch, self.active);
            self.pending
                .push_back((output.watch.unwrap(), output.bytes.len()));
        }
        self.check();
        limit
    }

    fn complete(&mut self) {
        let (watch, bytes) = self.pending.pop_front().unwrap();
        self.daemon.event(Event::Written {
            id: ID,
            watch,
            bytes,
        });
        self.check();
    }
}

fn frame(output: &Output) -> Value {
    wire::decode_frame(&output.bytes, Role::LocalClient).unwrap()
}

fn reach_limit(fixture: &mut Fixture, hit: &dyn Fn(&'static str)) {
    let limit = (0..=256)
        .find_map(|_| fixture.append())
        .expect("one watch limit reached");
    hit(limit);
    fixture.start();
    assert_eq!(fixture.append(), None);
    hit("watch-reestablished");
}

fn complete_across_replacement(
    fixture: &mut Fixture,
    before: usize,
    after: usize,
    hit: &dyn Fn(&'static str),
) {
    for _ in 0..before {
        assert_eq!(fixture.append(), None);
    }
    fixture.unwatch();
    fixture.start();
    for _ in 0..after {
        assert_eq!(fixture.append(), None);
    }
    for _ in 0..before {
        fixture.complete();
    }
    hit("stale-completion-after-reuse");
    fixture.complete();
    hit("active-completion");
}

#[test]
fn watch_limits_track_pending_frames_of_the_active_watch() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    reach::reach_run(
        support::property_settings(130, 12345),
        &[
            "stale-completion-after-reuse",
            "active-completion",
            "byte-only-overflow",
            "count-only-overflow",
            "watch-reestablished",
        ],
        |tc, hit| {
            let schedule = match tc.draw(gs::integers::<u8>().max_value(15)) {
                0 => Schedule::ByteLimit,
                1 => Schedule::CountLimit,
                _ => Schedule::Complete,
            };
            let (session, label) = match schedule {
                Schedule::ByteLimit => (
                    "s".repeat(tc.draw(gs::integers::<usize>().min_value(220).max_value(245))),
                    "l".repeat(120),
                ),
                _ => ("session".to_owned(), "label".to_owned()),
            };
            tc.note(&format!("{schedule:?}, session length {}", session.len()));
            let _context = runtime.enter();
            let mut fixture = Fixture::new(&session, &label);
            fixture.start();
            match schedule {
                Schedule::Complete => {
                    let before = tc.draw(gs::integers::<usize>().min_value(1).max_value(8));
                    let after = tc.draw(gs::integers::<usize>().min_value(1).max_value(8));
                    complete_across_replacement(&mut fixture, before, after, hit);
                }
                _ => reach_limit(&mut fixture, hit),
            }
        },
    );
}
