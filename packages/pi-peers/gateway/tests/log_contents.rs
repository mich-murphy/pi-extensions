#![doc = "Gateway log lines for local connection limits."]

use std::fs::{self, DirBuilder, File};
use std::os::unix::fs::DirBuilderExt as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::time::timeout;

const LABEL: &str = "receiver-label-not-in-log";
const BODY: &str = "message-body-not-in-log";

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = fs::canonicalize("/tmp").unwrap().join(format!(
            "pi-log-{}-{}",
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

async fn start(directory: &Path) -> Child {
    let socket = directory.join("s");
    let config = directory.join("config");
    fs::write(&config, json!({"machineId":"alpha","socketPath":socket,"scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["push","discover"]}]}).to_string()).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
        .args(["--config"])
        .arg(config)
        .env_clear()
        .env("HOME", directory)
        .env("XDG_STATE_HOME", directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(File::create(directory.join("stderr")).unwrap())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut ready)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&ready).unwrap(),
        json!({"event":"ready","socketPath":socket,"machineId":"alpha"})
    );
    child
}

fn rid(n: u64) -> String {
    format!("{n:032x}")
}

async fn send(connection: &mut UnixStream, frame: &Value) {
    let body = serde_json::to_vec(frame).unwrap();
    connection
        .write_u32(u32::try_from(body.len()).unwrap())
        .await
        .unwrap();
    connection.write_all(&body).await.unwrap();
}

async fn receive(connection: &mut UnixStream) -> Value {
    let length = connection.read_u32().await.unwrap();
    let length = pi_gateway::wire::body_length(length.to_be_bytes()).unwrap();
    let mut body = vec![0; length];
    connection.read_exact(&mut body).await.unwrap();
    serde_json::from_slice(&body).unwrap()
}

async fn register(connection: &mut UnixStream, session: &str) -> Value {
    send(connection, &json!({"v":2,"op":"register","rid":rid(1),"sessionId":session,"runtimeNonce":rid(2),"scopeIds":["team"],"label":LABEL})).await;
    let response = receive(connection).await;
    assert_eq!(response["outcome"]["tag"], "ok");
    response["outcome"]["value"]["peer"].clone()
}

async fn operation_refusals(sender: &mut UnixStream, receiver: &mut UnixStream, target: &Value) {
    for number in 10..20 {
        let id = rid(number);
        let body = format!("{BODY}-{number}");
        send(sender, &json!({"v":2,"op":"send","rid":id,"to":target,"scopeId":"team","budgetMs":15000,"message":{"id":id,"kind":"update","format":"text","content":body}})).await;
        if number < 18 {
            let delivery = receive(receiver).await;
            assert_eq!(delivery["message"]["content"], body);
        } else {
            let result = receive(sender).await;
            assert_eq!(result["rid"], id);
            assert_eq!(result["outcome"]["resource"], "operations");
        }
    }
}

async fn watch_refusals(sender: &mut UnixStream) {
    for number in 20..23 {
        send(
            sender,
            &json!({"v":2,"op":"discover","rid":rid(number),"scopeIds":["team"],"watch":true}),
        )
        .await;
        let result = receive(sender).await;
        assert_eq!(result["rid"], rid(number));
        if number == 20 {
            assert_eq!(result["outcome"]["value"]["watching"], true);
        } else {
            assert_eq!(result["outcome"]["resource"], "watch");
        }
    }
}

/// Returns the current wall time in Unix milliseconds for bounding the event timestamps.
fn wall_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("test clock follows the Unix epoch")
        .as_millis()
}

#[tokio::test]
async fn local_limit_log_lines_coalesce_without_message_content() {
    let directory = Directory::new();
    timeout(Duration::from_secs(5), async {
        let started_at = wall_millis();
        let mut child = start(&directory.0).await;
        let mut receiver = UnixStream::connect(directory.0.join("s")).await.unwrap();
        let mut sender = UnixStream::connect(directory.0.join("s")).await.unwrap();
        let target = register(&mut receiver, "receiver").await;
        register(&mut sender, "sender").await;
        operation_refusals(&mut sender, &mut receiver, &target).await;
        watch_refusals(&mut sender).await;
        child.kill().await.unwrap();
        let ended_at = wall_millis();
        let stderr = fs::read_to_string(directory.0.join("stderr")).unwrap();
        for marker in [BODY, LABEL, directory.0.to_str().unwrap()] {
            assert!(
                !stderr.contains(marker),
                "log line contains fixture content: {stderr}"
            );
        }
        let lines: Vec<Value> = stderr
            .lines()
            .map(|line| {
                let mut event: Value = serde_json::from_str(line).expect("JSON event line");
                let ts = event
                    .as_object_mut()
                    .expect("event object")
                    .remove("ts")
                    .and_then(|ts| ts.as_u64())
                    .expect("event timestamp as integer Unix milliseconds");
                assert!(
                    (started_at..=ended_at).contains(&u128::from(ts)),
                    "timestamp {ts} outside the gateway run ({started_at}..={ended_at})"
                );
                event
            })
            .collect();
        assert_eq!(
            lines,
            [
                json!({"event":"overloaded","resource":"operations","op":"send"}),
                json!({"event":"overloaded","resource":"watch","op":"discover"})
            ]
        );
    })
    .await
    .expect("gateway log fixture deadline");
}
