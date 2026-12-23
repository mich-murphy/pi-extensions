//! Real gateways identified through a fake `tailscale` CLI over plain loopback TCP.
//!
//! Each gateway gets an owner-only directory holding its config, socket and a fake CLI script
//! that answers `status` and `whois` from JSON files beside it, exactly as tailscaled would; no
//! check is bypassed. Linking needs two loopback addresses with distinct sources, which only
//! Linux gives: the listener's node is 127.0.0.2 and a connection to it comes from 127.0.0.1.
//! Those tests are Linux-only (CI runs on Ubuntu); the rest run on every OS.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

const SCRIPT: &str = r#"#!/bin/sh
d=$(dirname "$0")
if [ -f "$d/delay" ]; then sleep "$(cat "$d/delay")"; fi
case "$1 $2 $3" in
"status --json --peers=false") f="$d/status.json" ;;
"whois --json "*) f="$d/whois-$3.json" ;;
*) echo "unexpected arguments" >&2; exit 2 ;;
esac
if [ -f "$f" ]; then cat "$f"; exit 0; fi
echo "no match for IP:port" >&2
exit 1
"#;

static NEXT: AtomicU64 = AtomicU64::new(1);

struct Gateway {
    name: &'static str,
    directory: PathBuf,
    child: Option<Child>,
    bound: Option<SocketAddr>,
}
impl Gateway {
    /// An owner-only directory with a fake CLI whose own node is `name` at `ip`.
    fn new(name: &'static str, ip: &str) -> Self {
        let directory = PathBuf::from("/tmp")
            .canonicalize()
            .expect("canonical temporary directory")
            .join(format!(
                "pi-ts-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&directory).expect("isolated directory");
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .expect("owner-only directory");
        let gateway = Self {
            name,
            directory,
            child: None,
            bound: None,
        };
        gateway.file("tailscale.body", SCRIPT);
        let copied = Command::new("/bin/cp")
            .arg(gateway.path("tailscale.body"))
            .arg(gateway.path("tailscale"))
            .status()
            .expect("cp the fake CLI");
        assert!(copied.success(), "cp the fake CLI");
        fs::set_permissions(gateway.path("tailscale"), fs::Permissions::from_mode(0o700))
            .expect("owner-only fake CLI");
        gateway.file(
            "status.json",
            &json!({"BackendState":"Running","MagicDNSSuffix":"example.ts.net","Self":{"ID":format!("n-{name}"),"DNSName":format!("{name}.example.ts.net."),"TailscaleIPs":[ip]},"CurrentTailnet":{"MagicDNSSuffix":"example.ts.net"}}).to_string(),
        );
        gateway
    }
    fn path(&self, name: &str) -> PathBuf {
        self.directory.join(name)
    }
    fn file(&self, name: &str, contents: &str) {
        fs::write(self.path(name), contents).expect("fixture file");
    }
    /// whois answers for `ip`: the node `name`, holding `caps` toward this node.
    fn knows(&self, name: &str, ip: &str, caps: &Value) {
        let tmp = format!("whois-{ip}.tmp");
        self.file(
            &tmp,
            &json!({"Node":{"ID":7,"StableID":format!("n-{name}"),"Name":format!("{name}.example.ts.net."),"Addresses":[format!("{ip}/32")],"Tags":["tag:dev"]},"UserProfile":{"LoginName":"tagged-devices"},"CapMap":{"github.com/mich-murphy/cap/pi-peers":caps}}).to_string(),
        );
        fs::rename(self.path(&tmp), self.path(&format!("whois-{ip}.json")))
            .expect("replace whois fixture");
    }
    fn remote(&self, mode: &str, address: &str) -> Value {
        self.remote_with(mode, address, json!({}))
    }
    fn remote_with(&self, mode: &str, address: &str, extra: Value) -> Value {
        let mut remote =
            json!({"endpoint":{"mode":mode,"address":address},"tailscale":self.path("tailscale")});
        if let (Some(target), Value::Object(extra)) = (remote.as_object_mut(), extra) {
            target.extend(extra);
        }
        remote
    }
    /// Writes the config: local grants on both scopes, and `remote` if given.
    fn config(&self, remote: Option<Value>) -> PathBuf {
        let mut config = json!({"machineId":self.name,"socketPath":self.path("s"),"scopeIds":["team","private"],"policies":[{"machineId":self.name,"scopeId":"team","permissions":["discover","push"]},{"machineId":self.name,"scopeId":"private","permissions":["discover","push"]}]});
        if let Some(remote) = remote {
            config["remote"] = remote;
        }
        self.write_config(&config)
    }
    fn write_config(&self, config: &Value) -> PathBuf {
        let path = self.path("config.json");
        fs::write(&path, serde_json::to_vec(config).expect("config JSON")).expect("config");
        path
    }
    fn run(&self, args: &[&str]) -> std::process::Output {
        Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
            .args(args)
            .arg(self.path("config.json"))
            .output()
            .expect("gateway command")
    }
    fn start(&mut self, args: &[&str], remote: Option<Value>) {
        let config = self.config(remote);
        let stderr = fs::File::create(self.path("stderr.log")).expect("stderr log");
        let mut child = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
            .args(args)
            .arg("--config")
            .arg(&config)
            .stdout(Stdio::piped())
            .stderr(stderr)
            .spawn()
            .expect("gateway process");
        let mut ready = String::new();
        BufReader::new(child.stdout.take().expect("stdout"))
            .read_line(&mut ready)
            .expect("readiness line");
        assert!(!ready.is_empty(), "no readiness: {}", self.stderr());
        let parsed: Value = serde_json::from_str(&ready).expect("ready JSON");
        assert_eq!(parsed["event"], "ready", "foreground readiness");
        self.bound = parsed["remoteListenAddress"]
            .as_str()
            .map(|address| address.parse().expect("bound address"));
        self.child = Some(child);
    }
    fn address(&self) -> SocketAddr {
        self.bound.expect("a listener reports its bound address")
    }
    fn connect(&self) -> UnixStream {
        let stream = UnixStream::connect(self.path("s")).expect("local socket");
        stream
            .set_read_timeout(Some(Duration::from_secs(8)))
            .expect("read timeout");
        stream
            .set_write_timeout(Some(Duration::from_secs(3)))
            .expect("write timeout");
        stream
    }
    fn stderr(&self) -> String {
        fs::read_to_string(self.path("stderr.log")).unwrap_or_default()
    }
    /// Waits up to 3 s for the audit log to contain `text`; the routing loop writes it after the
    /// connection it describes was already closed.
    fn logged(&self, text: &str) -> bool {
        self.logged_within(text, Duration::from_secs(3))
    }
    fn logged_within(&self, text: &str, within: Duration) -> bool {
        let end = std::time::Instant::now() + within;
        loop {
            if self.stderr().contains(text) {
                return true;
            }
            if std::time::Instant::now() >= end {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    fn stop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop();
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn rid(n: u32) -> String {
    format!("{n:032x}")
}
fn write(stream: &mut impl Write, value: &Value) {
    let bytes = serde_json::to_vec(value).expect("frame JSON");
    let length = u32::try_from(bytes.len()).expect("bounded frame");
    stream.write_all(&length.to_be_bytes()).expect("header");
    stream.write_all(&bytes).expect("body");
}
fn read_any(stream: &mut UnixStream) -> Value {
    let mut header = [0; 4];
    stream.read_exact(&mut header).expect("frame header");
    let mut body = vec![0; pi_gateway::wire::body_length(header).expect("frame length")];
    stream.read_exact(&mut body).expect("frame body");
    pi_gateway::wire::decode_body(&body, pi_gateway::wire::Role::AdapterDelivery)
        .expect("valid frame")
}
/// The next frame that is not a pushed `link.state`.
fn read(stream: &mut UnixStream) -> Value {
    loop {
        let frame = read_any(stream);
        if frame["op"] != "link.state" {
            return frame;
        }
    }
}
fn register(stream: &mut UnixStream, session: &str, n: u32) -> Value {
    write(
        stream,
        &json!({"v":2,"op":"register","rid":rid(n),"sessionId":session,"runtimeNonce":rid(n + 1000),"scopeIds":["team","private"],"label":session}),
    );
    let result = read(stream);
    assert_eq!(result["outcome"]["tag"], "ok", "registration succeeds");
    result["outcome"]["value"]["peer"].clone()
}

#[test]
fn diagnose_reports_the_tailscale_self_peer_and_caps_without_linking() {
    let alpha = Gateway::new("alpha", "127.0.0.1");
    alpha.knows(
        "beta",
        "127.0.0.2",
        &json!([{"scopes":["team"],"allow":["reply","discover"]},{"scopes":["*"],"allow":["push"]}]),
    );
    alpha.config(Some(alpha.remote("connect", "127.0.0.2:7443")));
    let diagnose = || -> Value {
        let output = alpha.run(&["--diagnose"]);
        assert!(output.status.success(), "{output:?}");
        serde_json::from_slice(&output.stdout).expect("diagnose JSON")
    };
    assert_eq!(
        diagnose(),
        json!({"version":1,"machineId":"alpha","remote":{"state":"configured","trust":"tailscale","endpoint":{"mode":"connect","address":"127.0.0.2:7443"},"self":{"name":"alpha","stableId":"n-alpha","addresses":["127.0.0.1"]},"peer":{"name":"beta","stableId":"n-beta","tags":["tag:dev"],"allow":[{"scope":"team","actions":["discover","reply"]}]}}})
    );
    fs::remove_file(alpha.path("whois-127.0.0.2.json")).expect("forget beta");
    assert_eq!(
        diagnose()["remote"],
        json!({"state":"degraded","reason":"not-tailnet-address"})
    );
    alpha.config(Some(alpha.remote("listen", "127.0.0.1:7443")));
    assert_eq!(diagnose()["remote"]["state"], "configured");
    alpha.config(Some(alpha.remote("listen", "127.0.0.3:7443")));
    assert_eq!(diagnose()["remote"]["reason"], "not-tailnet-address");
    alpha.config(None);
    assert_eq!(diagnose()["remote"], json!({"state":"disabled"}));
}

#[test]
fn diagnose_reports_both_names_when_own_name_has_changed() {
    let laptop = Gateway::new("laptop", "127.0.0.1");
    laptop.file(
        "status.json",
        &json!({"BackendState":"Running","MagicDNSSuffix":"example.ts.net","Self":{"ID":"n-laptop","DNSName":"studio.example.ts.net.","TailscaleIPs":["127.0.0.1"]}}).to_string(),
    );
    for (mode, address) in [("connect", "127.0.0.2:7443"), ("listen", "127.0.0.1:7443")] {
        laptop.config(Some(laptop.remote(mode, address)));
        let output = laptop.run(&["--diagnose"]);
        assert!(output.status.success(), "{output:?}");
        let report: Value = serde_json::from_slice(&output.stdout).expect("diagnose JSON");
        assert_eq!(
            report,
            json!({"version":1,"machineId":"laptop","remote":{"state":"degraded","reason":"own-name","self":{"name":"studio"}}}),
            "{mode}"
        );
    }
}

/// Opening the listener outside a Tokio runtime panics, so an error shows it was never opened.
#[test]
fn an_unsafe_socket_folder_is_refused_before_the_remote_listener_opens() {
    let alpha = Gateway::new("alpha", "127.0.0.1");
    let open = alpha.path("open");
    fs::create_dir(&open).expect("fixture directory");
    fs::set_permissions(&open, fs::Permissions::from_mode(0o755)).expect("fixture mode");
    let config = json!({"machineId":"alpha","socketPath":open.join("s"),"scopeIds":["team"],"policies":[],"remote":alpha.remote("listen", "127.0.0.1:0")});
    let config = pi_gateway::config::Config::parse(&serde_json::to_vec(&config).expect("config"))
        .expect("valid config");
    let error = pi_gateway::daemon::Daemon::bind(config).expect_err("unsafe folder");
    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
}

#[test]
fn an_untrusted_or_missing_cli_degrades_the_remote_but_local_sessions_still_work() {
    for case in ["missing", "writable"] {
        let mut alpha = Gateway::new("alpha", "127.0.0.1");
        let mut remote = alpha.remote("connect", "127.0.0.2:7443");
        if case == "missing" {
            remote["tailscale"] = json!(alpha.path("absent"));
        } else {
            fs::set_permissions(alpha.path("tailscale"), fs::Permissions::from_mode(0o722))
                .expect("group/world-writable fake");
        }
        alpha.start(&[], Some(remote));
        assert!(
            alpha
                .stderr()
                .contains("remote degraded: tailscale-missing"),
            "{case}: {}",
            alpha.stderr()
        );
        let mut first = alpha.connect();
        let mut second = alpha.connect();
        register(&mut first, "first", 1);
        let to = register(&mut second, "second", 2);
        write(
            &mut first,
            &json!({"v":2,"op":"send","rid":rid(3),"to":to,"scopeId":"team","budgetMs":15000,"message":{"id":rid(4),"kind":"request","content":"local","format":"text"}}),
        );
        assert_eq!(read(&mut second)["op"], "deliver", "{case}: local routing");
        let output = alpha.run(&["--diagnose"]);
        let report: Value = serde_json::from_slice(&output.stdout).expect("diagnose JSON");
        assert_eq!(
            report["remote"],
            json!({"state":"degraded","reason":"tailscale-missing"})
        );
    }
}

#[test]
fn pre_tailscale_remote_configs_never_start_and_diagnose_names_them_retired() {
    let alpha = Gateway::new("alpha", "127.0.0.1");
    let endpoint = json!({"mode":"listen","address":"127.0.0.1:0"});
    let own = json!({"machineId":"alpha","scopeId":"team","permissions":["discover"]});
    let beta = json!({"machineId":"beta","scopeId":"team","permissions":["discover"]});
    let incoming =
        json!({"machineId":"alpha","scopeId":"team","permissions":["push"],"direction":"incoming"});
    let certificates = json!({"machineId":"beta","endpoint":endpoint,"rootCertificates":["/r.der"],"certificateChain":["/l.der"],"privateKey":"/k.der","crls":["/c.crl"],"revocationState":"/f.json"});
    let keys = json!({"machineId":"beta","endpoint":endpoint,"privateKey":"/k","peerPublicKey":"ab".repeat(32)});
    let current = json!({"endpoint":endpoint});
    for (case, remote, policies) in [
        (
            "0.3.0 certificates",
            Some(&certificates),
            json!([own, beta]),
        ),
        ("pinned keys", Some(&keys), json!([own, beta])),
        ("remote policy", Some(&current), json!([own, beta])),
        ("incoming grant", None, json!([incoming])),
    ] {
        let mut config = json!({"machineId":"alpha","socketPath":alpha.path("s"),"scopeIds":["team"],"policies":policies});
        if let Some(remote) = remote {
            config["remote"] = remote.clone();
        }
        alpha.write_config(&config);
        let started = alpha.run(&["--config"]);
        assert!(!started.status.success(), "{case} never starts");
        assert!(!alpha.path("s").exists(), "{case}: nothing bound");
        let output = alpha.run(&["--diagnose"]);
        assert!(output.status.success(), "{case}: {output:?}");
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).expect("diagnose JSON"),
            json!({"version":1,"machineId":"alpha","remote":{"state":"retired-certificates"}}),
            "{case}"
        );
        config["scopeIds"] = json!(["bad scope"]);
        alpha.write_config(&config);
        assert!(
            !alpha.run(&["--diagnose"]).status.success(),
            "{case}: only the retired parts may be wrong"
        );
    }
    let legacy = json!({"machineId":"alpha","socketPath":alpha.path("s"),"scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["discover"],"direction":"outgoing"}]});
    alpha.write_config(&legacy);
    let output = alpha.run(&["--diagnose"]);
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).expect("diagnose JSON")["remote"],
        json!({"state":"disabled"}),
        "a 0.3.0 local-only config keeps working"
    );
}

#[test]
fn pending_identity_checks_are_bounded_at_four_and_killed_with_the_cli() {
    let mut beta = Gateway::new("beta", "127.0.0.1");
    beta.file("delay", "30");
    let remote = beta.remote("listen", "127.0.0.1:0");
    beta.start(&[], Some(remote));
    let address = beta.address();
    let mut pending: Vec<_> = (0..4)
        .map(|_| TcpStream::connect(address).expect("pending setup"))
        .collect();
    std::thread::sleep(Duration::from_millis(300));
    let mut excess = TcpStream::connect(address).expect("excess connection");
    excess
        .set_read_timeout(Some(Duration::from_millis(1500)))
        .expect("timeout");
    assert_eq!(
        excess.read(&mut [0; 1]).expect("closed, not timed out"),
        0,
        "a fifth pending setup is dropped without running the CLI"
    );
    pending[0]
        .set_read_timeout(Some(Duration::from_secs(4)))
        .expect("timeout");
    assert_eq!(
        pending[0].read(&mut [0; 1]).expect("closed, not timed out"),
        0,
        "a hung CLI is killed at 2 s and the connection refused unread"
    );
    assert!(beta.logged("\"link_refused\""), "{}", beta.stderr());
}

#[cfg(target_os = "linux")]
mod linked;
