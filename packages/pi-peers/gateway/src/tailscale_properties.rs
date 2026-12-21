use super::{Failure, fake, identify, parse_status};
use hegel::{TestCase, generators as gs};
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use tokio::net::{TcpListener, TcpStream};

use crate::remote::{Prepared, Settings};
use crate::transport::transport_properties::{reach, support};

const FORMS: [&str; 3] = ["ipv4", "mapped-ipv6", "ipv6"];
const NAME_FORMS: [&str; 5] = ["match", "independent", "prefix", "case", "long"];
const FAULTS: [&str; 9] = [
    "valid",
    "wrong-address",
    "wrong-host-prefix",
    "self-id",
    "overlapping-self-address",
    "expired",
    "suffix-lookalike",
    "local-machine-name",
    "invalid-label",
];

fn addresses(form: &str, n: u8) -> (String, IpAddr, u8) {
    let v4 = Ipv4Addr::new(100, 64, n, 9);
    match form {
        "ipv4" => (v4.to_string(), v4.into(), 32),
        "mapped-ipv6" => (v4.to_ipv6_mapped().to_string(), v4.into(), 128),
        "ipv6" => {
            let v6 = Ipv6Addr::new(0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, u16::from(n), 9);
            (v6.to_string(), v6.into(), 128)
        }
        _ => unreachable!("fixture IP form"),
    }
}

fn whois_answer(fault: &str, n: u8, form: &str) -> (Value, Result<(), Failure>) {
    let (address, _, prefix) = addresses(form, n);
    let mut node = json!({"StableID":"other-id","Name":format!("peer-{n}.example.ts.net."),
        "Addresses":[format!("{address}/{prefix}"), "100.100.100.100/32"]});
    let reason = match fault {
        "valid" => return (json!({"Node":node}), Ok(())),
        "wrong-address" => {
            let (wrong, _, bits) = addresses(form, n ^ 1);
            node["Addresses"][0] = json!(format!("{wrong}/{bits}"));
            "address"
        }
        "wrong-host-prefix" => {
            node["Addresses"][0] = json!(format!(
                "{address}/{}",
                if form == "mapped-ipv6" {
                    32
                } else {
                    prefix - 1
                }
            ));
            "address"
        }
        "self-id" => {
            node["StableID"] = json!("self-id");
            "self"
        }
        "overlapping-self-address" => {
            node["Addresses"][1] = json!("100.64.0.1/32");
            "self"
        }
        "expired" => {
            node["Expired"] = json!(true);
            "expired"
        }
        "suffix-lookalike" => {
            node["Name"] = json!(format!("peer-{n}.badexample.ts.net."));
            "name"
        }
        "local-machine-name" => {
            node["Name"] = json!("self.example.ts.net.");
            "name"
        }
        "invalid-label" => {
            node["Name"] = json!("peer_under.example.ts.net.");
            "name"
        }
        _ => unreachable!("fixture identity fault"),
    };
    (json!({"Node":node}), Err(Failure::Refused(reason)))
}

fn setup_names(tc: &TestCase, form: &str) -> (String, String) {
    let lower = "abcdefghijklmnopqrstuvwxyz";
    let alnum = "abcdefghijklmnopqrstuvwxyz0123456789";
    let label = "abcdefghijklmnopqrstuvwxyz0123456789-";
    let mut machine = tc.draw(gs::text().alphabet(lower).min_size(1).max_size(1));
    machine.push_str(&tc.draw(gs::text().alphabet(label).max_size(31)));
    let name = match form {
        "match" => machine.clone(),
        "prefix" => format!("{machine}a"),
        "case" => machine.to_ascii_uppercase(),
        "long" => format!("{machine}{}", "1".repeat(63 - machine.len())),
        _ => {
            let mut name = tc.draw(gs::text().alphabet(alnum).min_size(1).max_size(1));
            name.push_str(&tc.draw(gs::text().alphabet(label).max_size(62)));
            name
        }
    };
    tc.note(&format!("own tailnet name={name}, machineId={machine}"));
    (name, machine)
}

fn prepared(fake: &fake::Fake, mode: &str, address: SocketAddr, machine: &str) -> Prepared {
    serde_json::from_value::<Settings>(
        json!({"endpoint":{"mode":mode,"address":address.to_string()},"tailscale":fake.program()}),
    )
    .expect("settings")
    .prepare(machine)
    .expect("prepared setup")
}

