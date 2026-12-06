#![doc = "Generated local routing journeys against the real gateway loop over Unix sockets."]

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use hegel::{TestCase, generators as gs};
use pi_gateway::config::Config;
use pi_gateway::daemon::Daemon;
use pi_gateway::wire::{Role, body_length, decode_body};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::UnixStream;
use tokio::sync::oneshot;

#[path = "support/reach.rs"]
mod reach;
mod support;

#[path = "support/socket_directory.rs"]
mod socket_directory;
use socket_directory::Directory;
const SCOPES: [&str; 2] = ["team", "other"];

#[derive(Clone, Copy)]
enum Clock {
    Paused,
    Real,
}

fn runtime(clock: Clock) -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(matches!(clock, Clock::Paused))
        .build()
        .expect("local routing runtime")
}

async fn isolated<F, T>(path: &Path, journey: impl FnOnce(PathBuf) -> F) -> T
where
    F: Future<Output = T>,
{
    let socket = path.join("s");
    let config = json!({"machineId":"alpha","socketPath":socket,"scopeIds":SCOPES,
        "policies":SCOPES.map(|scope| json!({"machineId":"alpha","scopeId":scope,"permissions":["push","discover"]}))});
    let daemon =
        Daemon::bind(Config::parse(config.to_string().as_bytes()).expect("fixture config"))
            .expect("isolated daemon bind");
    let (stop, shutdown) = oneshot::channel();
    let (result, daemon_result) = tokio::join!(
        async move {
            let result = tokio::time::timeout(Duration::from_secs(20), journey(socket)).await;
            let _ = stop.send(());
            result
        },
        daemon.run(async {
            let _ = shutdown.await;
        })
    );
    daemon_result.expect("clean gateway shutdown");
    result.expect("local journey must settle before its timeout")
}

fn rid(n: u64) -> String {
    format!("{n:032x}")
}
fn peer(session: &str, nonce: u64) -> Value {
    json!({"machineId":"alpha","sessionId":session,"runtimeNonce":rid(nonce)})
}

async fn write(stream: &mut UnixStream, value: &Value) {
    let bytes = value.to_string().into_bytes();
    stream
        .write_u32(bytes.len().try_into().expect("bounded fixture bytes"))
        .await
        .expect("write frame prefix");
    stream.write_all(&bytes).await.expect("write frame body");
}

async fn read(stream: &mut UnixStream) -> Value {
    let header = stream.read_u32().await.expect("read gateway frame prefix");
    let mut body = vec![0; body_length(header.to_be_bytes()).expect("bounded frame prefix")];
    stream
        .read_exact(&mut body)
        .await
        .expect("read gateway frame body");
    decode_body(&body, Role::AdapterDelivery).expect("gateway emits a valid adapter frame")
}

async fn ask(stream: &mut UnixStream, request: &Value) -> Value {
    write(stream, request).await;
    let result = read(stream).await;
    assert_eq!(
        result["op"], "result",
        "unexpected unsolicited frame before response: {result}"
    );
    assert_eq!(
        result["rid"], request["rid"],
        "result must use its caller RID"
    );
    assert_eq!(result["forOp"], request["op"]);
    result["outcome"].clone()
}

async fn roster(stream: &mut UnixStream) -> Vec<String> {
    let outcome = ask(
        stream,
        &json!({"v":2,"op":"discover","rid":rid(3),"scopeIds":SCOPES,"watch":false}),
    )
    .await;
    let mut peers: Vec<_> = outcome["value"]["peers"]
        .as_array()
        .expect("roster snapshot")
        .iter()
        .map(Value::to_string)
        .collect();
    peers.sort();
    peers
}

async fn connect(socket: &Path) -> UnixStream {
    UnixStream::connect(socket)
        .await
        .expect("local Unix socket")
}

