//! Operator configuration has no implicit grants or remote fallback.
use pi_gateway::config::{Config, Permission};
use serde_json::{Value, json};

mod support;

#[path = "support/reach.rs"]
mod reach;

#[path = "support/socket_directory.rs"]
mod socket_directory;

fn valid() -> Value {
    json!({"machineId":"alpha","socketPath":"/private/tmp/not-bound","scopeIds":["team"],"policies":[{"machineId":"alpha","scopeId":"team","permissions":["discover","read","push","interest"]}]})
}
#[test]
fn explicit_config_accepts_unique_bounded_permission_enums() {
    assert!(Config::parse(&serde_json::to_vec(&valid()).unwrap()).is_ok());
    let mut value = valid();
    value["policies"] = json!([]);
    assert!(
        Config::parse(&serde_json::to_vec(&value).unwrap()).is_ok(),
        "empty policy denies all operations rather than silently granting them"
    );
}
#[test]
fn unknown_duplicate_and_ambiguous_policy_is_rejected() {
    let mut invalid = Vec::new();
    let mut value = valid();
    value["remote"] = json!({"address":"127.0.0.1:1"});
    invalid.push(value);
    let mut value = valid();
    value["scopeIds"] = json!(["team", "team"]);
    invalid.push(value);
    let mut value = valid();
    value["policies"][0]["permissions"] = json!(["push", "push"]);
    invalid.push(value);
    let mut value = valid();
    value["policies"][0]["permissions"] = json!(["admin"]);
    invalid.push(value);
    let mut value = valid();
    value["policies"][0]["push"] = json!(true);
    invalid.push(value);
    let mut value = valid();
    value["policies"][0]["scopeId"] = json!("unconfigured");
    invalid.push(value);
    let mut value = valid();
    value["policies"] = json!([value["policies"][0], value["policies"][0]]);
    invalid.push(value);
    for name in ["Alpha", "alPha"] {
        let mut value = valid();
        value["machineId"] = json!(name);
        value["policies"] = json!([]);
        invalid.push(value);
    }
    for path in [
        "relative.sock",
        "/private/tmp/folder/",
        "/private/tmp/folder/.",
        "/private/tmp/folder/..",
    ] {
        let mut value = valid();
        value["socketPath"] = json!(path);
        invalid.push(value);
    }
    for (index, value) in invalid.iter().enumerate() {
        assert!(
            Config::parse(&serde_json::to_vec(value).unwrap()).is_err(),
            "invalid configuration case {index}"
        );
    }
    assert!(Config::parse(br#"{"machineId":"alpha","machineId":"beta"}"#).is_err());
    assert!(Config::parse(br#"{"machineId":null}"#).is_err());
}

#[test]
fn local_grants_ignore_legacy_outgoing_and_refuse_remote_or_incoming_policies() {
    let mut config = valid();
    config["policies"][0]["direction"] = json!("outgoing");
    assert!(
        Config::parse(&serde_json::to_vec(&config).unwrap()).is_ok(),
        "0.3.0 onboarding wrote outgoing on every local grant"
    );
    for (field, value) in [
        ("direction", json!("incoming")),
        ("direction", json!("both")),
        ("machineId", json!("beta")),
    ] {
        let mut config = valid();
        config["policies"][0][field] = value.clone();
        assert!(
            Config::parse(&serde_json::to_vec(&config).unwrap()).is_err(),
            "{field}={value} is refused"
        );
    }
    let mut config = valid();
    let mut legacy = config["policies"][0].clone();
    legacy["direction"] = json!("outgoing");
    config["policies"] = json!([config["policies"][0], legacy]);
    assert!(
        Config::parse(&serde_json::to_vec(&config).unwrap()).is_err(),
        "omitted outgoing and explicit outgoing are the same scope"
    );
}

#[test]
fn remote_requires_an_endpoint_and_accepts_an_absolute_tailscale_path() {
    let parses = |remote: Value| {
        let mut config = valid();
        config["remote"] = remote;
        Config::parse(&serde_json::to_vec(&config).unwrap()).is_ok()
    };
    assert!(parses(
        json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"}})
    ));
    assert!(parses(
        json!({"endpoint":{"mode":"listen","address":"100.64.0.1:0"},"tailscale":"/usr/local/bin/tailscale"})
    ));
    for remote in [
        json!({"endpoint":{"mode":"connect","address":"100.64.0.2:0"}}),
        json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"},"tailscale":"tailscale"}),
        json!({"endpoint":{"mode":"connect","address":"dev-01:7443"}}),
        json!({"machineId":"beta","endpoint":{"mode":"connect","address":"100.64.0.2:7443"}}),
        json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"},"privateKey":"/k"}),
        json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"},"peerPublicKey":"00"}),
        json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"},"rootCertificates":[]}),
    ] {
        assert!(!parses(remote.clone()), "{remote}");
    }
}

#[test]
fn reply_window_is_an_optional_bounded_integer() {
    let mut config = valid();
    config["remote"] = json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"}});
    for (window, valid) in [
        (json!(60), true),
        (json!(86_400), true),
        (json!(59), false),
        (json!(86_401), false),
        (json!(-60), false),
        (json!(60.5), false),
        (json!("120"), false),
        (Value::Null, false),
    ] {
        config["remote"]["replyWindowSeconds"] = window.clone();
        assert_eq!(
            Config::parse(&serde_json::to_vec(&config).expect("JSON config")).is_ok(),
            valid,
            "{window}"
        );
    }
}

#[test]
fn refresh_milliseconds_is_an_optional_bounded_integer() {
    let mut config = valid();
    config["remote"] = json!({"endpoint":{"mode":"connect","address":"100.64.0.2:7443"}});
    for (interval, valid) in [
        (json!(250), true),
        (json!(3_600_000), true),
        (json!(249), false),
        (json!(3_600_001), false),
        (json!(-250), false),
        (json!(250.5), false),
        (json!("300"), false),
        (Value::Null, false),
    ] {
        config["remote"]["refreshMilliseconds"] = interval.clone();
        assert_eq!(
            Config::parse(&serde_json::to_vec(&config).expect("JSON config")).is_ok(),
            valid,
            "{interval}"
        );
    }
}

#[test]
fn loaded_fingerprint_cannot_be_supplied_in_config_json() {
    for field in [
        "loadedConfigSha256",
        "loaded_config_sha256",
        "expectedConfigSha256",
    ] {
        let mut value = valid();
        value[field] = json!("a".repeat(64));
        assert!(
            Config::parse(&serde_json::to_vec(&value).unwrap()).is_err(),
            "internal hash field {field} must not be accepted"
        );
    }
}

#[hegel::test(support::property_settings(200, 45678))]
fn permissions_grant_exactly_their_live_members(tc: hegel::TestCase) {
    use hegel::generators as gs;
    let names = vec!["discover", "read", "push", "interest"];
    let mut listed = tc.draw(
        gs::vecs(gs::sampled_from(names))
            .min_size(1)
            .max_size(4)
            .unique(true),
    );
    listed.sort_by_key(|_| tc.draw(gs::booleans()));
    let mut policy = json!({"machineId":"alpha","scopeId":"team","permissions":listed});
    if tc.draw(gs::booleans()) {
        policy["direction"] = json!("outgoing");
    }
    let mut value = valid();
    value["policies"] = json!([policy]);
    let config = Config::parse(&serde_json::to_vec(&value).unwrap())
        .expect("any non-empty unique set of known permissions parses, retired ones included");
    for (permission, granted) in [
        (Permission::Discover, "discover"),
        (Permission::Push, "push"),
    ] {
        assert_eq!(
            config.permits("alpha", "team", permission),
            listed.contains(&granted),
            "{granted} is granted exactly when listed"
        );
        assert!(
            !config.permits("beta", "team", permission),
            "local policy never grants another machine"
        );
    }
}

fn config_with_scopes(count: usize, first: u32) -> Value {
    let mut config = valid();
    let scopes: Vec<_> = (0..count)
        .map(|index| format!("s-{first}-{index}"))
        .collect();
    config["scopeIds"] = json!(scopes);
    config["policies"] = json!(scopes.iter().map(|scope| {
        json!({"machineId":"alpha","scopeId":scope,"permissions":["discover"],"direction":"outgoing"})
    }).collect::<Vec<_>>());
    config
}

fn config_with_size(length: usize) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(&valid()).unwrap();
    assert!(bytes.len() < length);
    bytes.resize(length, b' ');
    bytes
}

fn check_scope_boundary(tc: &hegel::TestCase) {
    use hegel::generators as gs;
    let first = tc.draw(gs::integers::<u32>());
    let mut config = config_with_scopes(64, first);
    let extra = json!(format!("s-{first}-64"));
    assert!(
        Config::parse(&serde_json::to_vec(&config).unwrap()).is_ok(),
        "64 unique scopes and grants fit"
    );
    config["scopeIds"].as_array_mut().unwrap().push(extra);
    assert!(
        Config::parse(&serde_json::to_vec(&config).unwrap()).is_err(),
        "65 unique scopes do not fit with only 64 grants"
    );
}

fn check_duplicate_grant(tc: &hegel::TestCase) {
    use hegel::generators as gs;
    let count = tc.draw(gs::integers::<usize>().min_value(1).max_value(63));
    let index = tc.draw(gs::integers::<usize>().max_value(count - 1));
    let mut config = config_with_scopes(count, 0);
    assert!(Config::parse(&serde_json::to_vec(&config).unwrap()).is_ok());
    let scope = config["scopeIds"][index].clone();
    config["policies"]
        .as_array_mut()
        .unwrap()
        .push(json!({"machineId":"alpha","scopeId":scope,"permissions":["push"]}));
    assert!(
        Config::parse(&serde_json::to_vec(&config).unwrap()).is_err(),
        "a second grant for the same scope is refused even with different permissions"
    );
}

fn check_remote_port(tc: &hegel::TestCase) {
    use hegel::generators as gs;
    let octet = tc.draw(gs::integers::<u8>().min_value(1).max_value(254));
    let port = tc.draw(gs::integers::<u16>().min_value(1));
    let mut config = valid();
    config["remote"] =
        json!({"endpoint":{"mode":"connect","address":format!("100.64.0.{octet}:{port}")}});
    assert!(Config::parse(&serde_json::to_vec(&config).unwrap()).is_ok());
    config["remote"]["endpoint"]["address"] = json!(format!("100.64.0.{octet}:0"));
    assert!(Config::parse(&serde_json::to_vec(&config).unwrap()).is_err());
    config["remote"]["endpoint"]["mode"] = json!("listen");
    assert!(Config::parse(&serde_json::to_vec(&config).unwrap()).is_ok());
}

fn check_config_size(tc: &hegel::TestCase) {
    use hegel::generators as gs;
    let padding = tc.draw(gs::integers::<usize>().max_value(64));
    assert!(Config::parse(&config_with_size(32_764 - padding)).is_ok());
    assert!(Config::parse(&config_with_size(32_769 + padding)).is_err());
}

#[test]
fn whole_configuration_fields_follow_their_limits() {
    use hegel::generators as gs;
    type Check = (&'static str, fn(&hegel::TestCase));
    let checks: [Check; 4] = [
        ("64-and-65-scopes", check_scope_boundary),
        ("duplicate-grant-otherwise-valid", check_duplicate_grant),
        ("connect-port-zero", check_remote_port),
        ("past-byte-cap", check_config_size),
    ];
    reach::reach_run(
        support::property_settings(110, 12345),
        &checks.map(|(label, _)| label),
        move |tc, hit| {
            let index = tc.draw(gs::integers::<usize>().max_value(checks.len() - 1));
            let (label, check) = checks[index];
            tc.note(label);
            check(tc);
            hit(label);
        },
    );
}

#[test]
fn configuration_one_byte_past_the_frame_body_limit_still_fits_the_file_limit() {
    assert!(
        Config::parse(&config_with_size(32_765)).is_ok(),
        "configuration below the documented 32 KiB limit must parse"
    );
}

#[test]
fn configuration_file_accepts_exactly_32_kib_but_rejects_one_more_byte() {
    let directory = socket_directory::Directory::new();
    let path = directory.0.join("config.json");
    std::fs::write(&path, config_with_size(32_768)).unwrap();
    assert!(Config::read(&path).is_ok());
    std::fs::write(&path, config_with_size(32_769)).unwrap();
    assert!(Config::read(&path).is_err());
}
