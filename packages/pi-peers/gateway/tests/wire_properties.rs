#![doc = "Generated checks for the gateway wire boundary."]

use hegel::{TestCase, generators as gs};
use pi_gateway::wire::{Role, decode_body, decode_frame, decode_json};
use serde_json::{Value, json};

mod support;

const ROLES: [Role; 4] = [
    Role::LocalClient,
    Role::RemoteLink,
    Role::GatewayForward,
    Role::AdapterDelivery,
];

fn id(n: u64) -> String {
    format!("{n:032x}")
}

fn peer(n: u64) -> Value {
    json!({"machineId":"alpha","sessionId":format!("session-{n}"),"runtimeNonce":id(n)})
}

fn envelope(op: &str, n: u64, fields: Value) -> Value {
    let Value::Object(mut fields) = fields else {
        panic!("fixture fields must be an object");
    };
    fields.extend([
        ("v".into(), json!(2)),
        ("op".into(), json!(op)),
        ("rid".into(), json!(id(n))),
    ]);
    Value::Object(fields)
}

fn send(n: u64, content: &str) -> Value {
    envelope(
        "send",
        n,
        json!({"to":peer(n),"scopeId":"team","budgetMs":15_000,
            "message":{"id":id(n),"kind":"request","content":content,"format":"text"}}),
    )
}

fn framed(body: &[u8], declared: usize) -> Vec<u8> {
    let prefix = u32::try_from(declared)
        .expect("small fixture")
        .to_be_bytes();
    [&prefix[..], body].concat()
}

fn json_body(body: &str) -> Result<Value, pi_gateway::wire::DecodeError> {
    decode_json(body.as_bytes(), Role::LocalClient)
}