async fn register(
    stream: &mut UnixStream,
    session: &str,
    nonce: u64,
    label: &str,
    scopes: &[&str],
) -> Value {
    ask(
        stream,
        &json!({"v":2,"op":"register","rid":rid(1),"sessionId":session,
        "runtimeNonce":rid(nonce),"label":label,"scopeIds":scopes}),
    )
    .await
}

struct Registration {
    owner: usize,
    nonce: u64,
    label: &'static str,
    scopes: Vec<&'static str>,
}

type Owners = BTreeMap<usize, Value>;

async fn apply_registration(stream: &mut UnixStream, owners: &mut Owners, step: &Registration) {
    let identity = peer("contested", step.nonce);
    let joined: Vec<_> = step
        .scopes
        .iter()
        .copied()
        .filter(|scope| SCOPES.contains(scope))
        .collect();
    let expected = if owners.contains_key(&step.owner)
        || owners.values().any(|entry| entry["peer"] == identity)
    {
        json!({"tag":"error","code":"already_registered"})
    } else if joined.is_empty() {
        json!({"tag":"error","code":"forbidden"})
    } else {
        owners.insert(
            step.owner,
            json!({"peer":identity,"label":step.label,"scopeIds":joined}),
        );
        json!({"tag":"ok","value":{"peer":identity,"scopeIds":joined}})
    };
    assert_eq!(
        register(stream, "contested", step.nonce, step.label, &step.scopes).await,
        expected
    );
}

async fn assert_roster(observer: &mut UnixStream, owners: &Owners) {
    let mut expected: Vec<_> = owners.values().map(Value::to_string).collect();
    expected
        .push(json!({"peer":peer("observer",0),"label":"observer","scopeIds":SCOPES}).to_string());
    expected.sort();
    assert_eq!(
        roster(observer).await,
        expected,
        "only the modeled live owners appear in the roster"
    );
}

async fn registrations(socket: PathBuf, steps: &[Registration], close_after: usize) {
    let (mut observer, _) = joined(&socket, "observer", 0).await;
    let mut clients = [
        connect(&socket).await,
        connect(&socket).await,
        connect(&socket).await,
    ];
    let mut owners = Owners::new();
    for (i, step) in steps.iter().enumerate() {
        if i == close_after {
            let stream = &mut clients[0];
            assert_eq!(
                ask(stream, &json!({"v":2,"op":"close","rid":rid(4)})).await["tag"],
                "ok"
            );
            owners.remove(&0);
            *stream = connect(&socket).await;
        }
        apply_registration(&mut clients[step.owner], &mut owners, step).await;
        assert_roster(&mut observer, &owners).await;
    }
}

#[hegel::test(support::property_settings(110, 12345))]
fn registration_retries_follow_ownership_and_scope_intersection(tc: TestCase) {
    let dir = Directory::new();
    let n = u64::from(tc.draw(gs::integers::<u32>()));
    let label = tc.draw(gs::sampled_from(vec!["alpha", "beta", "équipe"]));
    let scope = tc.draw(gs::sampled_from(SCOPES.to_vec()));
    let step = |owner, nonce, scopes| Registration {
        owner,
        nonce,
        label,
        scopes,
    };
    let mut steps = vec![
        step(0, n, vec![scope, "unapproved"]),
        step(1, n, vec![scope]),
        step(1, n + 1, vec![scope]),
        step(2, n + 2, vec!["unapproved"]),
    ];
    let extra = tc.draw(gs::integers::<usize>().max_value(5));
    for _ in 0..extra {
        let owner = tc.draw(gs::integers::<usize>().max_value(2));
        let nonce = n + tc.draw(gs::integers::<u64>().max_value(2));
        let scopes = tc.draw(gs::sampled_from(vec![
            vec!["team"],
            vec!["other", "unapproved"],
            vec!["unapproved"],
        ]));
        steps.push(step(owner, nonce, scopes));
    }
    let close_after = steps.len();
    steps.push(step(0, n, vec![scope]));
    tc.note(&format!(
        "label={label}, first nonce={n}, approved overlap={scope}, extra steps before close={extra}"
    ));
    runtime(Clock::Real).block_on(isolated(&dir.0, |socket| async move {
        registrations(socket, &steps, close_after).await;
    }));
}

