use hegel::{Hegel, Settings, TestCase};
use std::cell::RefCell;
use std::collections::BTreeSet;

pub(crate) fn reach_run(
    settings: Settings,
    required: &[&'static str],
    mut body: impl FnMut(&TestCase, &dyn Fn(&'static str)),
) {
    let mut reached = BTreeSet::new();
    Hegel::new(|tc: TestCase| {
        let seen = RefCell::new(BTreeSet::new());
        body(&tc, &|label| {
            seen.borrow_mut().insert(label);
            tc.event(label);
        });
        reached.extend(seen.into_inner());
    })
    .settings(settings)
    .run();
    let missing: Vec<_> = required
        .iter()
        .filter(|label| !reached.contains(*label))
        .collect();
    assert!(
        missing.is_empty(),
        "reach check failed: never hit {missing:?}"
    );
}
