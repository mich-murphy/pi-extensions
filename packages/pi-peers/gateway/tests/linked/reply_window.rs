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

    /// Sends beta's reply `n` and returns the delivery once alpha's session holds it.
    fn deliver_reply(&mut self, n: u32, budget_ms: u32) -> Value {
        let message = reply_answer("reply", n, &self.alpha_peer, &self.original);
        write(
            &mut self.b,
            &json!({"v":2,"op":"send","rid":rid(n),"to":self.alpha_peer,"scopeId":"team","budgetMs":budget_ms,"message":message}),
        );
        let delivery = read(&mut self.a);
        assert_eq!(
            delivery["message"], message,
            "alpha's session holds reply {n}"
        );
        delivery
    }

    /// Alpha's session answers `delivery` with a definite refusal.
    fn refuse(&mut self, delivery: &Value) {
        write(
            &mut self.a,
            &json!({"v":2,"op":"result","rid":delivery["rid"],"forOp":"deliver","outcome":{"tag":"not_admitted","messageId":delivery["message"]["id"],"code":"overloaded","resource":"inbox"}}),
        );
    }

    /// Checks that beta learns reply `n` may or may not have been admitted.
    fn expect_unknown(&mut self, n: u32, code: &str) {
        assert_eq!(
            read(&mut self.b)["outcome"],
            json!({"tag":"unknown","messageId":rid(n),"code":code})
        );
    }

    /// Reconnects alpha's session under its old identity once the gateway has let it go.
    fn rejoin(&mut self) {
        for _ in 0..30 {
            let mut stream = self.alpha.connect();
            write(
                &mut stream,
                &json!({"v":2,"op":"register","rid":rid(50),"sessionId":self.alpha_peer["sessionId"],"runtimeNonce":self.alpha_peer["runtimeNonce"],"scopeIds":["team","private"],"label":"rejoined"}),
            );
            let result = read(&mut stream);
            if result["outcome"]["tag"] == "ok" {
                assert_eq!(result["outcome"]["value"]["peer"], self.alpha_peer);
                self.a = stream;
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("alpha's session never rejoined: {}", self.alpha.stderr());
    }

    /// Checks that a new reply `n` to the same request is refused as already spent.
    fn expect_spent(&mut self, n: u32) {
        let message = reply_answer("reply", n, &self.alpha_peer, &self.original);
        send_in(&mut self.b, &self.alpha_peer, n, "team", &message);
        assert_eq!(
            read(&mut self.b)["outcome"],
            json!({"tag":"not_admitted","messageId":rid(n),"code":"forbidden"}),
            "a reply that may have arrived must not be followed by a second one"
        );
        assert!(
            self.alpha.logged("\"reason\":\"reply-spent\""),
            "{}",
            self.alpha.stderr()
        );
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
fn a_reply_whose_session_drops_before_its_receipt_stays_spent() {
    let mut link = reply_only_link();
    link.deliver_reply(44, 15_000);
    link.a
        .shutdown(std::net::Shutdown::Both)
        .expect("drop alpha's session");
    link.expect_unknown(44, "unavailable");
    link.rejoin();
    link.expect_spent(45);
}

#[test]
fn a_reply_answered_with_another_messages_receipt_stays_spent() {
    let mut link = reply_only_link();
    let mut wrong = receipt(&link.deliver_reply(44, 15_000), "verified");
    wrong["outcome"]["messageId"] = json!(rid(999));
    write(&mut link.a, &wrong);
    link.expect_unknown(44, "protocol_error");
    link.rejoin();
    link.expect_spent(45);
}

#[test]
fn a_refusal_after_the_reply_timed_out_does_not_reopen_it() {
    let mut link = reply_only_link();
    let delivery = link.deliver_reply(44, 2_500);
    link.expect_unknown(44, "unavailable");
    link.refuse(&delivery);
    write(
        &mut link.a,
        &json!({"v":2,"op":"discover","rid":rid(51),"scopeIds":["team"],"watch":false}),
    );
    assert_eq!(
        read(&mut link.a)["rid"],
        rid(51),
        "alpha's gateway has read the late refusal"
    );
    link.expect_spent(45);
}

#[test]
fn a_refused_reply_can_be_replaced_once() {
    let mut link = reply_only_link();
    let refused = link.deliver_reply(44, 15_000);
    link.refuse(&refused);
    assert_eq!(read(&mut link.b)["outcome"]["tag"], "not_admitted");
    let replacement = link.deliver_reply(45, 15_000);
    write(&mut link.a, &receipt(&replacement, "verified"));
    assert_eq!(read(&mut link.b)["outcome"]["tag"], "admitted");
    link.expect_spent(46);
}