async fn joined(socket: &Path, session: &str, nonce: u64) -> (UnixStream, Value) {
    let mut stream = connect(socket).await;
    let identity = peer(session, nonce);
    assert_eq!(
        register(&mut stream, session, nonce, session, &SCOPES).await,
        json!({"tag":"ok","value":{"peer":identity,"scopeIds":SCOPES}})
    );
    (stream, identity)
}

fn send(request: u64, message: u64, to: &Value, budget: u64) -> Value {
    json!({"v":2,"op":"send","rid":rid(request),"to":to,"scopeId":"team","budgetMs":budget,
        "message":{"id":rid(message),"kind":"request","content":"sample","format":"text"}})
}

fn receipt(delivery: &Value, outcome: &Value) -> Value {
    json!({"v":2,"op":"result","rid":delivery["rid"],"forOp":"deliver","outcome":outcome})
}

fn admitted(message: &Value) -> Value {
    json!({"tag":"admitted","messageId":message,"correlation":"none","durable":false})
}

fn terminal(request: &Value, tag: &str, code: &str) -> Value {
    json!({"tag":tag,"messageId":request["message"]["id"],"code":code})
}

async fn settled(stream: &mut UnixStream, request: &Value, outcome: &Value) {
    assert_eq!(
        read(stream).await,
        json!({"v":2,"op":"result","forOp":"send","rid":request["rid"],"outcome":outcome})
    );
}

struct ForwardCase<'a> {
    budget: u64,
    n: u64,
    glyph: &'a str,
    large: bool,
    reply: bool,
}

async fn check_forward(socket: PathBuf, case: ForwardCase<'_>) {
    let ForwardCase {
        budget,
        n,
        glyph,
        large,
        reply,
    } = case;
    let session = "long-origin-".repeat(10);
    let (mut origin, from) = joined(&socket, &session, n).await;
    let (mut destination, to) = joined(&socket, "destination", n + 1).await;
    let mut request = send(10, n, &to, budget);
    request["message"]["refs"] = json!([{"kind":"resource","machineId":"alpha","locator":format!("/{glyph}"),"label":"trace"}]);
    request["message"]["work"] = json!({"kind":"publication","publisher":from,"key":"work"});
    if reply {
        request["message"]["kind"] = json!("reply");
        request["message"]["replyTo"] = json!({"sender":to,"messageId":rid(n + 2)});
        request["message"]["status"] = json!("completed");
    }
    let repeats = if large {
        (32_764 - request.to_string().len()) / 2
    } else {
        4
    };
    request["message"]["content"] = json!(if large {
        "\"".repeat(repeats)
    } else {
        glyph.repeat(repeats)
    });
    assert!(
        decode_body(request.to_string().as_bytes(), Role::LocalClient).is_ok(),
        "valid input before gateway expansion"
    );
    write(&mut origin, &request).await;
    if budget <= 500 || large {
        let code = if budget <= 500 {
            "expired"
        } else {
            "delivery_too_large"
        };
        settled(
            &mut origin,
            &request,
            &terminal(&request, "not_admitted", code),
        )
        .await;
        roster(&mut destination).await;
        return;
    }
    let delivery = read(&mut destination).await;
    let mut expected = request.clone();
    expected["rid"] = delivery["rid"].clone();
    expected["from"] = from;
    expected["op"] = json!("deliver");
    expected["budgetMs"] = json!(budget.min(15_000) - 500);
    assert_ne!(
        delivery["rid"], request["rid"],
        "hop RID must not reuse caller RID"
    );
    assert_eq!(
        delivery, expected,
        "every authored field and endpoint must survive the forward"
    );
}

