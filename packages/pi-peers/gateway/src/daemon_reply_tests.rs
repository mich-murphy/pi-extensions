//! Cross-platform reply-window tests at the daemon's link and transport boundaries.
use std::net::IpAddr;
use std::time::UNIX_EPOCH;

use super::tests::{linked_fixture, record_reply_window};
use super::*;
use crate::remote::{Authenticated, Refusal};
use crate::replies::{Answer, Denied, MAX_UPDATES};
use crate::tailscale::{Failure, Peer};
use std::path::PathBuf;
use tokio::net::{TcpListener, TcpStream};

/// Connection assigned by the fixture.
const ID: ConnectionId = ConnectionId(1);

/// A bound link, its transport, and the private directory removed when the test ends.
struct Linked {
    daemon: Daemon,
    _stream: UnixStream,
    tasks: JoinSet<ConnectionId>,
    directory: Directory,
}

/// Removes the test's socket directory after the daemon is dropped.
struct Directory(PathBuf);

impl Drop for Directory {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("cleanup");
    }
}

impl Linked {
    /// Creates one linked remote with a live window.
    fn new() -> Self {
        let caps = json!([{"scopes":["team"],"allow":["reply"]}]);
        let (mut daemon, directory, stream, tasks) = linked_fixture("window", &caps);
        record_reply_window(&mut daemon, ID);
        Self {
            daemon,
            _stream: stream,
            tasks,
            directory: Directory(directory),
        }
    }

    /// Returns the identity and addresses of the fixture's remote.
    fn peer(&self) -> Peer {
        self.daemon.clients[&ID]
            .remote
            .as_ref()
            .expect("linked remote")
            .peer
            .clone()
    }

    /// Hands a deterministic setup result to the daemon.
    fn refuse(&mut self, refusal: Refusal) {
        let (events, _receive) = mpsc::channel(68);
        self.daemon
            .link_step(Step::Refused(refusal), &events, &mut self.tasks)
            .expect("refuse link");
    }
    /// Delivers the successful setup result a listener hands to the daemon.
    async fn accept_setup(&mut self, peer: Peer) {
        let (accepted, _dialler) = accepted_stream(peer).await;
        let (events, _receive) = mpsc::channel(68);
        self.daemon
            .link_step(Step::Linked(Box::new(accepted)), &events, &mut self.tasks)
            .expect("handle listener setup");
    }

    /// Checks whether the daemon already recorded an event under this audit key.
    fn audited(&mut self, key: &str) -> bool {
        self.daemon
            .events
            .record(key, json!({}), Instant::now(), UNIX_EPOCH)
            .is_none()
    }
}

/// Pairs a real stream with the trusted identity normally returned by listener setup.
pub(super) async fn accepted_stream(peer: Peer) -> (Authenticated, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("TCP fixture");
    let dialler = TcpStream::connect(listener.local_addr().expect("fixture address"))
        .await
        .expect("connect fixture");
    let (stream, remote) = listener.accept().await.expect("accept fixture");
    (
        Authenticated {
            local: stream.local_addr().expect("fixture address"),
            stream,
            peer,
            remote,
        },
        dialler,
    )
}

/// Configures a listener without requiring a Tailscale installation.
pub(super) fn listen_config(socket: &Path, seconds: u64) -> Config {
    let config = json!({"machineId":"alpha","socketPath":socket,"scopeIds":["team"],"policies":[],
        "remote":{"tailscale":"/bin/echo","endpoint":{"mode":"listen","address":"127.0.0.1:0"},"replyWindowSeconds":seconds}});
    Config::parse(config.to_string().as_bytes()).expect("listener config")
}

/// Builds the metadata an answer needs to match the original send.
fn answer(kind: &str, message_id: &str) -> Value {
    let local = json!({"machineId":"alpha","sessionId":"me","runtimeNonce":"00000000000000000000000000000001"});
    let remote = json!({"machineId":"beta","sessionId":"you","runtimeNonce":"00000000000000000000000000000002"});
    json!({"from":remote,"to":local,"scopeId":"team","message":{"kind":kind,"replyTo":{"sender":local,"messageId":message_id}}})
}

