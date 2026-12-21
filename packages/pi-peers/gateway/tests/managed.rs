//! Native managed lifecycle/ownership tests using only private temporary fixtures.
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static NEXT: AtomicU64 = AtomicU64::new(1);
struct Fixture {
    directory: PathBuf,
    children: Vec<Child>,
}
impl Fixture {
    fn new() -> Self {
        let directory = std::env::temp_dir()
            .canonicalize()
            .expect("temp root")
            .join(format!(
                "pi-m-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&directory).expect("create fixture");
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .expect("private fixture");
        fs::write(directory.join("config"), serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team"],"policies":[]})).expect("config JSON")).expect("write config");
        Self {
            directory,
            children: Vec::new(),
        }
    }
    fn spawn(&mut self, extra: &[&str]) -> usize {
        let mut command = Command::new(env!("CARGO_BIN_EXE_pi-gateway"));
        command.args(extra);
        let child = command
            .arg("--config")
            .arg(self.directory.join("config"))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn fixture");
        self.children.push(child);
        self.children.len() - 1
    }
    fn ready(&mut self, index: usize) {
        let stdout = self.children[index].stdout.take().expect("stdout");
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            BufReader::new(stdout)
                .read_line(&mut line)
                .expect("read readiness");
            let _ = send.send(line);
        });
        let line = receive
            .recv_timeout(Duration::from_secs(5))
            .expect("bounded readiness");
        let ready: Value = serde_json::from_str(&line).expect("ready JSON");
        assert_eq!(ready["event"], "ready", "must bind before ready");
    }
    fn start(&mut self) -> usize {
        let index = self.spawn(&["--managed"]);
        self.ready(index);
        index
    }
    fn connect(&self) -> UnixStream {
        let stream = UnixStream::connect(self.directory.join("s")).expect("connect fixture");
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("read bound");
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .expect("write bound");
        stream
    }
    fn exited(&mut self, index: usize, bound: Duration) -> bool {
        let until = Instant::now() + bound;
        loop {
            if self.children[index]
                .try_wait()
                .expect("wait fixture")
                .is_some()
            {
                return true;
            }
            if Instant::now() >= until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    fn kill(&mut self, index: usize) {
        self.children[index].kill().expect("kill fixture");
        self.children[index].wait().expect("reap fixture");
    }
    fn rejected(&mut self) {
        self.diagnostic(&["--managed"]);
    }
    fn diagnostic(&mut self, extra: &[&str]) -> String {
        let index = self.spawn(extra);
        assert!(
            self.exited(index, Duration::from_secs(3)),
            "conflict must fail promptly"
        );
        assert!(
            !self.children[index].wait().expect("status").success(),
            "must fail closed"
        );
        let mut diagnostic = String::new();
        self.children[index]
            .stderr
            .take()
            .expect("stderr")
            .read_to_string(&mut diagnostic)
            .expect("diagnostic");
        diagnostic
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        for child in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.directory);
    }
}
fn request(stream: &mut UnixStream, value: &Value) {
    let body = serde_json::to_vec(value).expect("request JSON");
    stream
        .write_all(
            &u32::try_from(body.len())
                .expect("small frame")
                .to_be_bytes(),
        )
        .expect("frame length");
    stream.write_all(&body).expect("frame body");
}
fn response(stream: &mut UnixStream) -> Value {
    let mut length = [0; 4];
    stream.read_exact(&mut length).expect("response length");
    let mut body = vec![0; usize::try_from(u32::from_be_bytes(length)).expect("small response")];
    stream.read_exact(&mut body).expect("response body");
    serde_json::from_slice(&body).expect("response JSON")
}
fn registration(session: &str) -> Value {
    json!({"v":2,"op":"register","rid":"00000000000000000000000000000001","sessionId":session,"runtimeNonce":"00000000000000000000000000000002","scopeIds":["team"],"label":"Pi"})
}
fn register(stream: &mut UnixStream, session: &str) {
    request(stream, &registration(session));
    assert_eq!(
        response(stream)["outcome"]["tag"],
        "ok",
        "valid legacy local registration"
    );
}
fn fingerprint(bytes: &[u8]) -> String {
    use std::fmt::Write;
    ring::digest::digest(&ring::digest::SHA256, bytes)
        .as_ref()
        .iter()
        .fold(String::new(), |mut output, byte| {
            write!(output, "{byte:02x}").expect("writing to String");
            output
        })
}
fn guarded(stream: &mut UnixStream, session: &str, hash: &str) -> Value {
    let mut value = registration(session);
    value["expectedConfigSha256"] = json!(hash);
    request(stream, &value);
    response(stream)
}

#[test]
fn participants_share_lifetime_and_reload_handoff() {
    let mut fixture = Fixture::new();
    let index = fixture.start();
    let mut first = fixture.connect();
    register(&mut first, "first");
    let mut second = fixture.connect();
    register(&mut second, "second");
    drop(first);
    assert!(
        !fixture.exited(index, Duration::from_millis(1000)),
        "one participant must sustain gateway"
    );
    drop(second);
    std::thread::sleep(Duration::from_millis(150));
    let mut replacement = fixture.connect();
    register(&mut replacement, "second");
    assert!(
        !fixture.exited(index, Duration::from_millis(1000)),
        "reload inside debounce must sustain gateway"
    );
    let _probe = fixture.connect();
    drop(replacement);
    assert!(
        fixture.exited(index, Duration::from_secs(3)),
        "unregistered health/probe socket must not sustain gateway"
    );
    assert!(
        fixture.children[index]
            .wait()
            .expect("exit status")
            .success(),
        "demand exit is clean"
    );
    assert!(
        !fixture.directory.join("s").exists(),
        "clean demand exit removes socket"
    );
}

#[test]
fn startup_has_bounded_grace_even_with_unregistered_connections() {
    let mut fixture = Fixture::new();
    let index = fixture.start();
    let _probe = fixture.connect();
    let started = Instant::now();
    loop {
        if fixture.children[index]
            .try_wait()
            .expect("startup status")
            .is_some()
        {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(12),
            "unregistered traffic must not reset startup grace"
        );
        if let Ok(mut stream) = UnixStream::connect(fixture.directory.join("s")) {
            let _ = stream.write_all(&[0]);
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    assert!(
        started.elapsed() >= Duration::from_secs(9),
        "startup registration grace is real"
    );
    assert!(
        fixture.children[index]
            .wait()
            .expect("startup exit")
            .success(),
        "bounded idle exit is clean"
    );
}

#[test]
fn lock_contention_and_recorded_crash_recovery() {
    let mut fixture = Fixture::new();
    let first = fixture.start();
    let mut participant = fixture.connect();
    register(&mut participant, "first");
    fixture.rejected();
    assert!(
        !fixture.exited(first, Duration::from_millis(50)),
        "contender cannot stop owner"
    );
    fixture.kill(first);
    drop(participant);
    assert!(
        fixture.directory.join("s").exists(),
        "SIGKILL leaves recorded socket"
    );
    let recovered = fixture.start();
    let mut next = fixture.connect();
    register(&mut next, "next");
    drop(next);
    assert!(
        fixture.exited(recovered, Duration::from_secs(3)),
        "recovered daemon follows demand lifecycle"
    );
}

#[test]
fn a_recorded_socket_survives_a_reboot_that_renumbers_its_volume() {
    let mut fixture = Fixture::new();
    let owner = fixture.start();
    fixture.kill(owner);
    let lock = fixture.directory.join("s.managed.lock");
    let mut record: Value =
        serde_json::from_slice(&fs::read(&lock).expect("record")).expect("record JSON");
    let device = record["device"].as_u64().expect("device");
    record["device"] = json!(device.wrapping_add(1));
    fs::write(&lock, serde_json::to_vec(&record).expect("record bytes"))
        .expect("renumbered record");
    let recovered = fixture.start();
    let mut next = fixture.connect();
    register(&mut next, "after-reboot");
    drop(next);
    assert!(
        fixture.exited(recovered, Duration::from_secs(3)),
        "the recovered daemon follows the demand lifecycle"
    );
}

#[test]
fn unknown_external_and_replaced_sockets_are_never_removed() {
    let mut fixture = Fixture::new();
    let socket = fixture.directory.join("s");
    let external = UnixListener::bind(&socket).expect("external socket");
    let inode = fs::symlink_metadata(&socket)
        .expect("socket metadata")
        .ino();
    fixture.rejected();
    assert_eq!(
        fs::symlink_metadata(&socket)
            .expect("preserved socket")
            .ino(),
        inode,
        "unknown live socket preserved"
    );
    drop(external);
    fixture.rejected();
    assert!(socket.exists(), "unknown stale socket preserved");
    fs::remove_file(&socket).expect("fixture cleanup");
    let owner = fixture.start();
    fixture.kill(owner);
    fs::remove_file(&socket).expect("replace owned stale fixture");
    let replacement = UnixListener::bind(&socket).expect("replacement socket");
    let inode = fs::symlink_metadata(&socket).expect("metadata").ino();
    fixture.rejected();
    assert_eq!(
        fs::symlink_metadata(&socket)
            .expect("replacement survives")
            .ino(),
        inode,
        "replacement must not be removed"
    );
    drop(replacement);
}

#[test]
fn corrupt_and_symlink_lock_records_fail_closed() {
    let mut fixture = Fixture::new();
    let lock = fixture.directory.join("s.managed.lock");
    fs::write(&lock, b"interrupted record").expect("fixture record");
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o600)).expect("private record");
    fixture.rejected();
    assert!(
        !fixture.directory.join("s").exists(),
        "corrupt record cannot bind"
    );
    fs::remove_file(&lock).expect("remove fixture record");
    let target = fixture.directory.join("target");
    fs::write(&target, b"unchanged").expect("target fixture");
    std::os::unix::fs::symlink(&target, &lock).expect("symlink fixture");
    fixture.rejected();
    assert_eq!(
        fs::read(&target).expect("target"),
        b"unchanged",
        "nofollow must preserve target"
    );
}

#[test]
fn manual_mode_remains_idle_and_version_is_side_effect_free() {
    let mut fixture = Fixture::new();
    let index = fixture.spawn(&[]);
    fixture.ready(index);
    assert!(
        !fixture.exited(index, Duration::from_secs(1)),
        "manual gateway is not demand governed"
    );
    let before = fs::read_dir(&fixture.directory)
        .expect("fixture listing")
        .count();
    let output = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .args(["--version", "--json"])
        .current_dir(&fixture.directory)
        .output()
        .expect("version command");
    assert!(
        output.status.success(),
        "version must succeed without config"
    );
    let value: Value = serde_json::from_slice(&output.stdout).expect("version JSON");
    assert_eq!(
        value["wireVersions"],
        json!([2]),
        "explicit wire compatibility"
    );
    assert_eq!(
        value["capabilities"],
        json!([
            "managed-on-demand-v1",
            "gateway-control-v1",
            "setup-lock-v1",
            "config-generation-v1",
            "tailscale-identity-v1"
        ]),
        "managed contract advertised"
    );
    assert!(
        output.stderr.is_empty(),
        "version emits no diagnostic noise"
    );
    assert_eq!(
        fs::read_dir(&fixture.directory).expect("listing").count(),
        before,
        "version creates no files"
    );
}

#[test]
fn recorded_live_socket_with_saturated_backlog_is_rejected_promptly() {
    const MAX_ATTEMPTS: usize = 65_538;
    let mut fixture = Fixture::new();
    let owner = fixture.start();
    let socket = fixture.directory.join("s");
    let metadata = fs::symlink_metadata(&socket).expect("socket metadata");
    let pid = rustix::process::Pid::from_raw(
        i32::try_from(fixture.children[owner].id()).expect("PID fits"),
    )
    .expect("positive PID");
    rustix::process::kill_process(pid, rustix::process::Signal::STOP)
        .expect("stop isolated fixture");
    let started = Instant::now();
    let mut saturated = false;
    for _ in 0..MAX_ATTEMPTS {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "accept backlog saturation must complete within five seconds"
        );
        let client = rustix::net::socket(
            rustix::net::AddressFamily::UNIX,
            rustix::net::SocketType::STREAM,
            None,
        )
        .expect("probe socket");
        rustix::fs::fcntl_setfl(&client, rustix::fs::OFlags::NONBLOCK)
            .expect("nonblocking fixture");
        let result = rustix::net::connect(
            &client,
            &rustix::net::SocketAddrUnix::new(&socket).expect("Unix address"),
        );
        drop(client);
        if let Err(error) = result {
            assert!(
                matches!(
                    error,
                    rustix::io::Errno::AGAIN | rustix::io::Errno::CONNREFUSED
                ),
                "expected a full live accept queue, not another connect error: {error}"
            );
            saturated = true;
            break;
        }
    }
    assert!(
        saturated,
        "fixture must fill the accept backlog within {MAX_ATTEMPTS} attempts"
    );
    fixture.rejected();
    assert_eq!(
        fs::symlink_metadata(&socket)
            .expect("preserved socket")
            .ino(),
        metadata.ino(),
        "live recorded socket must survive a saturated probe"
    );
    fixture.kill(owner);
}

#[test]
fn interrupted_record_write_preserves_unproven_socket_and_reports_safe_recovery() {
    for record in [b"".as_slice(), b"{\"socket\":"] {
        let mut fixture = Fixture::new();
        let owner = fixture.start();
        fixture.kill(owner);
        let socket = fixture.directory.join("s");
        let before = fs::symlink_metadata(&socket).expect("stale socket");
        fs::write(fixture.directory.join("s.managed.lock"), record).expect("inject torn record");
        let contender = fixture.spawn(&["--managed"]);
        assert!(
            fixture.exited(contender, Duration::from_secs(3)),
            "ambiguous startup bounded"
        );
        let mut diagnostic = String::new();
        fixture.children[contender]
            .stderr
            .take()
            .expect("stderr")
            .read_to_string(&mut diagnostic)
            .expect("diagnostic");
        assert!(
            diagnostic.contains("managed-ownership-ambiguous")
                && diagnostic.contains("never unlink an unverified socket"),
            "actionable fail-closed diagnostic: {diagnostic}"
        );
        let after = fs::symlink_metadata(&socket).expect("unproven socket preserved");
        assert_eq!(
            (before.dev(), before.ino()),
            (after.dev(), after.ino()),
            "never substitutes path/refusal for incarnation proof"
        );
    }
}

#[test]
fn managed_restart_is_machine_bound_and_closes_two_surviving_participants_after_ack() {
    let mut fixture = Fixture::new();
    let owner = fixture.start();
    let mut first = fixture.connect();
    let mut second = fixture.connect();
    register(&mut first, "first");
    register(&mut second, "second");
    let wrong = fixture.directory.join("wrong-config");
    fs::write(&wrong, serde_json::to_vec(&json!({"machineId":"beta","socketPath":fixture.directory.join("s"),"scopeIds":["team"],"policies":[]})).expect("wrong config JSON")).expect("wrong config");
    let rejected = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--request-restart")
        .arg(wrong)
        .output()
        .expect("wrong-machine restart");
    assert!(!rejected.status.success(), "machine mismatch must refuse");
    assert!(
        fixture.children[owner]
            .try_wait()
            .expect("live owner")
            .is_none(),
        "mismatch cannot stop gateway"
    );
    let accepted = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--request-restart")
        .arg(fixture.directory.join("config"))
        .output()
        .expect("restart CLI");
    assert!(
        accepted.status.success(),
        "exact acknowledgement: {}",
        String::from_utf8_lossy(&accepted.stderr)
    );
    let output: Value = serde_json::from_slice(&accepted.stdout).expect("public control JSON");
    assert_eq!(output["state"], "restart-requested");
    assert!(
        fixture.exited(owner, Duration::from_secs(3)),
        "managed exits after flushing ACK"
    );
    assert_eq!(first.read(&mut [0; 1]).expect("first disconnected"), 0);
    assert_eq!(second.read(&mut [0; 1]).expect("second disconnected"), 0);
    assert!(
        !fixture.directory.join("s").exists(),
        "normal inode-owned cleanup"
    );
}

#[test]
fn manual_gateway_refuses_restart_control() {
    let mut fixture = Fixture::new();
    let owner = fixture.spawn(&[]);
    fixture.ready(owner);
    let output = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--request-restart")
        .arg(fixture.directory.join("config"))
        .output()
        .expect("manual restart CLI");
    assert!(
        !output.status.success(),
        "manual owner never accepts control"
    );
    let mut participant = fixture.connect();
    register(&mut participant, "still-manual");
    assert!(
        fixture.children[owner]
            .try_wait()
            .expect("manual alive")
            .is_none(),
        "manual gateway survives refusal"
    );
}

#[test]
fn setup_lock_is_permanent_private_and_releases_on_eof_and_crash() {
    let fixture = Fixture::new();
    let path = fixture.directory.join("setup.lock");
    let spawn = || {
        Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
            .arg("--setup-lock")
            .arg(&path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("setup lock child")
    };
    let mut owner = spawn();
    let mut line = String::new();
    BufReader::new(owner.stdout.take().expect("lock stdout"))
        .read_line(&mut line)
        .expect("lock ready");
    assert_eq!(
        serde_json::from_str::<Value>(&line).expect("lock JSON")["state"],
        "locked"
    );
    let before = fs::symlink_metadata(&path).expect("permanent lock");
    assert_eq!(before.mode() & 0o777, 0o600, "private lock");
    let conflict = spawn().wait_with_output().expect("conflicting lock");
    assert!(!conflict.status.success(), "contention fails promptly");
    drop(owner.stdin.take());
    assert!(
        owner.wait().expect("EOF release").success(),
        "EOF cleanly releases lock"
    );
    let mut next = spawn();
    line.clear();
    BufReader::new(next.stdout.take().expect("lock stdout"))
        .read_line(&mut line)
        .expect("second ready");
    next.kill().expect("inject lock owner crash");
    next.wait().expect("reap crashed owner");
    let mut final_owner = spawn();
    line.clear();
    BufReader::new(final_owner.stdout.take().expect("lock stdout"))
        .read_line(&mut line)
        .expect("third ready");
    drop(final_owner.stdin.take());
    final_owner.wait().expect("final EOF");
    let after = fs::symlink_metadata(path).expect("lock never unlinked");
    assert_eq!(
        (before.dev(), before.ino()),
        (after.dev(), after.ino()),
        "no split-lock inode replacement"
    );
}

#[test]
fn stopped_owner_accepts_closed_queued_peer_without_terminating_surviving_or_new_sessions() {
    let mut fixture = Fixture::new();
    let owner = fixture.start();
    let mut survivor = fixture.connect();
    register(&mut survivor, "survivor");
    let pid = rustix::process::Pid::from_raw(
        i32::try_from(fixture.children[owner].id()).expect("child PID fits"),
    )
    .expect("child PID");
    rustix::process::kill_process(pid, rustix::process::Signal::STOP)
        .expect("stop only owned child");
    let (_, status) = rustix::process::waitpid(Some(pid), rustix::process::WaitOptions::UNTRACED)
        .expect("confirm stopped child")
        .expect("child stopped");
    assert!(
        status.stopped(),
        "kernel confirms owner is stopped before queue injection"
    );
    drop(fixture.connect());
    rustix::process::kill_process(pid, rustix::process::Signal::CONT)
        .expect("resume only owned child");
    let mut fresh = fixture.connect();
    register(&mut fresh, "fresh-after-closed-peer");
    assert!(
        fixture.children[owner]
            .try_wait()
            .expect("owner status")
            .is_none(),
        "one disconnected peer cannot terminate gateway"
    );
    assert!(
        !fixture.exited(owner, Duration::from_millis(100)),
        "registered survivor keeps owner alive after rejected peer"
    );
}

#[test]
fn guarded_registration_binds_loaded_bytes_not_changed_disk_and_has_no_rejection_effects() {
    let mut fixture = Fixture::new();
    let path = fixture.directory.join("config");
    let mut config: Value =
        serde_json::from_slice(&fs::read(&path).expect("config")).expect("JSON");
    config["policies"] = json!([{"machineId":"alpha","scopeId":"team","permissions":["discover"]}]);
    let loaded = serde_json::to_vec(&config).expect("loaded bytes");
    fs::write(&path, &loaded).expect("initial config");
    let old_hash = fingerprint(&loaded);
    let owner = fixture.start();
    let mut survivor = fixture.connect();
    register(&mut survivor, "legacy-survivor");

    let formatted = serde_json::to_vec_pretty(&config).expect("formatted config");
    let new_hash = fingerprint(&formatted);
    assert_ne!(old_hash, new_hash, "formatting is part of the generation");
    fs::write(&path, formatted).expect("change disk after load");
    let mut rejected = fixture.connect();
    assert_eq!(
        guarded(&mut rejected, "candidate", &new_hash)["outcome"],
        json!({"tag":"error","code":"config_mismatch"}),
        "must not reread new disk bytes"
    );
    assert_eq!(
        guarded(&mut rejected, "candidate", &old_hash)["outcome"]["tag"],
        "ok",
        "loaded bytes still admitted"
    );
    let admitted = rejected;

    config["policies"][0]["permissions"] = json!(["read"]);
    let narrowed = serde_json::to_vec(&config).expect("narrowed config");
    fs::write(&path, &narrowed).expect("commit narrowed config");
    let mut mismatch = fixture.connect();
    assert_eq!(
        guarded(&mut mismatch, "not-in-roster", &fingerprint(&narrowed))["outcome"]["code"],
        "config_mismatch"
    );
    for malformed in ["A".repeat(64), "a".repeat(63), "g".repeat(64)] {
        let mut stream = fixture.connect();
        let mut value = registration("malformed");
        value["expectedConfigSha256"] = json!(malformed);
        request(&mut stream, &value);
        assert_eq!(
            stream.read(&mut [0; 1]).expect("malformed rejected"),
            0,
            "strict malformed hash closes connection"
        );
    }
    request(
        &mut survivor,
        &json!({"v":2,"op":"discover","rid":"00000000000000000000000000000003","scopeIds":["team"],"watch":false}),
    );
    let snapshot = response(&mut survivor);
    let peers = snapshot["outcome"]["value"]["peers"]
        .as_array()
        .expect("roster");
    assert_eq!(
        peers.len(),
        2,
        "only legacy survivor and correctly guarded participant registered"
    );
    assert!(
        peers
            .iter()
            .all(|peer| peer["peer"]["sessionId"] != "not-in-roster"),
        "mismatch has no roster effect"
    );
    drop(survivor);
    drop(admitted);
    assert!(
        fixture.exited(owner, Duration::from_secs(3)),
        "connected rejected registration cannot sustain managed lifetime"
    );
}

#[test]
fn matching_fingerprint_manual_registration_fails_but_legacy_still_works() {
    let mut fixture = Fixture::new();
    let hash = fingerprint(&fs::read(fixture.directory.join("config")).expect("config bytes"));
    let owner = fixture.spawn(&[]);
    fixture.ready(owner);
    let mut stream = fixture.connect();
    assert_eq!(
        guarded(&mut stream, "manual", &hash)["outcome"],
        json!({"tag":"error","code":"config_mismatch"}),
        "manual daemon cannot satisfy managed guard even with matching bytes"
    );
    register(&mut stream, "manual");
}

#[test]
fn rejected_guard_does_not_start_participant_disconnect_grace() {
    let mut fixture = Fixture::new();
    let owner = fixture.start();
    let started = Instant::now();
    let mut stream = fixture.connect();
    assert_eq!(
        guarded(&mut stream, "not-a-participant", &"0".repeat(64))["outcome"]["code"],
        "config_mismatch"
    );
    drop(stream);
    assert!(
        fixture.exited(owner, Duration::from_secs(12)),
        "startup grace remains bounded"
    );
    assert!(
        started.elapsed() >= Duration::from_secs(9),
        "mismatch must not enter shorter post-participant grace"
    );
}

fn plain(diagnostic: &str, message: &str) {
    assert_eq!(
        diagnostic,
        format!("pi-gateway: {message}\n"),
        "one plain line, never Rust debug output"
    );
}

#[test]
fn a_start_that_loses_the_lifetime_lock_says_another_gateway_runs() {
    let mut fixture = Fixture::new();
    fixture.start();
    plain(
        &fixture.diagnostic(&["--managed"]),
        "another gateway already runs for this socket; nothing to do, Pi sessions use the running gateway",
    );
    plain(
        &fixture.diagnostic(&[]),
        "socket path is already in use; stop the gateway or program using it, or choose another socketPath",
    );
}

#[test]
fn startup_and_control_failures_print_one_plain_line() {
    let mut fixture = Fixture::new();
    let config = fixture.directory.join("config");
    fs::write(&config, br#"{"machineId":"alpha","bogus":1}"#).expect("invalid config");
    plain(
        &fixture.diagnostic(&["--managed"]),
        "invalid gateway configuration; check it against the configuration table in the gateway README",
    );
    fs::write(&config, serde_json::to_vec(&json!({"machineId":"alpha","socketPath":fixture.directory.join("s"),"scopeIds":["team"],"policies":[]})).expect("config JSON")).expect("valid config");
    let restart = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--request-restart")
        .arg(&config)
        .output()
        .expect("restart CLI");
    assert!(!restart.status.success(), "nothing to restart");
    plain(
        &String::from_utf8_lossy(&restart.stderr),
        "no gateway is running for this socket; nothing to restart",
    );
    let path = fixture.directory.join("setup.lock");
    let mut owner = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--setup-lock")
        .arg(&path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("setup lock owner");
    let mut line = String::new();
    BufReader::new(owner.stdout.take().expect("lock stdout"))
        .read_line(&mut line)
        .expect("lock ready");
    let conflict = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--setup-lock")
        .arg(&path)
        .stdin(Stdio::null())
        .output()
        .expect("conflicting lock");
    assert!(!conflict.status.success(), "contention fails promptly");
    plain(
        &String::from_utf8_lossy(&conflict.stderr),
        "another Pi is changing the setup; wait for it to finish, then try again",
    );
    drop(owner.stdin.take());
    owner.wait().expect("EOF release");
}

#[test]
fn an_unsafe_socket_folder_is_refused_with_the_reason() {
    let mut fixture = Fixture::new();
    let open = fixture.directory.join("open");
    let real = fixture.directory.join("real");
    let link = fixture.directory.join("link");
    for (folder, mode) in [(&open, 0o755), (&real, 0o700), (&real.join("inner"), 0o700)] {
        fs::create_dir(folder).expect("fixture directory");
        fs::set_permissions(folder, fs::Permissions::from_mode(mode)).expect("fixture mode");
    }
    std::os::unix::fs::symlink(&real, &link).expect("symlink fixture");
    for (folder, refusal) in [
        (
            open,
            "the folder holding the socket or lock must be yours with mode 0700; run chmod 700 on it, or use another path",
        ),
        (
            link.join("inner"),
            "a folder above the socket or lock is a link, or others can write to it; use a private path with no links",
        ),
    ] {
        fs::write(
            fixture.directory.join("config"),
            serde_json::to_vec(&json!({"machineId":"alpha","socketPath":folder.join("s"),"scopeIds":["team"],"policies":[]}))
                .expect("config JSON"),
        )
        .expect("fixture config");
        plain(&fixture.diagnostic(&["--managed"]), refusal);
        plain(&fixture.diagnostic(&[]), refusal);
    }
}

#[test]
fn a_socket_path_in_a_shared_folder_is_refused_before_a_lock_is_made() {
    let mut fixture = Fixture::new();
    let shared = fixture.directory.join("shared");
    let private = shared.join("private");
    fs::create_dir_all(&private).expect("folders");
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).expect("shared folder");
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700)).expect("private folder");
    let socket = format!("{}/", private.display());
    fs::write(
        fixture.directory.join("config"),
        serde_json::to_vec(
            &json!({"machineId":"alpha","socketPath":socket,"scopeIds":["team"],"policies":[]}),
        )
        .expect("config JSON"),
    )
    .expect("write config");
    plain(
        &fixture.diagnostic(&["--managed"]),
        "the folder holding the socket or lock must be yours with mode 0700; run chmod 700 on it, or use another path",
    );
    assert_eq!(fs::read_dir(&private).expect("private folder").count(), 0);
}

#[test]
fn a_lock_file_that_is_not_private_is_refused() {
    let mut fixture = Fixture::new();
    let lock = fixture.directory.join("s.managed.lock");
    let refusal = "managed lock file is not a private file you own; give it your ownership and mode 0600, and never delete it";
    fs::write(&lock, b"").expect("fixture lock");
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o644)).expect("readable lock");
    plain(&fixture.diagnostic(&["--managed"]), refusal);
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o600)).expect("private lock");
    fs::hard_link(&lock, fixture.directory.join("second-name")).expect("second name");
    plain(&fixture.diagnostic(&["--managed"]), refusal);
}
