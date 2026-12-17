use super::*;

const FORMS: [&str; 5] = ["exact", "other", "extension", "punycode", "max length"];
const MODES: [&str; 4] = ["snapshot", "upsert", "remove", "send"];

fn name(tc: &TestCase, limit: usize) -> String {
    let mut first = tc.draw(
        gs::text()
            .alphabet("abcdefghijklmnopqrstuvwxyz")
            .min_size(1)
            .max_size(1),
    );
    first.push_str(
        &tc.draw(
            gs::text()
                .alphabet("abcdefghijklmnopqrstuvwxyz0123456789-")
                .max_size(limit - 1),
        ),
    );
    first
}

fn claim(tc: &TestCase, attested: &str, form: &str) -> String {
    match form {
        "exact" => attested.to_owned(),
        "extension" => format!("{}-{}", &attested[..attested.len().min(29)], name(tc, 2)),
        "punycode" => format!("xn--{}", name(tc, 28)),
        "max length" => format!("{attested:1<32}"),
        _ => name(tc, 32),
    }
}

fn send_claim(fixture: &mut Fixture, mode: &str, claimed: &str, n: u64) {
    let to = peer("alpha", 1);
    let entry = descriptor(claimed, n, "remote fixture");
    let frame = if mode == "snapshot" {
        snapshot(IMPORT, &[entry])
    } else {
        fixture.input(LINK, &snapshot(IMPORT, &[]));
        match mode {
            "upsert" => event(IMPORT, "upsert", &entry),
            "remove" => event(IMPORT, "remove", &entry["peer"]),
            "send" => request(&entry["peer"], &to, "team", 5),
            _ => unreachable!("fixture mode"),
        }
    };
    fixture.input(LINK, &frame);
}

#[test]
fn link_failed_is_audited_exactly_when_the_claim_differs_from_the_attested_name() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("fixture runtime");
    let _runtime = runtime.enter();
    let required = FORMS.into_iter().chain(MODES).collect::<Vec<_>>();
    reach::reach_run(
        support::property_settings(200, 28_863),
        &required,
        |tc, hit| {
            let form = tc.draw(gs::sampled_from(FORMS.to_vec()));
            let mut attested = name(tc, 32);
            if attested == "alpha" {
                attested = "beta".to_owned();
            }
            let claimed = claim(tc, &attested, form);
            let mode = tc.draw(gs::sampled_from(MODES.to_vec()));
            let n = tc.draw(gs::integers::<u64>().min_value(5));
            tc.note(&format!("{mode}: attested={attested}, claimed={claimed}"));
            let caps = json!([{"scopes":["team"],"allow":["discover","push"]}]);
            let mut fixture = Fixture::new(&caps);
            let remote = fixture
                .daemon
                .clients
                .get_mut(&LINK)
                .expect("remote client")
                .remote
                .as_mut()
                .expect("remote fixture");
            remote.peer = crate::tailscale::tests_support::peer(&attested, &caps);
            send_claim(&mut fixture, mode, &claimed, n);
            let reason = if mode == "send" {
                "foreign-source"
            } else {
                "foreign-roster"
            };
            assert_eq!(fixture.failed(), claimed != attested, "link acceptance");
            assert_eq!(
                fixture.audited(reason),
                claimed != attested,
                "link_failed:{reason}"
            );
            hit(form);
            hit(mode);
        },
    );
}