/// Records a fixture message and returns a matching answer of the requested kind.
fn sent(daemon: &mut Daemon, kind: &str, number: u8) -> Value {
    let message_id = format!("{number:032x}");
    let answer = answer(kind, &message_id);
    let send = json!({"to":answer["from"],"scopeId":"team","message":{"id":message_id}});
    assert_eq!(daemon.record_sent(ID, &answer["to"], &send), Ok(true));
    answer
}

/// Places an answer in flight without waiting for a local recipient to acknowledge it.
fn pending(daemon: &mut Daemon, request: &Value, rid: &str) {
    assert_eq!(daemon.remote_admits(ID, request, "team"), Ok(()));
    daemon.reserve_remote_answer(ID, request, rid);
    let reservation = daemon
        .buffers
        .reserve(ID, BufferClass::Data, 1)
        .expect("forward budget");
    daemon.forwards.insert(
        rid.to_owned(),
        Forward {
            origin: ID,
            destination: ConnectionId(2),
            request: request.clone(),
            deadline: Instant::now() + OPERATION_TIMEOUT,
            reservation,
        },
    );
}

/// Lost forwards spend their reservations, even if a stale refusal tries to reopen one.
#[tokio::test]
async fn disconnect_settles_pending_answers_and_restores_the_rest() {
    let mut link = Linked::new();
    let peer = link.peer();
    let reply = sent(&mut link.daemon, "reply", 1);
    let update = sent(&mut link.daemon, "update", 2);
    pending(&mut link.daemon, &reply, "reply");
    for n in 0..MAX_UPDATES {
        pending(&mut link.daemon, &update, &format!("update-{n}"));
    }
    link.daemon.disconnect(ID);
    assert!(link.daemon.forwards.is_empty());
    let mut restored = link.daemon.take_reply_windows(&peer);
    restored.settle_answer(&reply, "reply", AnswerOutcome::Refused);
    restored.settle_answer(&update, "update-0", AnswerOutcome::Refused);
    let now = Instant::now();
    assert_eq!(
        restored.authorize_answer(&reply, "team", Answer::Reply, now),
        Err(Denied::Spent)
    );
    assert_eq!(
        restored.authorize_answer(&update, "team", Answer::Update, now),
        Err(Denied::Spent)
    );
    assert_eq!(
        restored.authorize_answer(
            &answer("reply", "0000000000000000000000000000000a"),
            "team",
            Answer::Reply,
            now
        ),
        Ok(())
    );
}

/// Refusals that invalidate authenticated identity or authority during setup.
const REVOCATIONS: [Failure; 7] = [
    Failure::NotFound,
    Failure::Refused("address"),
    Failure::Refused("caps-bounds"),
    Failure::Refused("expired"),
    Failure::Refused("name"),
    Failure::Refused("no-caps"),
    Failure::Refused("self"),
];

/// Setup failures that do not invalidate an unchanged authenticated identity.
const TRANSIENT: [Failure; 6] = [
    Failure::Refused("local-address"),
    Failure::Refused("timeout"),
    Failure::Refused("unreachable"),
    Failure::Error,
    Failure::Missing,
    Failure::NotRunning,
];

/// Revocation for an active peer clears its table before the connection can park it.
#[tokio::test]
async fn setup_revocation_closes_the_active_link_without_parking() {
    for failure in REVOCATIONS {
        let mut link = Linked::new();
        let peer = link.peer();
        link.refuse(Refusal {
            failure,
            address: Some(peer.ip),
            peer: None,
        });
        assert!(link.daemon.clients[&ID].failed, "{failure:?}");
        link.daemon.cleanup();
        assert_eq!(
            link.daemon.take_reply_windows(&peer).len(),
            0,
            "{failure:?}"
        );
    }
}

/// A granted node identified by `StableID` has drifted even when it renames and changes address.
#[tokio::test]
async fn granted_rename_revokes_the_active_link_without_parking() {
    let mut link = Linked::new();
    let mut changed = link.peer();
    changed.machine_id = "gamma".to_owned();
    changed.ip = "100.64.0.3".parse().expect("new address");
    changed.addresses = vec![changed.ip];
    link.accept_setup(changed).await;
    assert!(link.audited("link_refused:busy"));
    assert_revoked(&mut link, "name-changed");
}

