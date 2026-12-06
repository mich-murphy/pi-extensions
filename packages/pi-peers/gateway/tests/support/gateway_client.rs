use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::UnixStream;
use tokio::time::timeout;

pub(super) const DEADLINE: Duration = Duration::from_secs(2);

pub(crate) struct Client(pub(super) UnixStream);

#[derive(Clone, Copy)]
pub(crate) enum Discovery {
    Snapshot,
    Watch,
}

pub(crate) fn rid(number: u64) -> String {
    format!("{number:032x}")
}

pub(crate) fn framed(body: &[u8]) -> Vec<u8> {
    let length = u32::try_from(body.len()).expect("bounded fixture body");
    [length.to_be_bytes().as_slice(), body].concat()
}

impl Client {
    pub(crate) async fn write_bytes(&mut self, bytes: &[u8]) {
        timeout(DEADLINE, self.0.write_all(bytes))
            .await
            .expect("request write deadline")
            .expect("write to open fixture socket");
    }

    pub(crate) async fn write(&mut self, value: &Value) {
        self.write_bytes(&framed(value.to_string().as_bytes()))
            .await;
    }

    pub(crate) async fn read(&mut self) -> Value {
        timeout(DEADLINE, async {
            let prefix = self.0.read_u32().await.expect("gateway frame prefix");
            let length = pi_gateway::wire::body_length(prefix.to_be_bytes())
                .expect("bounded gateway output");
            let mut bytes = vec![0; length];
            self.0
                .read_exact(&mut bytes)
                .await
                .expect("gateway frame body");
            pi_gateway::wire::decode_body(&bytes, pi_gateway::wire::Role::AdapterDelivery)
                .expect("valid frame from gateway")
        })
        .await
        .expect("gateway response deadline")
    }

    pub(crate) async fn disconnected(&mut self) {
        let result = timeout(DEADLINE, self.0.read_u8())
            .await
            .expect("gateway disconnect deadline");
        assert!(
            result.is_err_and(|e| matches!(
                e.kind(),
                std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::ConnectionReset
            )),
            "old stream must close without another frame"
        );
    }

    pub(crate) async fn ask(&mut self, request: &Value) -> Value {
        self.write(request).await;
        self.result(request).await
    }

    pub(crate) async fn result(&mut self, request: &Value) -> Value {
        let response = self.read().await;
        assert_eq!(response["op"], "result", "unexpected frame: {response}");
        assert_eq!(response["rid"], request["rid"], "caller RID: {response}");
        assert_eq!(
            response["forOp"], request["op"],
            "result operation: {response}"
        );
        response["outcome"].clone()
    }

    pub(crate) async fn register(&mut self, session: &str, nonce: u64) -> Value {
        let outcome = self
            .ask(
                &json!({"v":2,"op":"register","rid":rid(1),"sessionId":session,
            "runtimeNonce":rid(nonce),"scopeIds":["team"],"label":session}),
            )
            .await;
        let peer = json!({"machineId":"alpha","sessionId":session,"runtimeNonce":rid(nonce)});
        assert_eq!(
            outcome,
            json!({"tag":"ok","value":{"peer":peer,"scopeIds":["team"]}})
        );
        peer
    }

    pub(crate) async fn roster(&mut self, number: u64, mode: Discovery) -> Vec<Value> {
        let outcome = self.ask(&discover(number, mode)).await;
        assert_eq!(outcome["tag"], "ok", "discover marker must succeed");
        assert_eq!(
            outcome["value"]["watching"],
            matches!(mode, Discovery::Watch)
        );
        outcome["value"]["peers"]
            .as_array()
            .expect("peer array")
            .clone()
    }

    pub(crate) async fn event(&mut self, watch: u64, tag: &str, peer: &Value) {
        let event = self.read().await;
        assert_eq!(event["op"], "roster.event");
        assert_eq!(event["rid"], rid(watch));
        assert_eq!(event["event"]["tag"], tag);
        let descriptor = &event["event"]["peer"];
        assert_eq!(
            if tag == "upsert" {
                &descriptor["peer"]
            } else {
                descriptor
            },
            peer
        );
    }
}

pub(crate) fn discover(number: u64, mode: Discovery) -> Value {
    json!({"v":2,"op":"discover","rid":rid(number),"scopeIds":["team"],"watch":matches!(mode, Discovery::Watch)})
}

pub(crate) fn send(to: &Value, call: u64, message: u64, content: &str) -> Value {
    json!({"v":2,"op":"send","rid":rid(call),"to":to,"scopeId":"team","budgetMs":15000,
        "message":{"id":rid(message),"kind":"request","content":content,"format":"text"}})
}

pub(crate) fn admitted(request: &Value) -> Value {
    json!({"tag":"admitted","messageId":request["message"]["id"],"correlation":"none","durable":false})
}

pub(crate) fn receipt(delivery: &Value) -> Value {
    assert_eq!(
        delivery["op"], "deliver",
        "expected delivery before any other output"
    );
    json!({"v":2,"op":"result","rid":delivery["rid"],"forOp":"deliver","outcome":admitted(delivery)})
}

pub(crate) fn check_delivery(delivery: &Value, from: &Value, request: &Value) {
    assert_eq!(delivery["op"], "deliver");
    assert_eq!(delivery["from"], *from);
    for key in ["to", "message", "scopeId"] {
        assert_eq!(delivery[key], request[key], "delivery field {key}");
    }
}

pub(crate) async fn exchange(
    origin: &mut Client,
    from: &Value,
    target: &mut Client,
    request: &Value,
) {
    origin.write(request).await;
    let delivery = target.read().await;
    check_delivery(&delivery, from, request);
    target.write(&receipt(&delivery)).await;
    assert_eq!(origin.result(request).await, admitted(request));
}

pub(crate) async fn no_route(origin: &mut Client, request: &Value) {
    assert_eq!(
        origin.ask(request).await,
        json!({"tag":"not_admitted","messageId":request["message"]["id"],"code":"no_route"})
    );
}
