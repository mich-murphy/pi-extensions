//! Reply windows between real gateway processes.
use super::*;

impl ReplyOnly {
    /// Restarts only beta's gateway, preserving the simulated session identity.
    fn reconnect(&mut self, new_stable_id: Option<&str>) {
        let remote = self.beta.remote("listen", &self.beta.address().to_string());
        self.beta.stop();
        fs::remove_file(self.beta.path("s")).expect("remove the stopped gateway's socket");
        assert!(
            self.alpha.logged("\"event\":\"link_down\""),
            "{}",
            self.alpha.stderr()
        );
        if let Some(stable_id) = new_stable_id {
            let whois = self.alpha.path(&format!("whois-{BETA}.json"));
            let mut identity: Value =
                serde_json::from_slice(&fs::read(&whois).expect("whois fixture"))
                    .expect("whois JSON");
            identity["Node"]["StableID"] = json!(stable_id);
            self.alpha.file("whois-next.json", &identity.to_string());
            fs::rename(self.alpha.path("whois-next.json"), whois).expect("replace whois fixture");
        }
        self.beta.start(&[], Some(remote));
        self.b = self.beta.connect();
        assert_eq!(register(&mut self.b, "beta-session", 1), self.beta_peer);
        let mut observer = self.alpha.connect();
        register(&mut observer, "reconnect-observer", 40);
        await_peer(&mut observer, 41, &self.beta_peer);
    }
}

#[test]
fn an_open_reply_window_survives_a_reconnect_to_the_same_node() {
    let mut link = reply_only_link();
    link.reconnect(None);
    let mut recipient = link.a.try_clone().expect("alpha's session socket");
    let expected = link.beta_peer.clone();
    let receive = std::thread::spawn(move || {
        let delivered = read(&mut recipient);
        assert_eq!(delivered["from"], expected);
        assert_eq!(delivered["message"]["kind"], "reply");
        write(&mut recipient, &receipt(&delivered, "verified"));
    });
    let answer = reply_answer("reply", 42, &link.alpha_peer, &link.original);
    send_in(&mut link.b, &link.alpha_peer, 42, "team", &answer);
    assert_eq!(
        read(&mut link.b)["outcome"],
        json!({"tag":"admitted","messageId":rid(42),"correlation":"verified","durable":false}),
        "alpha must admit beta's reply to the request sent before reconnect"
    );
    receive
        .join()
        .expect("alpha received and acknowledged the reply");
}

#[test]
fn reconnecting_with_a_different_stable_id_discards_the_previous_nodes_window() {
    let mut link = reply_only_link();
    link.reconnect(Some("n-beta-replaced"));
    let answer = reply_answer("reply", 43, &link.alpha_peer, &link.original);
    send_in(&mut link.b, &link.alpha_peer, 43, "team", &answer);
    assert_eq!(
        read(&mut link.b)["outcome"],
        json!({"tag":"not_admitted","messageId":rid(43),"code":"forbidden"}),
        "the same machine name and session tuple do not identify the same Tailscale node"
    );
}

#[test]
fn disconnecting_before_a_receipt_spends_pending_reply_and_update_slots() {
    for (kind, slots) in [("reply", 1), ("update", 8)] {
        let mut link = reply_only_link();
        for n in 50..50 + slots {
            let answer = reply_answer(kind, n, &link.alpha_peer, &link.original);
            send_in(&mut link.b, &link.alpha_peer, n, "team", &answer);
            let delivery = read(&mut link.a);
            assert_eq!(
                delivery["message"]["id"],
                rid(n),
                "delivery goes unacknowledged"
            );
        }
        link.reconnect(None);
        let answer = reply_answer(kind, 58, &link.alpha_peer, &link.original);
        send_in(&mut link.b, &link.alpha_peer, 58, "team", &answer);
        assert_eq!(
            read(&mut link.b)["outcome"]["code"],
            "forbidden",
            "unknown {kind} outcome consumes a slot"
        );
        assert!(
            link.alpha.logged("\"reason\":\"reply-spent\""),
            "{}",
            link.alpha.stderr()
        );
    }
}
