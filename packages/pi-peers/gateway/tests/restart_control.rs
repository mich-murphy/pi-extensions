#![doc = "Restart client connection and reply checks."]

use std::fs::{self, DirBuilder};
use std::io;
use std::os::unix::fs::DirBuilderExt as _;
use std::path::PathBuf;
use std::process::{Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::Command;
use tokio::time::timeout;

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = fs::canonicalize("/tmp").unwrap().join(format!(
            "pi-restart-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Copy, Debug)]
enum Reply {
    WrongRequest,
    ExtraByte,
    Closed,
}

async fn receive_request(stream: &mut UnixStream) -> Value {
    let length = stream.read_u32().await.unwrap();
    assert!((1..=1024).contains(&length), "restart request size");
    let mut body = vec![0; usize::try_from(length).unwrap()];
    stream.read_exact(&mut body).await.unwrap();
    let request: Value = serde_json::from_slice(&body).unwrap();
    let rid = request["rid"].as_str().expect("request id");
    assert_ne!(rid, "");
    assert_eq!(
        request,
        json!({"v":1,"op":"gateway.restart","rid":rid,"expectedMachineId":"alpha"})
    );
    request
}

async fn reply(stream: &mut UnixStream, request: &Value, reply: Reply) {
    if matches!(reply, Reply::Closed) {
        stream.shutdown().await.unwrap();
        return;
    }
    let rid = match reply {
        Reply::WrongRequest => &json!("another-request"),
        _ => &request["rid"],
    };
    let body = json!({"v":1,"op":"result","rid":rid,"forOp":"gateway.restart","outcome":{"tag":"ok","value":{}}}).to_string();
    stream
        .write_u32(u32::try_from(body.len()).unwrap())
        .await
        .unwrap();
    stream.write_all(body.as_bytes()).await.unwrap();
    if matches!(reply, Reply::ExtraByte) {
        stream.write_u8(b'x').await.unwrap();
    }
    stream.shutdown().await.unwrap();
}

async fn run_restart(response: Reply) -> Output {
    let directory = Directory::new();
    let socket = directory.0.join("s");
    let config = directory.0.join("config");
    fs::write(
        &config,
        json!({"machineId":"alpha","socketPath":socket,"scopeIds":["team"],"policies":[]})
            .to_string(),
    )
    .unwrap();
    let listener = UnixListener::bind(socket).expect("listener ready before restart");
    let child = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--request-restart")
        .arg(config)
        .env_clear()
        .env("HOME", &directory.0)
        .env("XDG_STATE_HOME", &directory.0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    timeout(Duration::from_secs(5), async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = receive_request(&mut stream).await;
        reply(&mut stream, &request, response).await;
        let output = child.wait_with_output().await.unwrap();
        assert_eq!(stream.read(&mut [0]).await.unwrap(), 0, "no second request");
        assert_eq!(
            listener.into_std().unwrap().accept().unwrap_err().kind(),
            io::ErrorKind::WouldBlock,
            "no second connection"
        );
        output
    })
    .await
    .expect("restart connection and exit deadline")
}

fn assert_uncertain(response: Reply, output: &Output) {
    assert_eq!(
        output.status.code(),
        Some(1),
        "{response:?}: no confirmed restart"
    );
    assert!(output.stdout.is_empty(), "{response:?}: no success output");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("outcome is uncertain"),
        "outcome must be uncertain: {response:?}: {stderr}"
    );
}

#[tokio::test]
async fn wrong_reply_or_extra_byte_leaves_restart_uncertain() {
    for response in [Reply::WrongRequest, Reply::ExtraByte] {
        assert_uncertain(response, &run_restart(response).await);
    }
}

#[tokio::test]
async fn connection_closed_before_reply_leaves_restart_uncertain() {
    assert_uncertain(Reply::Closed, &run_restart(Reply::Closed).await);
}

mod support;

fn draw_name(tc: &hegel::TestCase) -> String {
    use hegel::generators as gs;
    let lower = "abcdefghijklmnopqrstuvwxyz";
    let mut name = tc.draw(gs::text().alphabet(lower).min_size(1).max_size(1));
    name.push_str(
        &tc.draw(
            gs::text()
                .alphabet("abcdefghijklmnopqrstuvwxyz0123456789-")
                .max_size(31),
        ),
    );
    name
}

fn restart_frame(expected: &str, rid: &str) -> Value {
    json!({"v":1,"op":"gateway.restart","rid":rid,"expectedMachineId":expected})
}

async fn exchange(stream: &mut UnixStream, frame: &Value) -> Option<Value> {
    let body = serde_json::to_vec(frame).expect("fixture JSON");
    stream
        .write_u32(u32::try_from(body.len()).expect("bounded frame"))
        .await
        .expect("request header");
    stream.write_all(&body).await.expect("request body");
    let length = match stream.read_u32().await {
        Ok(length) => length,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset
            ) =>
        {
            return None;
        }
        Err(error) => panic!("unexpected restart socket error: {error}"),
    };
    let mut bytes =
        vec![0; pi_gateway::wire::body_length(length.to_be_bytes()).expect("valid frame")];
    stream.read_exact(&mut bytes).await.expect("reply body");
    Some(serde_json::from_slice(&bytes).expect("valid reply JSON"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lifetime {
    Managed,
    Manual,
}

async fn assert_acceptance(lifetime: Lifetime, machine: &str, expected: &str) {
    use pi_gateway::{config::Config, daemon::Daemon};
    let directory = Directory::new();
    let socket = directory.0.join("s");
    let config = Config::parse(
        &serde_json::to_vec(
            &json!({"machineId":machine,"socketPath":socket,"scopeIds":["team"],"policies":[]}),
        )
        .expect("configuration JSON"),
    )
    .expect("valid daemon config");
    let daemon = Daemon::bind(config).expect("isolated socket");
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let shutdown = async {
        let _result = stopped.await;
    };
    let running = tokio::spawn(async move {
        match lifetime {
            Lifetime::Managed => daemon.run_managed(shutdown).await,
            Lifetime::Manual => daemon.run(shutdown).await,
        }
    });
    let mut requester = UnixStream::connect(&socket).await.expect("restart socket");
    let rid = "1".repeat(32);
    let reply = exchange(&mut requester, &restart_frame(expected, &rid)).await;

    if lifetime == Lifetime::Managed && machine == expected {
        assert_eq!(
            reply,
            Some(
                json!({"v":1,"op":"result","rid":rid,"forOp":"gateway.restart","outcome":{"tag":"ok","value":{}}})
            )
        );
        running
            .await
            .expect("daemon task")
            .expect("acknowledged restart exits cleanly");
    } else {
        assert_eq!(reply, None, "a refused restart has no acknowledgement");
        let mut participant = UnixStream::connect(&socket)
            .await
            .expect("daemon still listens");
        let nonce = "3".repeat(32);
        let registered = exchange(&mut participant, &json!({"v":2,"op":"register","rid":"2".repeat(32),"sessionId":"after-refusal","runtimeNonce":nonce,"scopeIds":["team"],"label":"participant"})).await;
        assert_eq!(
            registered.expect("daemon still serves")["outcome"]["value"]["peer"],
            json!({"machineId":machine,"sessionId":"after-refusal","runtimeNonce":nonce})
        );
        stop.send(()).expect("daemon still running after refusal");
        running
            .await
            .expect("daemon task")
            .expect("clean fixture shutdown");
    }
}

#[hegel::test(support::property_settings(200, 72_681))]
fn restart_requires_a_managed_daemon_and_exact_machine_id(tc: hegel::TestCase) {
    use hegel::generators as gs;
    let machine = draw_name(&tc);
    let expected = match tc.draw(gs::integers::<u8>().max_value(4)) {
        0 => machine.clone(),
        1 => draw_name(&tc),
        2 => machine.to_ascii_uppercase(),
        3 => format!("{machine}."),
        _ => tc.draw(gs::text()),
    };
    let lifetime = tc.draw(gs::sampled_from(vec![Lifetime::Managed, Lifetime::Manual]));
    tc.note(&format!(
        "lifetime={lifetime:?}, machine={machine:?}, expected={expected:?}"
    ));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("fixture runtime")
        .block_on(async {
            timeout(
                Duration::from_secs(3),
                assert_acceptance(lifetime, &machine, &expected),
            )
            .await
            .expect("bounded restart exchange");
        });
}