fn nested(mut body: String, mut value: Value, shape: &[bool]) -> (String, Value) {
    for &array in shape {
        (body, value) = if array {
            (format!("[{body}]"), json!([value]))
        } else {
            (format!(r#"{{"outer":{body}}}"#), json!({"outer":value}))
        };
    }
    (format!(r#"{{"data":{body}}}"#), json!({"data":value}))
}

fn check_duplicate(n: u16, wrappers: &[bool]) {
    let (good, expected) = nested(
        format!(r#"[{{"anchor":true,"key-{n}":{n}}}]"#),
        json!([{ "anchor": true, format!("key-{n}"): n }]),
        wrappers,
    );
    assert_eq!(json_body(&good), Ok(expected));
    let bad = good.replace(
        &format!(r#""key-{n}":{n}"#),
        &format!(r#""key-{n}":{n},"\u006bey-{n}":true"#),
    );
    assert!(
        json_body(&bad).is_err(),
        "decoded-equivalent duplicate in array: {bad}"
    );
}

fn check_json_tokens(n: u16, shape: &[bool]) {
    let lookalike = format!("\\\"[-{n}.0e2]é");
    let literal = serde_json::to_string(&lookalike).expect("JSON string");
    let (body, value) = nested(literal.clone(), json!(lookalike), &shape[..15]);
    assert_eq!(json_body(&body), Ok(value), "depth 16 and quoted tokens");
    let (body, _) = nested(literal, Value::Bool(true), shape);
    assert!(json_body(&body).is_err(), "depth 17 must fail");
    let (body, value) = nested(
        "9007199254740991".into(),
        json!(9_007_199_254_740_991_u64),
        &shape[..4],
    );
    assert_eq!(json_body(&body), Ok(value));
    for token in [
        format!("-{n}"),
        format!("{n}.0"),
        format!("{n}e0"),
        "9007199254740992".into(),
        "null".into(),
    ] {
        let (body, _) = nested(token, Value::Bool(true), &shape[..4]);
        assert!(
            json_body(&body).is_err(),
            "invalid JSON value accepted: {body}"
        );
    }
    let mut invalid = format!(r#"{{"data":"{n}"}}"#).into_bytes();
    invalid[9] = 0xff;
    assert!(
        decode_json(&invalid, Role::LocalClient).is_err(),
        "invalid UTF-8 in a string"
    );
}

#[hegel::test(support::property_settings(128, 12345))]
fn strict_json_and_single_frame_boundaries(tc: TestCase) {
    let n = tc.draw(gs::integers::<u16>());
    let shape = tc.draw(gs::vecs(gs::booleans()).min_size(16).max_size(16));
    let depth = tc.draw(gs::integers::<usize>().max_value(13));
    tc.note(&format!(
        "duplicate wrapper depth={depth}; array/object shape={shape:?}"
    ));
    check_duplicate(n, &shape[..depth]);
    check_json_tokens(n, &shape);

    let value = send(u64::from(n), "\\\"[-1.0e2]é");
    let bytes = serde_json::to_vec(&value).expect("fixture JSON");
    let valid = framed(&bytes, bytes.len());
    assert_eq!(decode_frame(&valid, Role::LocalClient), Ok(value));
    for length in [bytes.len() - 1, bytes.len() + 1] {
        assert!(decode_frame(&framed(&bytes, length), Role::LocalClient).is_err());
    }
    assert!(decode_frame(&[&valid[..], &valid[..]].concat(), Role::LocalClient).is_err());
}

fn check_roles(value: &Value, accepted: &[Role]) {
    let bytes = serde_json::to_vec(value).expect("fixture JSON");
    for role in ROLES {
        let decoded = decode_body(&bytes, role);
        if accepted.contains(&role) {
            assert_eq!(decoded.as_ref(), Ok(value), "{role:?} must accept {value}");
        } else {
            assert!(decoded.is_err(), "{role:?} must reject {value}");
        }
    }
}

fn check_send_roles(n: u64, budget: Value, numeric_field: &str) {
    let mut value = send(n, "hi");
    value["budgetMs"] = budget;
    let fits = value["budgetMs"].as_u64().is_some_and(|ms| ms <= 60_000);
    check_roles(&value, if fits { &[Role::LocalClient] } else { &[] });
    value["from"] = peer(n + 1);
    check_roles(
        &value,
        if fits {
            &[Role::RemoteLink, Role::GatewayForward]
        } else {
            &[]
        },
    );
    value["op"] = json!("deliver");
    check_roles(&value, if fits { &[Role::AdapterDelivery] } else { &[] });
    value[numeric_field] = json!(1023);
    check_roles(&value, &[]);
    value["op"] = json!("send");
    check_roles(&value, if fits { &[Role::RemoteLink] } else { &[] });
    value[numeric_field] = json!(1024);
    check_roles(&value, &[]);
}

fn check_receipt_roles(n: u64, correlation: &str, resource: &str) {
    let mut result = envelope(
        "result",
        n,
        json!({"forOp":"deliver",
        "outcome":{"tag":"admitted","messageId":id(n),"correlation":correlation,"durable":false}}),
    );
    check_roles(&result, &ROLES);
    result["outcome"]["durable"] = json!("false");
    check_roles(&result, &[]);
    result["outcome"] = json!({"tag":"unknown","messageId":id(n),"code":"unavailable"});
    check_roles(&result, &[]);
    result["forOp"] = json!("send");
    check_roles(&result, &ROLES);
    result["outcome"] =
        json!({"tag":"not_admitted","messageId":id(n),"code":"overloaded","resource":resource});
    check_roles(&result, &ROLES);
    result["outcome"]["resource"] = json!("bogus");
    check_roles(&result, &[]);
    result["outcome"] = json!({"tag":"not_admitted","messageId":id(n),"code":"link_down"});
    check_roles(&result, &[Role::LocalClient, Role::AdapterDelivery]);
}

#[hegel::test(support::property_settings(160, 12345))]
fn envelope_acceptance_depends_on_operation_and_boundary(tc: TestCase) {
    let n = u64::from(tc.draw(gs::integers::<u32>()));
    let numeric = tc.draw(gs::sampled_from(vec!["to", "from"]));
    let budget = tc.draw(gs::integers::<u16>().max_value(60_000));
    let correlation = tc.draw(gs::sampled_from(vec!["none", "verified", "unresolved"]));
    let resource = tc.draw(gs::sampled_from(vec![
        "inbox",
        "receipts",
        "relations",
        "operations",
        "buffers",
        "watch",
        "registrations",
    ]));
    for budget in [
        json!(budget),
        json!(0),
        json!(60_000),
        json!(60_001),
        json!("0"),
    ] {
        check_send_roles(n, budget, numeric);
    }
    check_receipt_roles(n, correlation, resource);
    let mut value = envelope("gateway.restart", n, json!({"expectedMachineId":"alpha"}));
    value["v"] = json!(1);
    check_roles(&value, &[Role::LocalClient]);
    value["unexpected"] = json!(false);
    check_roles(&value, &[]);
}

fn check_authored_limit(n: u64, count: usize, glyph: &str, total: usize) {
    let label = "\\\"é";
    let locator = format!("/{}", glyph.repeat(count));
    let authored_ref = label.len() + locator.len();
    let content = format!(
        "{}{}",
        glyph.repeat(count),
        "x".repeat(total - authored_ref - glyph.len() * count)
    );
    let mut value = send(n, &content);
    value["message"]["refs"] =
        json!([{"kind":"resource","machineId":"alpha","locator":locator,"label":label}]);
    let bytes = serde_json::to_vec(&value).expect("fixture JSON");
    assert!(
        bytes.len() < 32_764,
        "frame limit must not mask authored limit"
    );
    let decoded = decode_body(&bytes, Role::LocalClient);
    assert_eq!(
        decoded.is_ok(),
        total <= 24_576,
        "authored bytes={total}, content bytes={}",
        content.len()
    );
    if let Ok(decoded) = decoded {
        assert_eq!(decoded, value);
    }
}

fn check_descriptor_limit(n: u64, glyphs: usize, target: usize, whitespace: char) {
    let descriptor =
        json!({"peer":peer(n),"scopeIds":["team"],"label":format!("{}\\\"", "é".repeat(glyphs))});
    let raw = descriptor.to_string().replace('é', "\\u00e9");
    let padded = format!(
        "{{{}{suffix}",
        whitespace.to_string().repeat(target - raw.len()),
        suffix = &raw[1..]
    );
    assert_eq!(padded.len(), target);
    let mut event = envelope(
        "roster.event",
        n,
        json!({"event":{"tag":"upsert","peer":descriptor}}),
    );
    let mut snapshot = envelope(
        "result",
        n,
        json!({"forOp":"discover",
        "outcome":{"tag":"ok","value":{"watching":false,"peers":[
            {"peer":peer(n + 1),"scopeIds":["team"],"label":"other"}, descriptor]}}}),
    );
    for value in [&mut event, &mut snapshot] {
        let bytes = value.to_string().replace(&descriptor.to_string(), &padded);
        let expected = if target <= 512 {
            Ok(&*value)
        } else {
            Err(pi_gateway::wire::DecodeError)
        };
        assert_eq!(
            decode_body(bytes.as_bytes(), Role::AdapterDelivery)
                .as_ref()
                .map_err(|e| *e),
            expected,
            "{} raw descriptor bytes={target}",
            value["op"]
        );
    }
}

#[hegel::test(support::property_settings(100, 12345))]
fn authored_and_raw_descriptor_byte_limits(tc: TestCase) {
    let n = u64::from(tc.draw(gs::integers::<u32>()));
    let count = tc.draw(gs::integers::<usize>().min_value(1).max_value(64));
    let glyphs = tc.draw(gs::integers::<usize>().min_value(1).max_value(32));
    let glyph = tc.draw(gs::sampled_from(vec!["é", "漢", "🙂"]));
    let whitespace = tc.draw(gs::sampled_from(vec![' ', '\t', '\n']));
    for total in 24_575..=24_577 {
        check_authored_limit(n, count, glyph, total);
    }
    for size in 511..=513 {
        check_descriptor_limit(n, glyphs, size, whitespace);
    }
}
