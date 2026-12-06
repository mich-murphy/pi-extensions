use std::os::unix::process::ExitStatusExt as _;

use rustix::process::Signal;

use super::gateway_client::{Discovery, check_delivery, exchange, no_route, receipt, send};
use super::gateway_process::Gateway;

#[tokio::test]
async fn crash_restart_has_no_membership_or_forward_state_from_the_old_process() {
    let mut gateway = Gateway::new();
    let mut old_origin = gateway.start().await;
    let from = old_origin.register("origin", 10).await;
    let (mut old_target, old_to) = gateway.session("target", 20).await;

    let first = send(&old_to, 2, 102, "delivered before crash without a receipt");
    old_origin.write(&first).await;
    let old_delivery = old_target.read().await;
    check_delivery(&old_delivery, &from, &first);
    let stale_receipt = receipt(&old_delivery);
    let second = send(&old_to, 3, 103, "second outstanding send without a receipt");
    old_origin.write(&second).await;
    check_delivery(&old_target.read().await, &from, &second);

    let status = gateway.stop(Signal::KILL).await;
    assert_eq!(status.signal(), Some(Signal::KILL.as_raw()));
    assert!(
        gateway.socket().exists(),
        "SIGKILL leaves the old pathname to recover"
    );
    old_origin.disconnected().await;
    old_target.disconnected().await;

    let mut observer = gateway.start().await;
    let observer_peer = observer.register("observer", 30).await;
    let snapshot = observer.roster(2, Discovery::Watch).await;
    assert_eq!(snapshot.len(), 1, "no old roster entries: {snapshot:?}");
    assert_eq!(snapshot[0]["peer"], observer_peer);
    no_route(&mut observer, &send(&from, 3, 203, "not registered yet")).await;
    no_route(&mut observer, &send(&old_to, 4, 204, "not registered yet")).await;

    let (mut origin, rejoined) = gateway.session("origin", 10).await;
    assert_eq!(
        rejoined, from,
        "the application can explicitly rejoin with the same nonce"
    );
    observer.event(2, "upsert", &rejoined).await;
    let (mut target, new_to) = gateway.session("target", 21).await;
    observer.event(2, "upsert", &new_to).await;
    no_route(
        &mut origin,
        &send(&old_to, 2, 302, "a new runtime is not the old target"),
    )
    .await;

    target.write(&stale_receipt).await;
    target.roster(4, Discovery::Snapshot).await;
    exchange(
        &mut origin,
        &rejoined,
        &mut target,
        &send(&new_to, 3, 303, "fresh send reusing a caller RID"),
    )
    .await;
}