/// Setup can detect rekeying even on a secondary address and under another name.
#[tokio::test]
async fn granted_rekey_at_a_known_address_revokes_the_active_link_without_parking() {
    let mut link = Linked::new();
    let address = "fd7a:115c:a1e0::2".parse().expect("secondary address");
    link.daemon
        .clients
        .get_mut(&ID)
        .and_then(|client| client.remote.as_mut())
        .expect("active remote")
        .peer
        .addresses
        .push(address);
    let mut changed = link.peer();
    changed.ip = address;
    changed.addresses = vec![address];
    changed.stable_id = "n-new".to_owned();
    changed.machine_id = "gamma".to_owned();
    link.accept_setup(changed).await;
    assert!(link.audited("link_refused:busy"));
    assert_revoked(&mut link, "stable-id-changed");
}

/// A capless peer can be identified as a replacement by machine name alone.
#[tokio::test]
async fn refusal_for_the_same_name_at_a_new_address_revokes_the_active_link() {
    let mut link = Linked::new();
    let mut changed = crate::tailscale::tests_support::peer(&link.peer().machine_id, &json!([]));
    changed.stable_id = "n-new".to_owned();
    changed.ip = "100.64.0.3".parse().expect("new address");
    changed.addresses = vec![changed.ip];
    link.refuse(Refusal {
        failure: Failure::Refused("no-caps"),
        address: Some(changed.ip),
        peer: Some(Box::new(changed)),
    });
    assert_revoked(&mut link, "stable-id-changed");
}

/// An unrelated granted peer is refused as busy without affecting the active link.
#[tokio::test]
async fn a_granted_unrelated_peer_keeps_the_active_link_and_its_windows() {
    let mut link = Linked::new();
    let peer = link.peer();
    let mut unrelated = peer.clone();
    unrelated.stable_id = "n-new".to_owned();
    unrelated.machine_id = "gamma".to_owned();
    unrelated.ip = "100.64.0.3".parse().expect("unrelated address");
    unrelated.addresses = vec![unrelated.ip];
    link.accept_setup(unrelated).await;
    assert!(link.audited("link_refused:busy"));
    assert_eq!(link.daemon.remote_id(), Some(ID));
    assert_eq!(link.daemon.clients.len(), 1);
    link.daemon.disconnect(ID);
    assert_eq!(link.daemon.take_reply_windows(&peer).len(), 1);
}

/// Revocation immediately clears the old link and leaves no table for reconnects.
fn assert_revoked(link: &mut Linked, reason: &str) {
    assert_eq!(link.daemon.clients.len(), 1, "new stream was not admitted");
    let client = &link.daemon.clients[&ID];
    assert!(client.failed, "active link was not revoked: {reason}");
    assert_eq!(client.remote.as_ref().expect("old remote").replies.len(), 0);
    assert!(link.audited(&format!("link_revoked:{reason}")));
    link.daemon.cleanup();
    assert!(link.daemon.clients.is_empty());
    assert!(link.daemon.parked_replies.is_none());
}

/// Transient failures and refusals concerning other nodes don't close an active link.
#[tokio::test]
async fn other_setup_failures_keep_the_active_link_and_its_windows() {
    let mut link = Linked::new();
    let peer = link.peer();
    for failure in TRANSIENT {
        link.refuse(Refusal {
            failure,
            address: Some(peer.ip),
            peer: Some(Box::new(peer.clone())),
        });
        assert_eq!(link.daemon.remote_id(), Some(ID), "{failure:?}");
    }
    link.refuse(Refusal {
        failure: Failure::NotFound,
        address: Some("100.64.0.3".parse().expect("other address")),
        peer: None,
    });
    assert_eq!(link.daemon.remote_id(), Some(ID));
    link.daemon.disconnect(ID);
    assert_eq!(link.daemon.take_reply_windows(&peer).len(), 1);
}

/// A refusal for a finished transport must run after cleanup parks its table, not before.
#[tokio::test]
async fn setup_refusal_settles_an_inactive_link_before_invalidating() {
    let mut link = Linked::new();
    let peer = link.peer();
    link.daemon.clients[&ID].source.withdraw();
    link.refuse(Refusal {
        failure: Failure::NotFound,
        address: Some(peer.ip),
        peer: None,
    });
    assert!(!link.daemon.clients.contains_key(&ID));
    assert_eq!(link.daemon.take_reply_windows(&peer).len(), 0);
}