#[test]
fn forwarding_preserves_messages_under_budget_and_size_cliffs() {
    let runtime = runtime(Clock::Paused);
    reach::reach_run(
        support::property_settings(100, 12345),
        &[
            "spent-500",
            "tiny-501",
            "cap-60000",
            "large-send-valid-deliver-too-large",
        ],
        |tc, hit| {
            let dir = Directory::new();
            let budget = tc.draw(gs::sampled_from(vec![500, 501, 15_000, 60_000]));
            let n = u64::from(tc.draw(gs::integers::<u32>()));
            let glyph = tc.draw(gs::sampled_from(vec!["🙂", "x", "\\\"", "é"]));
            let reply = tc.draw(gs::booleans());
            let large = budget >= 15_000 && tc.draw(gs::booleans());
            tc.note(&format!("budget={budget}, large={large}, reply={reply}"));
            runtime.block_on(isolated(&dir.0, |socket| {
                check_forward(
                    socket,
                    ForwardCase {
                        budget,
                        n,
                        glyph,
                        large,
                        reply,
                    },
                )
            }));
            match (budget, large) {
                (500, _) => hit("spent-500"),
                (501, _) => hit("tiny-501"),
                (60_000, false) => hit("cap-60000"),
                (_, true) => hit("large-send-valid-deliver-too-large"),
                _ => {}
            }
        },
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mismatch {
    Foreign,
    Operation,
    Message,
    Correlation,
}

async fn receipt_schedule(socket: PathBuf, caller: u64, message: u64, mismatch: Mismatch) {
    let (mut origins, (mut target, to)) = (
        [
            joined(&socket, "first", 1).await.0,
            joined(&socket, "second", 2).await.0,
        ],
        joined(&socket, "target", 3).await,
    );
    let request = send(caller, message, &to, 15_000);
    write(&mut origins[0], &request).await;
    let first = read(&mut target).await;
    write(&mut origins[1], &request).await;
    let second = read(&mut target).await;
    assert_ne!(
        first["rid"], second["rid"],
        "simultaneous attempts need independent hop RIDs"
    );
    assert_eq!(first["from"], peer("first", 1));
    assert_eq!(second["from"], peer("second", 2));
    let refusal = json!({"tag":"not_admitted","messageId":rid(message),"code":"overloaded","resource":"inbox"});
    let retired = receipt(&second, &refusal);
    write(&mut target, &retired).await;
    settled(&mut origins[1], &request, &refusal).await;
    write(&mut target, &retired).await;
    roster(&mut target).await;
    roster(&mut origins[1]).await;

    let mut invalid = receipt(&first, &admitted(&request["message"]["id"]));
    match mismatch {
        Mismatch::Operation => invalid["forOp"] = json!("send"),
        Mismatch::Message => invalid["outcome"]["messageId"] = json!(rid(message + 1)),
        Mismatch::Correlation => invalid["outcome"]["correlation"] = json!("verified"),
        Mismatch::Foreign => {}
    }
    let responder = if mismatch == Mismatch::Foreign {
        &mut origins[1]
    } else {
        &mut target
    };
    write(responder, &invalid).await;
    settled(
        &mut origins[0],
        &request,
        &terminal(&request, "unknown", "protocol_error"),
    )
    .await;
}

#[test]
fn receipts_bind_to_each_attempt_even_with_identical_caller_and_message_ids() {
    let runtime = runtime(Clock::Paused);
    let labels = [
        "foreign-live-responder",
        "wrong-op",
        "wrong-message-id",
        "bad-correlation",
    ];
    reach::reach_run(
        support::property_settings(120, 12345),
        &labels,
        |tc, hit| {
            let dir = Directory::new();
            let caller = 10 + u64::from(tc.draw(gs::integers::<u32>()));
            let message = u64::from(tc.draw(gs::integers::<u32>()));
            let mismatch = tc.draw(gs::sampled_from(vec![
                Mismatch::Foreign,
                Mismatch::Operation,
                Mismatch::Message,
                Mismatch::Correlation,
            ]));
            tc.note(&format!("first receipt arrives second, fault={mismatch:?}, caller={caller}, message={message}"));
            runtime.block_on(isolated(&dir.0, |socket| {
                receipt_schedule(socket, caller, message, mismatch)
            }));
            hit(match mismatch {
                Mismatch::Foreign => labels[0],
                Mismatch::Operation => labels[1],
                Mismatch::Message => labels[2],
                Mismatch::Correlation => labels[3],
            });
        },
    );
}

async fn capacity_returns(
    origin: &mut UnixStream,
    target: &mut UnixStream,
    to: &Value,
    message: u64,
) {
    let mut pending = Vec::new();
    for i in 0..8 {
        let request = send(100 + i, message + i, to, 15_000);
        write(origin, &request).await;
        let delivery = read(target).await;
        pending.push((request, delivery));
    }
    for (request, delivery) in pending {
        let outcome = admitted(&request["message"]["id"]);
        write(target, &receipt(&delivery, &outcome)).await;
        settled(origin, &request, &outcome).await;
    }
}

#[derive(Clone, Copy, Debug)]
enum Loss {
    Disconnect,
    Timeout,
}

async fn uncertain_schedule(socket: PathBuf, budget: u64, message: u64, loss: Loss) {
    let (mut origin, _) = joined(&socket, "origin", 1).await;
    let (mut target, to) = joined(&socket, "target", 2).await;
    let (mut other, other_peer) = joined(&socket, "other", 3).await;
    let spent = send(10, message, &to, 500);
    assert_eq!(
        ask(&mut origin, &spent).await,
        terminal(&spent, "not_admitted", "expired")
    );
    roster(&mut target).await;

    let request = send(11, message, &to, budget);
    write(&mut origin, &request).await;
    let delivery = read(&mut target).await;
    assert_eq!(delivery["op"], "deliver");
    let unrelated = send(12, message, &other_peer, 15_000);
    write(&mut origin, &unrelated).await;
    let other_delivery = read(&mut other).await;
    let live_target = match loss {
        Loss::Disconnect => {
            drop(target);
            None
        }
        Loss::Timeout => {
            tokio::time::advance(Duration::from_millis(budget - 250)).await;
            Some(target)
        }
    };
    settled(
        &mut origin,
        &request,
        &terminal(&request, "unknown", "unavailable"),
    )
    .await;
    let outcome = admitted(&unrelated["message"]["id"]);
    write(&mut other, &receipt(&other_delivery, &outcome)).await;
    settled(&mut origin, &unrelated, &outcome).await;
    if let Some(mut target) = live_target {
        write(&mut target, &receipt(&delivery, &outcome)).await;
        roster(&mut target).await;
        roster(&mut origin).await;
    }
    capacity_returns(&mut origin, &mut other, &other_peer, message).await;
}

#[test]
fn only_queued_delivery_losses_are_uncertain_and_release_capacity() {
    let runtime = runtime(Clock::Paused);
    reach::reach_run(
        support::property_settings(100, 12345),
        &[
            "destination-close-after-observed-deliver",
            "late-ack-after-timeout",
        ],
        |tc, hit| {
            let dir = Directory::new();
            let budget = tc.draw(gs::integers::<u64>().min_value(1_000).max_value(4_000));
            let message = u64::from(tc.draw(gs::integers::<u32>()));
            let loss = tc.draw(gs::sampled_from(vec![Loss::Disconnect, Loss::Timeout]));
            tc.note(&format!(
                "loss={loss:?}, budget={budget}, message={message}"
            ));
            runtime.block_on(isolated(&dir.0, |socket| {
                uncertain_schedule(socket, budget, message, loss)
            }));
            hit(match loss {
                Loss::Disconnect => "destination-close-after-observed-deliver",
                Loss::Timeout => "late-ack-after-timeout",
            });
        },
    );
}