async fn check_setup_name(fake: &fake::Fake, name: &str, machine: &str) {
    let target = std::net::TcpListener::bind("127.0.0.1:0").expect("loopback target");
    let expected = |other| Failure::Refused(if name == machine { other } else { "own-name" });
    fake.write("status.json", &fake::status(name, "nOwn", "100.64.0.1"));
    let peer = if machine == "peer" { "other" } else { "peer" };
    fake.write(
        "whois-127.0.0.1.json",
        &fake::whois(peer, "nPeer", "127.0.0.1", &json!([])),
    );
    let connect = prepared(
        fake,
        "connect",
        target.local_addr().expect("bound"),
        machine,
    );
    let failure = connect
        .connect()
        .await
        .expect_err("non-tailnet local address")
        .failure;
    assert_eq!(failure, expected("local-address"), "connector");
    let sentinel =
        std::net::TcpStream::connect(target.local_addr().expect("bound")).expect("sentinel dial");
    let marker = sentinel.local_addr().expect("sentinel address");
    let mut dialed = 0;
    while target.accept().expect("accept").1 != marker {
        dialed += 1;
    }
    assert_eq!(
        dialed,
        usize::from(name == machine),
        "TCP dials before the sentinel"
    );

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("loopback listener");
    let address = listener.local_addr().expect("bound");
    fake.write("status.json", &fake::status(name, "nOwn", "127.0.0.1"));
    let accept = prepared(fake, "listen", address, machine);
    let _client = TcpStream::connect(address).await.expect("dial");
    let (stream, _) = listener.accept().await.expect("accept");
    let failure = accept
        .accept(stream)
        .await
        .expect_err("self connection")
        .failure;
    assert_eq!(failure, expected("self"), "listener");
}

#[test]
fn whois_checks_the_attested_identity_across_address_and_status_forms() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("setup runtime");
    let fake = fake::Fake::new(fake::SCRIPT);
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "mapped-valid",
            "mapped-wrong-prefix",
            "ipv6-valid",
            "wrong-address",
            "self-id",
            "expired",
            "suffix-lookalike",
            "match",
            "independent",
            "prefix",
            "case",
            "long",
        ],
        |tc, hit| {
            let n = tc.draw(gs::integers::<u8>());
            let form = tc.draw(gs::sampled_from(FORMS.to_vec()));
            let fault = tc.draw(gs::sampled_from(FAULTS.to_vec()));
            let nested = tc.draw(gs::booleans());
            tc.note(&format!(
                "address-form={form}, fault={fault}, nested-suffix={nested}"
            ));
            let mut status = json!({"BackendState":"Running", "Self":{"ID":"self-id","DNSName":"self.example.ts.net.",
            "TailscaleIPs":["::ffff:100.64.0.1"]}, "MagicDNSSuffix":"example.ts.net"});
            if nested {
                status["MagicDNSSuffix"] = json!("stale.example.net");
                status["CurrentTailnet"] = json!({"MagicDNSSuffix":".example.ts.net."});
            }
            let own = parse_status(status.to_string().as_bytes()).expect("valid generated status");
            let (_, ip, _) = addresses(form, n);
            let (reply, expected) = whois_answer(fault, n, form);
            let result = identify(reply.to_string().as_bytes(), ip, &own, "self");
            assert_eq!(result.as_ref().map(|_| ()).map_err(|e| *e), expected);
            if let Ok(peer) = result {
                assert_eq!(peer.machine_id, format!("peer-{n}"));
                assert_eq!(peer.stable_id, "other-id");
                assert_eq!(peer.ip, ip);
                assert_eq!(
                    peer.addresses,
                    vec![
                        ip,
                        "100.100.100.100"
                            .parse::<IpAddr>()
                            .expect("fixture extra address")
                    ]
                );
            }
            hit(fault);
            match (form, fault) {
                ("mapped-ipv6", "valid") => hit("mapped-valid"),
                ("mapped-ipv6", "wrong-host-prefix") => hit("mapped-wrong-prefix"),
                ("ipv6", "valid") => hit("ipv6-valid"),
                _ => {}
            }
            let form = tc.draw(gs::sampled_from(NAME_FORMS.to_vec()));
            let (name, machine) = setup_names(tc, form);
            runtime.block_on(check_setup_name(&fake, &name, &machine));
            hit(form);
        },
    );
}