/// The same revocation and transient cases apply when the link is no longer active.
#[tokio::test]
async fn setup_refusals_distinguish_revocation_from_transient_or_unrelated_failures() {
    for (failure, same_address, kept) in REVOCATIONS
        .into_iter()
        .map(|failure| (failure, true, 0))
        .chain(TRANSIENT.into_iter().map(|failure| (failure, true, 1)))
        .chain([(Failure::NotFound, false, 1)])
    {
        let mut link = Linked::new();
        let peer = link.peer();
        let address = if same_address {
            peer.ip
        } else {
            "100.64.0.3".parse().expect("other address")
        };
        link.daemon.disconnect(ID);
        link.daemon.invalidate_parked_replies(&Refusal {
            failure,
            address: Some(address),
            peer: None,
        });
        assert_eq!(
            link.daemon.take_reply_windows(&peer).len(),
            kept,
            "{failure:?}, {address}"
        );
    }
}

/// A refusal can refer to the parked peer by any of its known addresses.
#[tokio::test]
async fn a_refusal_on_the_peers_ipv6_address_invalidates_an_ipv4_links_windows() {
    let mut link = Linked::new();
    let ipv6: IpAddr = "fd7a:115c:a1e0::2".parse().expect("peer IPv6 address");
    link.daemon
        .clients
        .get_mut(&ID)
        .and_then(|client| client.remote.as_mut())
        .expect("remote")
        .peer
        .addresses
        .push(ipv6);
    let peer = link.peer();
    link.daemon.disconnect(ID);
    link.refuse(Refusal {
        failure: Failure::NotFound,
        address: Some(ipv6),
        peer: None,
    });
    assert_eq!(link.daemon.take_reply_windows(&peer).len(), 0);
}

/// A whois identity match invalidates parked windows even from an unfamiliar address.
#[tokio::test]
async fn a_refusal_at_a_new_address_invalidates_by_stable_id_or_machine_name() {
    for changed_name in [true, false] {
        let mut link = Linked::new();
        let peer = link.peer();
        let mut changed = peer.clone();
        changed.ip = "100.64.0.3".parse().expect("new address");
        changed.addresses = vec![changed.ip];
        if changed_name {
            changed.machine_id = "gamma".to_owned();
        } else {
            changed.stable_id = "n-new".to_owned();
        }
        link.daemon.disconnect(ID);
        link.refuse(Refusal {
            failure: Failure::Refused("unreachable"),
            address: Some(changed.ip),
            peer: Some(Box::new(changed)),
        });
        assert_eq!(
            link.daemon.take_reply_windows(&peer).len(),
            0,
            "changed name: {changed_name}"
        );
    }
}

/// A refresh can revoke only the parked table from the connection it checked.
#[tokio::test]
async fn a_late_refresh_revokes_the_originating_parked_windows() {
    let caps = json!([{"scopes":["team"],"allow":["reply"]}]);
    let mut renamed = crate::tailscale::tests_support::peer("beta", &caps);
    let mut rekeyed = renamed.clone();
    renamed.machine_id = "gamma".to_owned();
    rekeyed.stable_id = "n-other".to_owned();
    let empty = crate::tailscale::tests_support::peer("beta", &json!([]));
    for (reason, result) in [
        ("stable-id-changed", Ok(rekeyed)),
        ("name-changed", Ok(renamed)),
        ("no-caps", Ok(empty)),
        ("not-found", Err(Failure::NotFound)),
        ("expired", Err(Failure::Refused("expired"))),
        ("refresh-failed", Err(Failure::Error)),
    ] {
        let mut link = Linked::new();
        let peer = link.peer();
        link.daemon.refreshed(ID, Err(Failure::NotRunning));
        link.daemon.disconnect(ID);
        link.daemon
            .refreshed(ConnectionId(2), Err(Failure::NotFound));
        assert!(link.daemon.parked_replies.is_some(), "wrong origin");
        link.daemon.refreshed(ID, result);
        assert_eq!(link.daemon.take_reply_windows(&peer).len(), 0, "{reason}");
        assert!(
            link.daemon
                .events
                .record(
                    &format!("link_revoked:{reason}"),
                    json!({}),
                    Instant::now(),
                    UNIX_EPOCH
                )
                .is_none(),
            "{reason} was audited"
        );
    }
}

