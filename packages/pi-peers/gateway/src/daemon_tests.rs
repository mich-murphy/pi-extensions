use super::*;
use crate::caps::Verb;
use crate::replies::Denied;
use std::path::PathBuf;

#[tokio::test]
async fn managed_runtime_without_loaded_file_fingerprint_refuses_guarded_registration() {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("canonical temporary directory")
        .join(format!(
            "gw-generation-{}",
            random_id().expect("isolated nonce")
        ));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private directory");
    let config = Config::parse(&serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team"],"policies":[]})).expect("config JSON")).expect("parsed config");
    assert!(
        config.loaded_config_sha256.is_none(),
        "parse is not a loaded file read"
    );
    let mut daemon = Daemon::bind(config).expect("isolated bind");
    daemon.managed = true;
    let (stream, _peer) = UnixStream::pair().expect("isolated sockets");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    daemon
        .accept(stream, &events, &mut tasks)
        .expect("fixture connection");
    let id = ConnectionId(1);
    let mut request = json!({"v":2,"op":"register","rid":"00000000000000000000000000000001","sessionId":"fixture","runtimeNonce":"00000000000000000000000000000002","scopeIds":["team"],"label":"fixture","expectedConfigSha256":"0".repeat(64)});
    daemon.handle(id, request.clone());
    assert!(
        daemon.descriptor(id).is_none(),
        "unknown fingerprint never admits guarded participant"
    );
    request
        .as_object_mut()
        .expect("request object")
        .remove("expectedConfigSha256");
    daemon.handle(id, request);
    assert!(
        daemon.descriptor(id).is_some(),
        "legacy still admits without a loaded fingerprint"
    );
    drop(daemon);
    tasks.abort_all();
    std::fs::remove_dir_all(directory).expect("cleanup isolated fixture");
}

#[tokio::test]
async fn retired_watch_completion_cannot_release_reused_rid_watch_budget() {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("canonical temporary directory")
        .join(format!(
            "gw-watch-{}",
            random_id().expect("isolated directory nonce")
        ));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private fixture directory");
    let config = Config::parse(&serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["discover"]}]})).expect("fixture encoding")).expect("fixture policy");
    let mut daemon = Daemon::bind(config).expect("isolated bind");
    let (stream, _peer) = UnixStream::pair().expect("isolated socketpair");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    daemon
        .accept(stream, &events, &mut tasks)
        .expect("fixture connection");
    let id = ConnectionId(1);
    daemon.handle(id, json!({"v":2,"op":"register","rid":"00000000000000000000000000000001","sessionId":"fixture","runtimeNonce":"00000000000000000000000000000002","scopeIds":["team"],"label":"fixture"}));
    let discover = json!({"v":2,"op":"discover","rid":"00000000000000000000000000000003","scopeIds":["team"],"watch":true});
    daemon.handle(id, discover.clone());
    let descriptor = daemon.descriptor(id).expect("registered fixture").clone();
    daemon.publish(&descriptor, "upsert");
    let old_watch = daemon.clients[&id]
        .watch
        .as_ref()
        .expect("old watch")
        .generation;
    let old_bytes = daemon.clients[&id].watch.as_ref().expect("old watch").bytes;
    daemon.handle(id, json!({"v":2,"op":"unwatch","rid":"00000000000000000000000000000004","watchRid":discover["rid"]}));
    daemon.handle(id, discover);
    daemon.publish(&descriptor, "upsert");
    let before = daemon.clients[&id]
        .watch
        .as_ref()
        .expect("replacement watch");
    let expected = (before.events, before.bytes);
    daemon.event(Event::Written {
        id,
        watch: old_watch,
        bytes: old_bytes,
    });
    let after = daemon.clients[&id]
        .watch
        .as_ref()
        .expect("replacement watch survives");
    assert_eq!(
        (after.events, after.bytes),
        expected,
        "old completion must not release replacement watch quota"
    );
    daemon
        .clients
        .get_mut(&id)
        .expect("fixture client")
        .watch
        .as_mut()
        .expect("replacement watch")
        .events = 256;
    daemon.publish(&descriptor, "upsert");
    assert!(
        daemon.clients[&id].watch.is_none(),
        "full watch must invalidate rather than silently drop an event"
    );
    assert!(
        !daemon.clients[&id].failed,
        "bounded explicit invalidation fits available control headroom"
    );
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("remove isolated directory");
}
#[tokio::test(start_paused = true)]
async fn remote_liveness_has_one_ping_and_only_complete_valid_frames_reset_progress() {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("canonical temporary directory")
        .join(format!("gw-live-{}", random_id().expect("isolated nonce")));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private directory");
    let config = Config::parse(&serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team"],"policies":[]})).expect("fixture encoding")).expect("fixture policy");
    let mut daemon = Daemon::bind(config).expect("isolated bind");
    let (stream, _peer) = UnixStream::pair().expect("isolated socketpair");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    daemon
        .accept(stream, &events, &mut tasks)
        .expect("fixture connection");
    let id = ConnectionId(1);
    let refresh_every = daemon.refresh_every();
    daemon.clients.get_mut(&id).expect("fixture client").remote = Some(Remote {
        roster: Vec::new(),
        snapshot_rid: "00000000000000000000000000000001".to_owned(),
        established: true,
        last_progress: Instant::now(),
        ping: None,
        scopes: vec!["team".to_owned()],
        peer: crate::tailscale::tests_support::peer("beta", &serde_json::json!([])),
        refresh: Refresh::new(Instant::now(), refresh_every),
        replies: crate::replies::Replies::default(),
        refs: crate::intern::Refs::default(),
        listening: true,
    });
    tokio::time::advance(Duration::from_secs(29)).await;
    daemon.liveness();
    assert!(
        daemon.clients[&id]
            .remote
            .as_ref()
            .expect("remote fixture")
            .ping
            .is_none()
    );
    tokio::time::advance(Duration::from_secs(1)).await;
    daemon.liveness();
    let ping = daemon.clients[&id]
        .remote
        .as_ref()
        .expect("remote fixture")
        .ping
        .clone();
    assert!(ping.is_some());
    daemon.liveness();
    assert_eq!(
        daemon.clients[&id]
            .remote
            .as_ref()
            .expect("remote fixture")
            .ping,
        ping,
        "do not stack pending pings"
    );
    let stale = json!({"v":2,"op":"result","rid":"00000000000000000000000000000099","forOp":"ping","outcome":{"tag":"ok","value":{}}});
    let stale = wire::decode_body(
        &serde_json::to_vec(&stale).expect("valid fixture encoding"),
        Role::RemoteLink,
    )
    .expect("complete authenticated structural fixture");
    daemon.remote_frame(id, stale);
    assert!(
        daemon.clients[&id]
            .remote
            .as_ref()
            .expect("remote fixture")
            .ping
            .is_none(),
        "valid stale control retires pending ping without allocating an operation"
    );
    assert!(daemon.forwards.is_empty());
    tokio::time::advance(Duration::from_secs(89)).await;
    daemon.liveness();
    assert!(!daemon.clients[&id].failed);
    tokio::time::advance(Duration::from_secs(1)).await;
    daemon.liveness();
    assert!(
        daemon.clients[&id].failed,
        "no complete valid progress for 90s withdraws the link"
    );
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("remove isolated directory");
}
/// Sets up a linked daemon without running the Tailscale CLI.
pub(super) fn linked_fixture(
    name: &str,
    caps: &Value,
) -> (Daemon, PathBuf, UnixStream, JoinSet<ConnectionId>) {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("canonical temporary directory")
        .join(format!(
            "gw-{name}-{}",
            random_id().expect("isolated nonce")
        ));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private directory");
    let config = Config::parse(&serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team","other"],"policies":[]})).expect("fixture encoding")).expect("fixture policy");
    let mut daemon = Daemon::bind(config).expect("isolated bind");
    let (stream, peer) = UnixStream::pair().expect("isolated socketpair");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    daemon
        .accept(stream, &events, &mut tasks)
        .expect("fixture connection");
    let id = ConnectionId(1);
    let refresh_every = daemon.refresh_every();
    daemon.clients.get_mut(&id).expect("fixture client").remote = Some(Remote {
        roster: Vec::new(),
        snapshot_rid: "00000000000000000000000000000001".to_owned(),
        established: true,
        last_progress: Instant::now(),
        ping: None,
        scopes: vec!["team".to_owned()],
        peer: crate::tailscale::tests_support::peer("beta", caps),
        refresh: Refresh::new(Instant::now(), refresh_every),
        replies: crate::replies::Replies::default(),
        refs: crate::intern::Refs::default(),
        listening: true,
    });
    (daemon, directory, peer, tasks)
}

#[tokio::test]
async fn refresh_applies_new_caps_ends_a_lost_watch_and_closes_on_revocation() {
    let caps = json!([{"scopes":["team"],"allow":["discover","push"]}]);
    let id = ConnectionId(1);
    let peer = |caps: &Value| crate::tailscale::tests_support::peer("beta", caps);
    let (mut daemon, directory, mut stream, tasks) = linked_fixture("refresh", &caps);
    daemon.export(id, &json!({"v":2,"op":"discover","rid":"00000000000000000000000000000005","scopeIds":["team","other"],"watch":true}));
    assert_eq!(read_frame(&mut stream).await["outcome"]["tag"], "ok");
    assert_eq!(
        daemon.clients[&id].watch.as_ref().expect("watch").scopes,
        vec!["team".to_owned()],
        "export is filtered by the discover caps"
    );
    assert!(daemon.remote_allows(id, "team", Verb::Push));
    daemon.refreshed(id, Ok(peer(&json!([{"scopes":["team"],"allow":["push"]}]))));
    assert!(!daemon.clients[&id].failed, "caps changed, not revoked");
    assert!(daemon.clients[&id].watch.is_none(), "discover lost");
    let invalidated = read_frame(&mut stream).await;
    assert_eq!(invalidated["event"]["tag"], "invalidated");
    assert_eq!(invalidated["event"]["reason"], "policy_changed");
    assert!(daemon.remote_allows(id, "team", Verb::Push));
    assert!(!daemon.remote_allows(id, "team", Verb::Discover));
    daemon.refreshed(id, Err(crate::tailscale::Failure::Error));
    assert!(
        !daemon.clients[&id].failed,
        "one failed refresh is tolerated"
    );
    daemon.refreshed(id, Ok(peer(&caps)));
    record_reply_window(&mut daemon, id);
    daemon.refreshed(id, Err(crate::tailscale::Failure::NotRunning));
    assert!(!daemon.clients[&id].failed, "a success resets the count");
    daemon.refreshed(id, Err(crate::tailscale::Failure::Error));
    assert!(daemon.clients[&id].failed, "two failures in a row close");
    daemon.cleanup();
    assert!(
        daemon.parked_replies.is_none(),
        "refresh failure discards reply windows"
    );
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("cleanup");

    let mut renamed = peer(&caps);
    renamed.machine_id = "gamma".to_owned();
    let mut rekeyed = peer(&caps);
    rekeyed.stable_id = "n-other".to_owned();
    for (case, result) in [
        ("404", Err(crate::tailscale::Failure::NotFound)),
        (
            "expired",
            Err(crate::tailscale::Failure::Refused("expired")),
        ),
        ("empty caps", Ok(peer(&json!([])))),
        ("stable id", Ok(rekeyed)),
        ("name", Ok(renamed)),
    ] {
        let (mut daemon, directory, _stream, tasks) = linked_fixture("revoke", &caps);
        record_reply_window(&mut daemon, id);
        daemon.refreshed(id, result);
        assert!(daemon.clients[&id].failed, "{case} closes the link at once");
        daemon.cleanup();
        assert!(
            daemon.parked_replies.is_none(),
            "{case} discards reply windows"
        );
        drop(daemon);
        drop(tasks);
        std::fs::remove_dir_all(directory).expect("cleanup");
    }
}

#[tokio::test]
async fn a_connector_keeps_a_link_whose_listener_holds_no_caps_and_refuses_its_frames() {
    let id = ConnectionId(1);
    let peer = |caps: &Value| crate::tailscale::tests_support::peer("beta", caps);
    let caps = json!([{"scopes":["team"],"allow":["discover","push"]}]);
    let (mut daemon, directory, mut stream, tasks) = linked_fixture("connector", &caps);
    daemon
        .clients
        .get_mut(&id)
        .and_then(|client| client.remote.as_mut())
        .expect("remote fixture")
        .listening = false;
    daemon.refreshed(id, Ok(peer(&json!([]))));
    assert!(
        !daemon.clients[&id].failed,
        "empty caps keep a connector's link"
    );
    for verb in [Verb::Discover, Verb::Push, Verb::Reply] {
        assert!(!daemon.remote_allows(id, "team", verb), "{verb:?}");
    }
    let local = json!({"machineId":"alpha","sessionId":"me","runtimeNonce":"00000000000000000000000000000001"});
    let remote = json!({"machineId":"beta","sessionId":"you","runtimeNonce":"00000000000000000000000000000002"});
    let push = json!({"v":2,"op":"send","rid":"00000000000000000000000000000004","from":remote,"to":local,"scopeId":"team","budgetMs":15000,"message":{"id":"0000000000000000000000000000000b","kind":"request","content":"a","format":"text"}});
    assert_eq!(
        daemon.remote_admits(id, &push, "team"),
        Err(Denied::NoGrant),
        "push refused"
    );
    daemon.export(id, &json!({"v":2,"op":"discover","rid":"00000000000000000000000000000005","scopeIds":["team","other"],"watch":false}));
    assert_eq!(
        read_frame(&mut stream).await["outcome"]["value"]["peers"],
        json!([]),
        "nothing exported"
    );
    for (case, result) in [
        ("404", Err(crate::tailscale::Failure::NotFound)),
        (
            "expired",
            Err(crate::tailscale::Failure::Refused("expired")),
        ),
    ] {
        let (mut daemon, directory, _stream, tasks) = linked_fixture("connector", &caps);
        daemon
            .clients
            .get_mut(&id)
            .and_then(|client| client.remote.as_mut())
            .expect("remote fixture")
            .listening = false;
        daemon.refreshed(id, result);
        assert!(
            daemon.clients[&id].failed,
            "{case} still closes a connector"
        );
        drop(daemon);
        drop(tasks);
        std::fs::remove_dir_all(directory).expect("cleanup");
    }
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("cleanup");
}

/// Replaces the old link at local capacity, before its task is reaped.
#[tokio::test]
async fn fast_reconnect_at_local_capacity_settles_the_old_link() {
    use crate::remote::Authenticated;
    use tokio::net::{TcpListener, TcpStream};

    let caps = json!([{"scopes":["team"],"allow":["reply"]}]);
    let (mut daemon, directory, _stream, mut tasks) = linked_fixture("fast", &caps);
    let config = reply_tests::listen_config(&daemon.config.socket_path, 91);
    daemon.link = Some(
        Driver::new(
            config
                .remote
                .expect("remote settings")
                .prepare("alpha")
                .expect("prepared listener"),
        )
        .expect("bound driver"),
    );
    daemon.link.as_mut().expect("listener").connected();
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("TCP fixture");
    let _dialler = TcpStream::connect(listener.local_addr().expect("fixture address"))
        .await
        .expect("connect fixture");
    let (stream, remote) = listener.accept().await.expect("accept fixture");
    let (events, _receive) = mpsc::channel(68);
    let _local_peers: Vec<_> = (0..MAX_CONNECTIONS)
        .map(|_| {
            let (stream, peer) = UnixStream::pair().expect("local socketpair");
            daemon
                .accept(stream, &events, &mut tasks)
                .expect("local connection");
            peer
        })
        .collect();
    assert_eq!(daemon.clients.len(), MAX_CONNECTIONS + 1);
    assert_eq!(tasks.len(), MAX_CONNECTIONS + 1);
    let old = ConnectionId(1);
    let new = ConnectionId(daemon.next_generation);
    record_reply_window(&mut daemon, old);
    let peer = daemon.clients[&old]
        .remote
        .as_ref()
        .expect("old remote")
        .peer
        .clone();
    daemon.clients[&old].source.withdraw();
    assert!(daemon.remote_id().is_none() && daemon.clients.contains_key(&old));
    daemon
        .link_step(
            Step::Linked(Box::new(Authenticated {
                local: stream.local_addr().expect("fixture address"),
                stream,
                peer,
                remote,
            })),
            &events,
            &mut tasks,
        )
        .expect("replace the finished link");
    assert_eq!(daemon.remote_id(), Some(new), "reconnect was not admitted");
    daemon.disconnect(old);
    assert_eq!(
        (
            daemon.clients[&new]
                .remote
                .as_ref()
                .expect("new remote")
                .replies
                .len(),
            daemon.link.as_ref().expect("listener").breaker().view()
        ),
        (1, LinkView::Up)
    );
    assert!(daemon.parked_replies.is_none());
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("cleanup");
}

#[tokio::test]
async fn first_local_connection_after_fast_reconnect_uses_the_free_slot() {
    let (mut daemon, directory, _fake) = remote_daemon("reconnect-admit");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    let peer = crate::tailscale::tests_support::peer("beta", &json!([]));
    let (original, _original_peer) = reply_tests::accepted_stream(peer.clone()).await;
    let (replacement, _replacement_peer) = reply_tests::accepted_stream(peer).await;
    daemon
        .link_step(Step::Linked(Box::new(original)), &events, &mut tasks)
        .expect("activate original remote");
    let old = daemon.remote_id().expect("active original remote");
    let old_task = daemon.clients[&old].abort.clone();
    let mut locals: Vec<_> = (0..MAX_CONNECTIONS)
        .map(|_| {
            let (stream, peer) = UnixStream::pair().expect("local socketpair");
            daemon
                .accept(stream, &events, &mut tasks)
                .expect("local admission");
            peer
        })
        .collect();
    assert_eq!(daemon.clients.len(), MAX_CONNECTIONS + 1, "at capacity");
    drop(locals.pop().expect("one local client leaves"));
    let joined = tokio::time::timeout(Duration::from_secs(2), tasks.join_next())
        .await
        .expect("departing local task terminates")
        .expect("connection task")
        .expect("clean termination");
    assert!(!daemon.is_remote(joined));
    daemon.disconnect(joined);

    let _newcomer = UnixStream::connect(daemon.socket_path())
        .await
        .expect("connect to the gateway Unix socket");
    let (incoming, _) = daemon.listener.accept().await.expect("pending Unix accept");
    let new_remote = ConnectionId(daemon.next_generation);
    daemon.fail(old);
    daemon
        .link_step(Step::Linked(Box::new(replacement)), &events, &mut tasks)
        .expect("replace the old remote");
    assert_eq!(daemon.remote_id(), Some(new_remote));
    assert!(
        !old_task.is_finished(),
        "old remote cancellation is pending"
    );
    let new_local = ConnectionId(daemon.next_generation);
    daemon
        .accept(incoming, &events, &mut tasks)
        .expect("handle the next Unix accept");
    let admitted = daemon.clients.contains_key(&new_local);
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("cleanup");
    assert!(
        admitted,
        "a stale remote task must not consume the free local slot after reconnect"
    );
}

/// Records a local send on the linked fixture.
pub(super) fn record_reply_window(daemon: &mut Daemon, id: ConnectionId) {
    let local = json!({"machineId":"alpha","sessionId":"me","runtimeNonce":"00000000000000000000000000000001"});
    let send = json!({"to":{"machineId":"beta","sessionId":"you","runtimeNonce":"00000000000000000000000000000002"},"scopeId":"team","message":{"id":"0000000000000000000000000000000a"}});
    assert_eq!(daemon.record_sent(id, &local, &send), Ok(true));
}

#[tokio::test]
async fn accepting_a_different_identity_discards_parked_windows_even_if_it_reverts() {
    let caps = json!([{"scopes":["team"],"allow":["reply"]}]);
    let id = ConnectionId(1);
    for case in ["name", "stable id"] {
        let (mut daemon, directory, _stream, tasks) = linked_fixture("identity", &caps);
        record_reply_window(&mut daemon, id);
        let original = crate::tailscale::tests_support::peer("beta", &caps);
        let mut changed = original.clone();
        match case {
            "name" => changed.machine_id = "gamma".to_owned(),
            _ => changed.stable_id = "n-other".to_owned(),
        }
        daemon.disconnect(id);
        assert!(daemon.parked_replies.is_some());
        assert_eq!(
            daemon.take_reply_windows(&changed).len(),
            0,
            "changed {case}"
        );
        assert_eq!(
            daemon.take_reply_windows(&original).len(),
            0,
            "reverting {case} cannot recover old windows"
        );
        drop(daemon);
        drop(tasks);
        std::fs::remove_dir_all(directory).expect("cleanup");
    }
}

#[tokio::test]
async fn reply_only_remotes_answer_only_recorded_local_messages_once() {
    let caps = json!([{"scopes":["team"],"allow":["reply"]}]);
    let (mut daemon, directory, _stream, tasks) = linked_fixture("replies", &caps);
    let id = ConnectionId(1);
    assert!(daemon.remote_allows(id, "team", Verb::Reply));
    assert!(!daemon.remote_allows(id, "team", Verb::Push));
    let local = json!({"machineId":"alpha","sessionId":"me","runtimeNonce":"00000000000000000000000000000001"});
    let remote = json!({"machineId":"beta","sessionId":"you","runtimeNonce":"00000000000000000000000000000002"});
    let sent = json!({"v":2,"op":"send","rid":"00000000000000000000000000000003","to":remote,"scopeId":"team","budgetMs":15000,"message":{"id":"0000000000000000000000000000000a","kind":"request","content":"q","format":"text"}});
    let answer = |kind: &str, message_id: &str| json!({"v":2,"op":"send","rid":"00000000000000000000000000000004","from":remote,"to":local,"scopeId":"team","budgetMs":15000,"message":{"id":"0000000000000000000000000000000b","kind":kind,"content":"a","format":"text","replyTo":{"sender":local,"messageId":message_id}}});
    let original = "0000000000000000000000000000000a";
    assert_eq!(
        daemon.remote_admits(id, &answer("reply", original), "team"),
        Err(Denied::Unknown),
        "nothing was sent yet"
    );
    assert_eq!(daemon.record_sent(id, &local, &sent), Ok(true));
    let mut request = answer("request", original);
    request["message"]
        .as_object_mut()
        .expect("message")
        .remove("replyTo");
    assert_eq!(
        daemon.remote_admits(id, &request, "team"),
        Err(Denied::NotAnAnswer),
        "request is never admitted under reply"
    );
    assert_eq!(
        daemon.remote_admits(
            id,
            &answer("reply", "0000000000000000000000000000000c"),
            "team"
        ),
        Err(Denied::Unknown),
        "forged message id"
    );
    assert_eq!(
        daemon.remote_admits(id, &answer("reply", original), "other"),
        Err(Denied::NoGrant),
        "other scope"
    );
    assert_eq!(
        daemon.remote_admits(id, &answer("update", original), "team"),
        Ok(())
    );
    let reply = answer("reply", original);
    let mut mismatch = reply.clone();
    mismatch["message"]["replyTo"]["sender"] = remote.clone();
    assert_eq!(
        daemon.remote_admits(id, &mismatch, "team"),
        Err(Denied::Mismatch)
    );
    let rid = reply["rid"].as_str().expect("forward rid");
    assert_eq!(daemon.remote_admits(id, &reply, "team"), Ok(()));
    daemon.reserve_remote_answer(id, &reply, rid);
    daemon.settle_remote_answer(id, &reply, rid, AnswerOutcome::Admitted);
    assert_eq!(
        daemon.remote_admits(id, &answer("reply", original), "team"),
        Err(Denied::Spent),
        "replayed reply"
    );
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("cleanup");
}

#[tokio::test(start_paused = true)]
async fn refresh_is_scheduled_every_fifteen_seconds_and_never_stacks() {
    let caps = json!([{"scopes":["team"],"allow":["push"]}]);
    let (mut daemon, directory, _stream, tasks) = linked_fixture("schedule", &caps);
    let id = ConnectionId(1);
    let due = daemon.clients[&id]
        .remote
        .as_ref()
        .expect("remote")
        .refresh
        .due;
    assert!(daemon.deadline().is_some_and(|deadline| deadline <= due));
    tokio::time::advance(Duration::from_secs(15)).await;
    daemon.refresh_due(Instant::now());
    let remote = daemon.clients[&id].remote.as_ref().expect("remote");
    assert!(!remote.refresh.running);
    assert!(remote.refresh.due > Instant::now());
    assert!(daemon.refreshes.is_empty());
    drop(daemon);
    drop(tasks);
    std::fs::remove_dir_all(directory).expect("cleanup");
}

#[tokio::test(start_paused = true)]
async fn configured_refresh_interval_is_honoured_by_scheduling() {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("canonical temporary directory")
        .join(format!("gw-refresh-{}", random_id().expect("nonce")));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private directory");
    let fake = crate::tailscale::fake::Fake::new(crate::tailscale::fake::SCRIPT);
    let config = Config::parse(&serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team"],"policies":[],"remote":{"endpoint":{"mode":"connect","address":"127.0.0.1:9"},"tailscale":fake.program(),"refreshMilliseconds":300}})).expect("config JSON")).expect("configured refresh interval");
    let mut daemon = Daemon::bind(config).expect("isolated bind");
    assert_eq!(daemon.refresh_every(), Duration::from_millis(300));
    let peer = crate::tailscale::tests_support::peer(
        "beta",
        &json!([{"scopes":["team"],"allow":["push"]}]),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("TCP fixture");
    let _dialler = tokio::net::TcpStream::connect(listener.local_addr().expect("bound"))
        .await
        .expect("connect fixture");
    let (stream, remote_addr) = listener.accept().await.expect("accept fixture");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    let start = Instant::now();
    daemon
        .activate(
            crate::remote::Authenticated {
                local: stream.local_addr().expect("local"),
                stream,
                peer: peer.clone(),
                remote: remote_addr,
            },
            &events,
            &mut tasks,
        )
        .expect("activate remote");
    let id = ConnectionId(1);
    let due = start + Duration::from_millis(300);
    assert_eq!(daemon.deadline(), Some(due));
    tokio::time::advance(Duration::from_millis(299)).await;
    daemon.refresh_due(Instant::now());
    assert!(daemon.refreshes.is_empty());
    tokio::time::advance(Duration::from_millis(1)).await;
    daemon.refresh_due(Instant::now());
    assert_eq!(daemon.refreshes.len(), 1);
    let completed = Instant::now();
    daemon.refreshed(id, Ok(peer));
    let remote = daemon.clients[&id].remote.as_ref().expect("remote");
    assert!(!remote.refresh.running);
    assert_eq!(remote.refresh.due, completed + Duration::from_millis(300));
    daemon.link = None;
    tokio::time::advance(Duration::from_millis(300)).await;
    let rescheduled = Instant::now();
    daemon.refresh_due(rescheduled);
    assert_eq!(
        daemon.clients[&id]
            .remote
            .as_ref()
            .expect("remote")
            .refresh
            .due,
        rescheduled + Duration::from_millis(300)
    );
    daemon.refreshes.abort_all();
    tasks.abort_all();
    drop(daemon);
    std::fs::remove_dir_all(directory).expect("cleanup");
}
async fn read_frame(stream: &mut UnixStream) -> Value {
    use tokio::io::AsyncReadExt;
    let mut header = [0_u8; 4];
    tokio::time::timeout(Duration::from_secs(2), stream.read_exact(&mut header))
        .await
        .expect("bounded frame")
        .expect("frame header");
    let mut body = vec![0; usize::try_from(u32::from_be_bytes(header)).expect("small frame")];
    stream.read_exact(&mut body).await.expect("frame body");
    serde_json::from_slice(&body).expect("frame JSON")
}

fn remote_daemon(name: &str) -> (Daemon, PathBuf, crate::tailscale::fake::Fake) {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("canonical temporary directory")
        .join(format!("gw-{name}-{}", random_id().expect("nonce")));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private directory");
    let fake = crate::tailscale::fake::Fake::new(crate::tailscale::fake::SCRIPT);
    let config = Config::parse(&serde_json::to_vec(&json!({"machineId":"alpha","socketPath":directory.join("s"),"scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["discover","push"]}],"remote":{"endpoint":{"mode":"connect","address":"127.0.0.1:9"},"tailscale":fake.program()}})).expect("config JSON")).expect("remote config");
    let daemon = Daemon::bind(config).expect("binds; the link never runs here");
    assert!(
        daemon.remote_degraded_reason().is_none(),
        "trusted fake CLI"
    );
    assert!(
        daemon.link_frame("x").is_none(),
        "no link.state names a machine before whois identified one"
    );
    (daemon, directory, fake)
}

#[tokio::test]
async fn every_session_gets_link_state_and_fails_fast_with_link_down() {
    let (mut daemon, directory, _fake) = remote_daemon("link-down");
    daemon
        .link
        .as_mut()
        .expect("configured link")
        .identified("beta");
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    let (first, mut first_peer) = UnixStream::pair().expect("sockets");
    let (second, mut second_peer) = UnixStream::pair().expect("sockets");
    daemon
        .accept(first, &events, &mut tasks)
        .expect("first connection");
    daemon
        .accept(second, &events, &mut tasks)
        .expect("second connection");
    let register = |nonce: &str| json!({"v":2,"op":"register","rid":"00000000000000000000000000000001","sessionId":"s","runtimeNonce":nonce,"scopeIds":["team"],"label":"fixture"});
    daemon.handle(
        ConnectionId(1),
        register("00000000000000000000000000000002"),
    );
    daemon.handle(
        ConnectionId(2),
        register("00000000000000000000000000000003"),
    );
    for peer in [&mut first_peer, &mut second_peer] {
        assert_eq!(read_frame(peer).await["outcome"]["tag"], "ok");
        let state = read_frame(peer).await;
        assert_eq!(state["op"], "link.state");
        assert_eq!(state["machineId"], "beta");
        assert_eq!(state["state"], "probing", "dialing, never up");
        assert_eq!(state["rid"], "00000000000000000000000000000001");
    }
    let send = |rid: &str| json!({"v":2,"op":"send","rid":rid,"to":{"machineId":"beta","sessionId":"remote","runtimeNonce":"00000000000000000000000000000009"},"scopeId":"team","budgetMs":15000,"message":{"id":"0000000000000000000000000000000a","kind":"update","content":"hi","format":"text"}});
    daemon.handle(ConnectionId(1), send("00000000000000000000000000000004"));
    let refused = read_frame(&mut first_peer).await;
    assert_eq!(refused["outcome"]["tag"], "not_admitted");
    assert_eq!(
        refused["outcome"]["code"], "link_down",
        "fails fast with a distinct code"
    );
    assert!(wire::validate_value(&refused, Role::LocalClient).is_ok());
    daemon.handle(ConnectionId(2), send("00000000000000000000000000000005"));
    assert_eq!(
        read_frame(&mut second_peer).await["outcome"]["code"],
        "link_down",
        "no session is left on the old no_route code"
    );
    daemon.announce_link();
    daemon.announce_link();
    drop(daemon);
    tasks.abort_all();
    std::fs::remove_dir_all(directory).expect("cleanup");
}
