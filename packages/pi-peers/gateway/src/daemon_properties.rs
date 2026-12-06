use super::*;
use tokio::io::AsyncReadExt as _;

#[path = "../tests/support/socket_directory.rs"]
mod socket_directory;

fn hold_writer(
    daemon: &mut Daemon,
    events: &mpsc::Sender<Event>,
    tasks: &mut JoinSet<ConnectionId>,
    session: &str,
) -> (ConnectionId, mpsc::Receiver<Output>, UnixStream) {
    let id = ConnectionId(daemon.next_generation);
    let (stream, peer) = UnixStream::pair().expect("isolated socketpair");
    daemon
        .accept(stream, events, tasks)
        .expect("accept local fixture");
    let (send, mut held) = mpsc::channel(2);
    daemon
        .clients
        .get_mut(&id)
        .expect("accepted connection")
        .output = send;
    daemon.register(id, &json!({"v":2,"op":"register","rid":"11111111111111111111111111111111",
        "sessionId":session,"runtimeNonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","label":session,"scopeIds":["team"]}));
    let registered = held.try_recv().expect("register response");
    assert_eq!(
        wire::decode_frame(&registered.bytes, Role::LocalClient).expect("response frame")["outcome"]
            ["tag"],
        "ok"
    );
    (id, held, peer)
}

#[tokio::test(start_paused = true)]
#[should_panic(expected = "queued write gives the recipient time after origin deadline")]
async fn queued_output_does_not_start_a_next_hop_after_the_origin_deadline() {
    let directory = socket_directory::Directory::new();
    let config = Config::parse(
        json!({"machineId":"alpha","socketPath":directory.0.join("s"),"scopeIds":["team"],
        "policies":[{"machineId":"alpha","scopeId":"team","permissions":["push"]}]})
        .to_string()
        .as_bytes(),
    )
    .expect("fixture config");
    let mut daemon = Daemon::bind(config).expect("isolated daemon");
    let (events, _receive) = mpsc::channel(8);
    let mut tasks = JoinSet::new();
    let (origin, mut replies, _origin_peer) =
        hold_writer(&mut daemon, &events, &mut tasks, "origin");
    let (target, mut held, _target_peer) = hold_writer(&mut daemon, &events, &mut tasks, "target");
    let to = &daemon.descriptor(target).expect("registered target")["peer"];
    daemon.forward(
        origin,
        json!({"v":2,"op":"send","rid":"33333333333333333333333333333333","to":to,
        "scopeId":"team","budgetMs":501,"message":{"id":"22222222222222222222222222222222",
        "kind":"request","content":"x","format":"text"}}),
    );
    let (hop, forward) = daemon.forwards.iter().next().expect("pending forward");
    let hop = hop.clone();
    let deadline = forward.deadline;
    tokio::time::advance(Duration::from_millis(251)).await;
    assert_eq!(
        Instant::now(),
        deadline,
        "reach the origin's deadline while the destination writer is held"
    );
    daemon.retire(&hop, "unavailable");
    let reply = replies.try_recv().expect("origin timeout response");
    let result = wire::decode_frame(&reply.bytes, Role::LocalClient).expect("response frame");
    assert_eq!(result["outcome"]["tag"], "unknown");

    held.close();
    let (stream, mut recipient) = tokio::io::duplex(1024);
    let mut received = Vec::new();
    let ((), read) = tokio::join!(
        transport::connection(target, stream, daemon.buffers.clone(), events, held),
        recipient.read_to_end(&mut received)
    );
    read.expect("destination EOF");
    if !received.is_empty() {
        let delivery =
            wire::decode_frame(&received, Role::AdapterDelivery).expect("delivered frame");
        assert_eq!(
            delivery["budgetMs"], 0,
            "queued write gives the recipient time after origin deadline"
        );
    }
}
