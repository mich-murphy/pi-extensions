#![doc = "Real-process checks for Unix socket isolation, replacement and restart."]

use std::fs;
use std::os::unix::fs::MetadataExt as _;

use rustix::process::Signal;
use tokio::net::UnixListener;
use tokio::time::timeout;

#[path = "support/gateway_client.rs"]
mod gateway_client;
#[path = "support/gateway_process.rs"]
mod gateway_process;
#[path = "socket_isolation/restart_volatility.rs"]
mod restart_volatility;
#[path = "support/socket_directory.rs"]
mod socket_directory;
#[path = "socket_isolation/socket_races.rs"]
mod socket_races;

use gateway_client::{DEADLINE, Discovery, exchange, framed, send};
use gateway_process::Gateway;

#[tokio::test]
async fn malformed_body_discards_buffered_suffix_without_poisoning_healthy_sockets() {
    let mut gateway = Gateway::new();
    let mut bad = gateway.start().await;
    let bad_peer = bad.register("bad", 10).await;
    let (mut target, to) = gateway.session("target", 20).await;
    let (mut healthy, from) = gateway.session("healthy", 30).await;
    let snapshot = target.roster(2, Discovery::Watch).await;
    assert!(
        snapshot
            .iter()
            .any(|descriptor| descriptor["peer"] == bad_peer)
    );

    let suffix = send(&to, 3, 103, "must not be delivered");
    let batch = [framed(b"{"), framed(suffix.to_string().as_bytes())].concat();
    bad.write_bytes(&batch).await;
    target.event(2, "remove", &bad_peer).await;
    bad.disconnected().await;
    exchange(
        &mut healthy,
        &from,
        &mut target,
        &send(&to, 3, 203, "healthy marker"),
    )
    .await;
}

#[tokio::test]
async fn sigterm_leaves_the_replacement_socket_incarnation_in_place() {
    let mut gateway = Gateway::new();
    let mut participant = gateway.start().await;
    participant.register("alive", 10).await;
    let socket = gateway.socket();
    let original = fs::symlink_metadata(&socket).expect("daemon socket");
    fs::rename(&socket, gateway.path().join("old")).expect("move live socket aside");
    let replacement = UnixListener::bind(&socket).expect("bind replacement listener");
    let bound = fs::symlink_metadata(&socket).expect("replacement socket");
    assert_ne!(original.ino(), bound.ino(), "distinct live incarnations");

    assert!(gateway.stop(Signal::TERM).await.success(), "graceful exit");
    let remaining =
        fs::symlink_metadata(&socket).expect("replacement pathname must survive shutdown");
    assert_eq!(
        (remaining.dev(), remaining.ino()),
        (bound.dev(), bound.ino())
    );
    let _client = gateway.connect().await;
    let _accepted = timeout(DEADLINE, replacement.accept())
        .await
        .expect("replacement accept deadline")
        .expect("replacement receives the connection");
}