/// A late refresh with no revocation must not discard a parked table.
#[tokio::test]
async fn a_late_refresh_tolerates_one_failure_and_empty_caps_for_a_connector() {
    let mut link = Linked::new();
    let peer = link.peer();
    link.daemon
        .clients
        .get_mut(&ID)
        .and_then(|client| client.remote.as_mut())
        .expect("remote")
        .listening = false;
    link.daemon.disconnect(ID);
    link.daemon.refreshed(ID, Err(Failure::Error));
    assert!(
        link.daemon.parked_replies.is_some(),
        "first refresh failure"
    );
    link.daemon.refreshed(
        ID,
        Ok(crate::tailscale::tests_support::peer("beta", &json!([]))),
    );
    assert_eq!(link.daemon.take_reply_windows(&peer).len(), 1);
}

/// A daemon loads the override from config and measures expiry from the original send.
#[tokio::test]
async fn the_daemon_uses_the_configured_reply_window() {
    let link = Linked::new();
    let config = listen_config(&link.directory.0.join("overridden"), 91);
    let mut daemon = Daemon::bind(config).expect("daemon with a custom window");
    let mut replies = daemon.take_reply_windows(&link.peer());
    let id = "0000000000000000000000000000000a";
    let reply = answer("reply", id);
    let now = Instant::now();
    assert_eq!(
        replies.sent(&reply["to"], &reply["from"], "team", id, now),
        Ok(true)
    );
    assert_eq!(
        replies.authorize_answer(&reply, "team", Answer::Reply, now + Duration::from_secs(90)),
        Ok(())
    );
    assert_eq!(
        replies.authorize_answer(&reply, "team", Answer::Reply, now + Duration::from_secs(91)),
        Err(Denied::Expired)
    );
}

/// Emitting a link-down audit event does not mutate reply windows.
#[tokio::test(start_paused = true)]
async fn auditing_link_down_does_not_prune_the_reply_table() {
    let mut link = Linked::new();
    tokio::time::advance(crate::remote::DEFAULT_REPLY_WINDOW).await;
    link.daemon.audit_link_down(ID);
    let remote = link.daemon.clients[&ID].remote.as_ref().expect("remote");
    assert_eq!(remote.replies.len(), 1);
}

/// A remaining remote keeps the listener connected when a prior remote disconnects.
#[tokio::test]
async fn disconnect_leaves_the_breaker_up_if_another_remote_remains() {
    let mut link = Linked::new();
    let config = listen_config(&link.daemon.config.socket_path, 91);
    let prepared = config
        .remote
        .expect("remote settings")
        .prepare("alpha")
        .expect("prepared listener");
    link.daemon.link = Some(Driver::new(prepared).expect("bound driver"));
    link.daemon.link.as_mut().expect("listener").connected();
    let (accepted, _dialler) = accepted_stream(link.peer()).await;
    let (events, _receive) = mpsc::channel(68);
    let replacement = ConnectionId(link.daemon.next_generation);
    link.daemon
        .activate(accepted, &events, &mut link.tasks)
        .expect("replacement remote");

    link.daemon.disconnect(ID);

    assert_eq!(link.daemon.remote_id(), Some(replacement));
    assert_eq!(
        link.daemon
            .link
            .as_ref()
            .expect("listener")
            .breaker()
            .view(),
        LinkView::Up
    );
}

/// Parking drops expired entries and omits an entirely expired table.
#[tokio::test(start_paused = true)]
async fn disconnect_parks_only_unexpired_reply_entries() {
    for keep_one in [true, false] {
        let mut link = Linked::new();
        let peer = link.peer();
        tokio::time::advance(crate::remote::DEFAULT_REPLY_WINDOW).await;
        if keep_one {
            sent(&mut link.daemon, "reply", 1);
        }
        link.daemon.disconnect(ID);
        assert_eq!(link.daemon.parked_replies.is_some(), keep_one);
        assert_eq!(
            link.daemon.take_reply_windows(&peer).len(),
            usize::from(keep_one)
        );
    }
}
