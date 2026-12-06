use serde_json::{Value, json};

use super::gateway_client::{
    Client, Discovery, admitted, check_delivery, discover, exchange, framed, no_route, receipt,
    rid, send,
};
use super::gateway_process::Gateway;

#[tokio::test]
async fn two_live_origins_can_hold_the_same_caller_rid_and_receive_reversed_receipts() {
    let mut gateway = Gateway::new();
    let mut a = gateway.start().await;
    let alice = a.register("alice", 10).await;
    let (mut b, bob) = gateway.session("bob", 20).await;
    let (mut target, to) = gateway.session("target", 30).await;
    let first = send(&to, 2, 102, "from Alice");
    let second = send(&to, 2, 202, "from Bob");

    a.write(&first).await;
    let alice_delivery = target.read().await;
    check_delivery(&alice_delivery, &alice, &first);
    b.write(&second).await;
    let bob_delivery = target.read().await;
    check_delivery(&bob_delivery, &bob, &second);
    assert_ne!(
        alice_delivery["rid"], bob_delivery["rid"],
        "distinct pending hops"
    );

    target.write(&receipt(&bob_delivery)).await;
    assert_eq!(b.result(&second).await, admitted(&second));
    target.write(&receipt(&alice_delivery)).await;
    assert_eq!(a.result(&first).await, admitted(&first));
}

enum Handoff {
    JoinFirst,
    EofFirst,
}

async fn replacement_order(order: Handoff) {
    let mut gateway = Gateway::new();
    let mut old = gateway.start().await;
    let old_peer = old.register("runtime", 10).await;
    let (mut recipient, to) = gateway.session("recipient", 20).await;
    let (mut watcher, _) = gateway.session("watcher", 30).await;
    assert!(
        watcher
            .roster(2, Discovery::Watch)
            .await
            .iter()
            .any(|p| p["peer"] == old_peer)
    );
    let first = send(&to, 2, 102, "retire this origin's forward on EOF");
    old.write(&first).await;
    let delivery = recipient.read().await;
    check_delivery(&delivery, &old_peer, &first);

    let (mut new, new_peer) = if matches!(order, Handoff::JoinFirst) {
        let replacement = gateway.session("runtime", 11).await;
        watcher.event(2, "upsert", &replacement.1).await;
        drop(old);
        watcher.event(2, "remove", &old_peer).await;
        replacement
    } else {
        drop(old);
        watcher.event(2, "remove", &old_peer).await;
        let replacement = gateway.session("runtime", 11).await;
        watcher.event(2, "upsert", &replacement.1).await;
        replacement
    };

    let fresh = send(&to, 2, 202, "replacement reuses caller RID");
    new.write(&fresh).await;
    let fresh_delivery = recipient.read().await;
    check_delivery(&fresh_delivery, &new_peer, &fresh);
    recipient.write(&receipt(&delivery)).await;
    recipient.write(&receipt(&fresh_delivery)).await;
    assert_eq!(new.result(&fresh).await, admitted(&fresh));
    no_route(
        &mut recipient,
        &send(&old_peer, 3, 303, "old runtime has left"),
    )
    .await;
    exchange(
        &mut recipient,
        &to,
        &mut new,
        &send(&new_peer, 4, 404, "only the new reference routes"),
    )
    .await;
}

#[tokio::test]
async fn replacement_routing_and_pending_receipts_are_bound_to_the_runtime_on_both_sides_of_eof() {
    replacement_order(Handoff::JoinFirst).await;
    replacement_order(Handoff::EofFirst).await;
}

async fn dispatch_with_marker(origin: &mut Client, request: &Value, marker: &Value) -> bool {
    let batch = [request, marker]
        .map(|v| framed(v.to_string().as_bytes()))
        .concat();
    origin.write_bytes(&batch).await;
    let first = origin.read().await;
    if first["rid"] == marker["rid"] {
        assert_eq!(first["forOp"], "discover");
        assert_eq!(first["outcome"]["tag"], "ok");
        return true;
    }
    assert_eq!(first["op"], "result");
    assert_eq!(first["rid"], request["rid"]);
    assert_eq!(first["forOp"], "send");
    assert_eq!(
        first["outcome"],
        json!({"tag":"not_admitted","messageId":request["message"]["id"],
        "code":"overloaded","resource":"buffers"}),
        "must observe buffer pressure, not an operation or time limit"
    );
    assert_eq!(origin.result(marker).await["tag"], "ok");
    false
}

async fn fill_nonreader(gateway: &Gateway, to: &Value, content: &str, origins: &mut Vec<Client>) {
    for index in 1..=8 {
        let (mut origin, _) = gateway
            .session(&format!("pressure-{index}"), 100 + index)
            .await;
        for attempt in 1..=6 {
            let number = 10 + attempt;
            let frame = send(to, number, index * 100 + attempt, content);
            if !dispatch_with_marker(
                &mut origin,
                &frame,
                &discover(20 + attempt, Discovery::Snapshot),
            )
            .await
            {
                origins.push(origin);
                return;
            }
        }
        origins.push(origin);
    }
    panic!("did not reach real socket backpressure within the fixture's bounded traffic");
}

#[tokio::test]
async fn a_full_destination_buffer_does_not_stop_an_independent_exchange() {
    let mut gateway = Gateway::new();
    let mut held = gateway.start().await;
    rustix::net::sockopt::set_socket_recv_buffer_size(&held.0, 4096).expect("small receive buffer");
    let to = held.register("held", 10).await;
    let (mut healthy, from) = gateway.session("healthy", 20).await;
    let (mut target, healthy_to) = gateway.session("target", 30).await;
    let mut origins = Vec::new();
    fill_nonreader(&gateway, &to, &"x".repeat(23_000), &mut origins).await;

    exchange(
        &mut healthy,
        &from,
        &mut target,
        &send(&healthy_to, 2, 102, "independent marker"),
    )
    .await;

    let first = held.read().await;
    assert_eq!(
        first["to"], to,
        "release the held reader only after the healthy receipt"
    );
    assert_eq!(first["message"]["id"], rid(101));
    held.write(&receipt(&first)).await;
    assert_eq!(
        origins[0].result(&json!({"op":"send","rid":rid(11)})).await,
        admitted(&first)
    );
}
