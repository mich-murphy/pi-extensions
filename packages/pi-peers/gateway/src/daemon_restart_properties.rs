use super::*;
use std::path::PathBuf;

#[hegel::test(crate::transport::transport_properties::support::property_settings(200, 57_631))]
fn restart_does_not_replace_a_pending_request(tc: hegel::TestCase) {
    use hegel::generators as gs;
    let lower = "abcdefghijklmnopqrstuvwxyz";
    let mut machine = tc.draw(gs::text().alphabet(lower).min_size(1).max_size(1));
    machine.push_str(
        &tc.draw(
            gs::text()
                .alphabet("abcdefghijklmnopqrstuvwxyz0123456789-")
                .max_size(31),
        ),
    );
    let expected = if tc.draw(gs::booleans()) {
        machine.clone()
    } else {
        tc.draw(gs::text())
    };
    tc.note(&format!(
        "machine={machine:?}, second expected={expected:?}"
    ));
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("fixture runtime")
        .block_on(async {
            check_pending_restart(&machine, &expected);
        });
}

fn check_pending_restart(machine: &str, expected: &str) {
    let directory = PathBuf::from("/tmp")
        .canonicalize()
        .expect("temporary root")
        .join(format!(
            "gw-pending-{}",
            random_id().expect("fixture nonce")
        ));
    std::fs::create_dir(&directory).expect("isolated directory");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .expect("private fixture directory");
    let bytes = serde_json::to_vec(&json!({"machineId":machine,"socketPath":directory.join("s"),"scopeIds":["team"],"policies":[]})).expect("fixture JSON");
    let mut daemon =
        Daemon::bind(Config::parse(&bytes).expect("valid config")).expect("isolated daemon");
    daemon.managed = true;
    let (events, _receive) = mpsc::channel(68);
    let mut tasks = JoinSet::new();
    let (first, _first_peer) = UnixStream::pair().expect("first requester");
    let (second, _second_peer) = UnixStream::pair().expect("second requester");
    daemon
        .accept(first, &events, &mut tasks)
        .expect("accept first requester");
    daemon
        .accept(second, &events, &mut tasks)
        .expect("accept second requester");
    daemon.handle(
        ConnectionId(1),
        json!({"v":1,"op":"gateway.restart","rid":"1".repeat(32),"expectedMachineId":machine}),
    );
    let before = daemon.restart;
    daemon.handle(
        ConnectionId(2),
        json!({"v":1,"op":"gateway.restart","rid":"2".repeat(32),"expectedMachineId":expected}),
    );
    let actual = (
        before.map(|(id, _)| id),
        daemon.restart,
        daemon.clients[&ConnectionId(2)].failed,
    );
    drop(daemon);
    tasks.abort_all();
    std::fs::remove_dir_all(directory).expect("clean fixture directory");
    assert_eq!(
        actual,
        (Some(ConnectionId(1)), before, true),
        "the second requester must not move or acknowledge the pending restart"
    );
}
