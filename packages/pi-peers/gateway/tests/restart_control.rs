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
    BeforeRead,
    WrongRequest,
    PartialBody,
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
    let bytes = if matches!(reply, Reply::PartialBody) {
        &body.as_bytes()[..body.len() / 2]
    } else {
        body.as_bytes()
    };
    stream.write_all(bytes).await.unwrap();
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
        let output = if matches!(response, Reply::BeforeRead) {
            drop(stream);
            child.wait_with_output().await.unwrap()
        } else {
            let request = receive_request(&mut stream).await;
            reply(&mut stream, &request, response).await;
            let output = child.wait_with_output().await.unwrap();
            assert_eq!(stream.read(&mut [0]).await.unwrap(), 0, "no second request");
            output
        };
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
        matches!(response, Reply::BeforeRead) || stderr.contains("outcome is uncertain"),
        "outcome must be uncertain: {response:?}: {stderr}"
    );
}

#[hegel::test(support::property_settings(160, 29_111))]
fn lost_or_malformed_restart_ack_never_replays(tc: hegel::TestCase) {
    let response = tc.draw(hegel::generators::sampled_from(vec![
        Reply::BeforeRead,
        Reply::Closed,
        Reply::PartialBody,
        Reply::WrongRequest,
        Reply::ExtraByte,
    ]));
    tc.note(&format!("restart reply cut: {response:?}"));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("fixture runtime")
        .block_on(async { assert_uncertain(response, &run_restart(response).await) });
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

fn restart_frame(expected: Option<&str>, version: u8) -> Value {
    let mut frame = json!({"v":version,"op":"gateway.restart","rid":"1".repeat(32)});
    if let Some(expected) = expected {
        frame["expectedMachineId"] = json!(expected);
    }
    frame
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

async fn assert_acceptance(lifetime: Lifetime, machine: &str, request: &Value) {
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
    let reply = exchange(&mut requester, request).await;

    if lifetime == Lifetime::Managed && request["expectedMachineId"] == machine {
        assert_eq!(
            reply,
            Some(
                json!({"v":request["v"],"op":"result","rid":request["rid"],"forOp":"gateway.restart","outcome":{"tag":"ok","value":{}}})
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
    let generated = draw_name(&tc);
    let machine = match tc.draw(gs::integers::<u8>().max_value(2)) {
        0 => generated[..1].to_owned(),
        1 => format!("{generated:z<32}"),
        _ => generated,
    };
    let requested = match tc.draw(gs::integers::<u8>().max_value(6)) {
        0 => Some(machine.clone()),
        1 => Some(draw_name(&tc)),
        2 => Some(machine.to_ascii_uppercase()),
        3 => Some(format!("{machine:z<33}")),
        4 => Some(String::new()),
        5 => None,
        _ => Some(tc.draw(gs::text())),
    };
    let version = tc.draw(gs::sampled_from(vec![1, 2]));
    let frame = restart_frame(requested.as_deref(), version);
    let lifetime = tc.draw(gs::sampled_from(vec![Lifetime::Managed, Lifetime::Manual]));
    tc.note(&format!(
        "lifetime={lifetime:?}, machine={machine:?}, request={frame}"
    ));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("fixture runtime")
        .block_on(async {
            timeout(
                Duration::from_secs(3),
                assert_acceptance(lifetime, &machine, &frame),
            )
            .await
            .expect("bounded restart exchange");
        });
}

#[hegel::test(support::property_settings(160, 23_401))]
fn remote_links_cannot_request_a_local_restart(tc: hegel::TestCase) {
    let machine = draw_name(&tc);
    let version = tc.draw(hegel::generators::sampled_from(vec![1, 2]));
    let frame = restart_frame(Some(&machine), version).to_string();
    assert!(
        pi_gateway::wire::decode_body(frame.as_bytes(), pi_gateway::wire::Role::LocalClient)
            .is_ok()
    );
    assert!(
        pi_gateway::wire::decode_body(frame.as_bytes(), pi_gateway::wire::Role::RemoteLink)
            .is_err()
    );
}

#[tokio::test]
async fn helper_refuses_a_separately_bound_replacement_with_a_different_id() {
    let directory = Directory::new();
    let socket = directory.0.join("s");
    let reviewed = directory.0.join("reviewed");
    let replacement = directory.0.join("replacement");
    let config = |machine| {
        json!({"machineId":machine,"socketPath":socket,"scopeIds":["team"],"policies":[]})
            .to_string()
    };
    fs::write(&reviewed, config("alpha")).unwrap();
    fs::write(&replacement, config("bravo")).unwrap();
    drop(UnixListener::bind(&socket).unwrap());
    fs::remove_file(&socket).unwrap();
    let daemon =
        pi_gateway::daemon::Daemon::bind(pi_gateway::config::Config::read(&replacement).unwrap())
            .unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = tokio::spawn(daemon.run_managed(async {
        let _result = stopped.await;
    }));
    let output = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .arg("--request-restart")
        .arg(&reviewed)
        .env_clear()
        .env("HOME", &directory.0)
        .kill_on_drop(true)
        .output()
        .await
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(output.stdout, Vec::<u8>::new());
    let mut participant = UnixStream::connect(&socket).await.unwrap();
    let nonce = "3".repeat(32);
    let reply = exchange(&mut participant, &json!({"v":2,"op":"register","rid":"2".repeat(32),"sessionId":"survivor","runtimeNonce":nonce,"scopeIds":["team"],"label":"participant"})).await;
    assert_eq!(
        reply.unwrap()["outcome"]["value"]["peer"]["machineId"],
        "bravo"
    );
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
}
