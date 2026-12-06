//! Observable resource accounting and reservation atomicity.
use pi_gateway::budget::{BufferClass, Buffers, ConnectionId, ConnectionKind};

mod support;

#[test]
fn control_headroom_and_generation_fencing() {
    let mut buffers = Buffers::new();
    let connection = ConnectionId(1);
    buffers.open(connection, ConnectionKind::Local).unwrap();
    let data = buffers
        .reserve(connection, BufferClass::Data, 224 * 1024)
        .unwrap();
    assert!(buffers.reserve(connection, BufferClass::Data, 1).is_err());
    let control = buffers
        .reserve(connection, BufferClass::Control, 32 * 1024)
        .unwrap();
    assert!(
        buffers
            .reserve(connection, BufferClass::Control, 1)
            .is_err()
    );
    buffers.close(connection);
    assert!(buffers.open(connection, ConnectionKind::Local).is_err());
    buffers
        .open(ConnectionId(2), ConnectionKind::Local)
        .unwrap();
    buffers.release(data);
    buffers.release(control);
    assert_eq!(buffers.retained_bytes(), 0);
}

#[test]
fn aggregate_is_not_thirty_reserved_entitlements() {
    let mut buffers = Buffers::new();
    let mut reservations = Vec::new();
    for generation in 1..=30 {
        let connection = ConnectionId(generation);
        buffers.open(connection, ConnectionKind::Local).unwrap();
        reservations.push(
            buffers
                .reserve(connection, BufferClass::Data, 224 * 1024)
                .unwrap(),
        );
    }
    let remote = ConnectionId(31);
    buffers.open(remote, ConnectionKind::Remote).unwrap();
    reservations.push(
        buffers
            .reserve(remote, BufferClass::Data, 896 * 1024)
            .unwrap(),
    );
    // Control has its own 256 KiB aggregate ceiling, even below the absolute cap.
    for generation in 1..=8 {
        reservations.push(
            buffers
                .reserve(ConnectionId(generation), BufferClass::Control, 32 * 1024)
                .unwrap(),
        );
    }
    assert!(buffers.reserve(remote, BufferClass::Control, 1).is_err());
    for reservation in reservations {
        buffers.release(reservation);
    }
    assert_eq!(buffers.retained_bytes(), 0);
}

#[hegel::test(support::property_settings(200, 12345))]
fn arbitrary_header_never_accepts_out_of_range(tc: hegel::TestCase) {
    use hegel::generators as gs;
    use hegel::generators::Generator as _;
    // Arbitrary byte vectors are rarely exactly four bytes long, so a weighted branch also draws
    // four-byte headers, with the edges of the accepted range among them.
    let bytes = tc.draw(hegel::one_of!(
        gs::vecs(gs::integers::<u8>()).max_size(64),
        hegel::one_of!(
            gs::sampled_from(vec![0_u32, 1, 32_763, 32_764, 32_765, u32::MAX]),
            gs::integers::<u32>(),
        )
        .map(|declared| declared.to_be_bytes().to_vec()),
    ));
    if let Ok(header) = <[u8; 4]>::try_from(bytes.as_slice()) {
        let declared = u32::from_be_bytes(header);
        assert_eq!(
            pi_gateway::wire::body_length(header).is_ok(),
            (1..=32764).contains(&declared)
        );
    }
}

#[hegel::test(support::property_settings(200, 23456))]
fn reservation_sequences_preserve_atomic_accounting(tc: hegel::TestCase) {
    use hegel::generators as gs;
    // Small sizes alone rarely reach the 224 KiB data share; a weighted branch of large
    // reservations makes saturation (and the exact-fit edge) common without excluding any size.
    let sizes = tc.draw(
        gs::vecs(hegel::one_of!(
            gs::integers::<u16>(),
            gs::integers::<u16>().min_value(16 * 1024),
        ))
        .max_size(64),
    );
    let mut buffers = Buffers::new();
    let connection = ConnectionId(1);
    buffers
        .open(connection, ConnectionKind::Local)
        .expect("fresh generation must open");
    let mut reservations = Vec::new();
    let mut retained = 0;
    for size in sizes {
        let bytes = usize::from(size);
        let result = buffers.reserve(connection, BufferClass::Data, bytes);
        assert_eq!(result.is_ok(), retained + bytes <= 224 * 1024);
        if let Ok(reservation) = result {
            retained += bytes;
            reservations.push(reservation);
        }
        assert_eq!(buffers.retained_bytes(), retained);
    }
    let control = buffers
        .reserve(connection, BufferClass::Control, 32 * 1024)
        .expect("reserved control headroom must survive data saturation");
    for reservation in reservations {
        buffers.release(reservation);
    }
    assert_eq!(buffers.retained_bytes(), 32 * 1024);
    buffers.release(control);
    assert_eq!(buffers.retained_bytes(), 0);
}

#[hegel::test(support::property_settings(200, 34567))]
fn control_flood_cannot_borrow_data_capacity(tc: hegel::TestCase) {
    use hegel::generators as gs;
    let sizes = tc.draw(gs::vecs(gs::integers::<u16>()).max_size(64));
    let mut buffers = Buffers::new();
    let connection = ConnectionId(1);
    buffers
        .open(connection, ConnectionKind::Local)
        .expect("fresh generation must open");
    let mut retained = 0;
    let mut reservations = Vec::new();
    for size in sizes {
        let bytes = usize::from(size);
        let result = buffers.reserve(connection, BufferClass::Control, bytes);
        assert_eq!(result.is_ok(), retained + bytes <= 32 * 1024);
        if let Ok(reservation) = result {
            retained += bytes;
            reservations.push(reservation);
        }
        assert_eq!(buffers.retained_bytes(), retained);
    }
    for reservation in reservations {
        buffers.release(reservation);
    }
    assert_eq!(buffers.retained_bytes(), 0);
}

#[test]
fn remote_control_has_an_independent_128k_ceiling() {
    let mut buffers = Buffers::new();
    let connection = ConnectionId(1);
    buffers.open(connection, ConnectionKind::Remote).unwrap();
    let control = buffers
        .reserve(connection, BufferClass::Control, 128 * 1024)
        .unwrap();
    assert!(
        buffers
            .reserve(connection, BufferClass::Control, 1)
            .is_err()
    );
    let data = buffers
        .reserve(connection, BufferClass::Data, 896 * 1024)
        .unwrap();
    buffers.release(control);
    buffers.release(data);
    assert_eq!(buffers.retained_bytes(), 0);
}

#[test]
fn retiring_a_connection_does_not_release_buffers_still_owned_by_pipeline() {
    let mut buffers = Buffers::new();
    let id = ConnectionId(1);
    buffers.open(id, ConnectionKind::Local).unwrap();
    let charge = buffers.reserve(id, BufferClass::Data, 4096).unwrap();
    buffers.retire(id);
    assert_eq!(
        buffers.retained_bytes(),
        4096,
        "retirement must not undercharge task/channel buffers"
    );
    assert!(buffers.reserve(id, BufferClass::Control, 1).is_err());
    buffers.release(charge);
    assert_eq!(buffers.retained_bytes(), 0);
    assert!(buffers.reserve(id, BufferClass::Control, 1).is_err());
}

#[path = "support/reach.rs"]
mod reach;

struct Ledger {
    buffers: Buffers,
    generations: Vec<(ConnectionKind, bool)>,
    charges: Vec<(
        usize,
        BufferClass,
        usize,
        pi_gateway::budget::BufferReservation,
    )>,
}

impl Ledger {
    fn new() -> Self {
        Self {
            buffers: Buffers::new(),
            generations: Vec::new(),
            charges: Vec::new(),
        }
    }

    fn id(index: usize) -> ConnectionId {
        ConnectionId(u64::try_from(index).expect("small fixture index") + 1)
    }

    fn open(&mut self, kind: ConnectionKind) -> usize {
        let index = self.generations.len();
        self.buffers
            .open(Self::id(index), kind)
            .expect("fresh generation");
        self.generations.push((kind, true));
        self.check_total();
        index
    }

    fn check_total(&self) {
        let owned: usize = self.charges.iter().map(|(_, _, bytes, _)| bytes).sum();
        assert_eq!(
            self.buffers.retained_bytes(),
            owned,
            "retained bytes must match owned tokens"
        );
    }

    fn reserve(&mut self, index: usize, class: BufferClass, bytes: usize) {
        let (kind, live) = self.generations[index];
        let (local, global) = match (kind, class) {
            (ConnectionKind::Local, BufferClass::Control) => (32, 256),
            (ConnectionKind::Remote, BufferClass::Control) => (128, 256),
            (ConnectionKind::Local, BufferClass::Data) => (224, 7936),
            (ConnectionKind::Remote, BufferClass::Data) => (896, 7936),
            _ => unreachable!("only fixture connection kinds and classes"),
        };
        let (on_connection, across_connections) = self
            .charges
            .iter()
            .filter(|(_, held_class, _, _)| *held_class == class)
            .fold((0, 0), |(here, all), (owner, _, size, _)| {
                (here + if *owner == index { *size } else { 0 }, all + size)
            });
        let expected = live
            && bytes <= local * 1024 - on_connection
            && bytes <= global * 1024 - across_connections;
        let actual = self.buffers.reserve(Self::id(index), class, bytes);
        assert_eq!(
            actual.is_ok(),
            expected,
            "generation {index}, {class:?}, {bytes} bytes"
        );
        if let Ok(token) = actual {
            self.charges.push((index, class, bytes, token));
        }
        self.check_total();
    }

    fn retire(&mut self, index: usize) {
        self.buffers.retire(Self::id(index));
        self.generations[index].1 = false;
        self.check_total();
    }

    fn release(&mut self, index: usize) {
        let (_, _, _, token) = self.charges.swap_remove(index);
        self.buffers.release(token);
        self.check_total();
    }
}

fn fill_control_across_generations(ledger: &mut Ledger, probe: usize, hit: &dyn Fn(&'static str)) {
    use BufferClass::Control;
    let first = ledger.open(ConnectionKind::Remote);
    let old = ledger.open(ConnectionKind::Remote);
    let local = ledger.open(ConnectionKind::Local);
    ledger.reserve(first, Control, 128 * 1024);
    ledger.reserve(first, Control, probe);
    hit("remote-128-control");
    ledger.reserve(old, Control, 96 * 1024);
    ledger.reserve(local, Control, 32 * 1024);
    ledger.retire(old);
    let replacement = ledger.open(ConnectionKind::Remote);
    let spare_local = ledger.open(ConnectionKind::Local);
    ledger.reserve(spare_local, Control, probe);
    hit("global-control-full-below-local");
    ledger.reserve(replacement, Control, probe);
    ledger.reserve(old, Control, probe);
    hit("retired-bytes-block-new-generation");
    ledger.release(1);
    ledger.reserve(replacement, Control, 96 * 1024);
    ledger.reserve(spare_local, Control, probe);
    hit("release-old-after-open-new");
}

fn ledger_case(tc: &hegel::TestCase, hit: &dyn Fn(&'static str)) {
    use hegel::generators as gs;
    let mut ledger = Ledger::new();
    let probe = tc.draw(gs::integers::<usize>().min_value(1).max_value(1024));
    fill_control_across_generations(&mut ledger, probe, hit);
    for bytes in [896 * 1024; 8].into_iter().chain([768 * 1024]) {
        let remote = ledger.open(ConnectionKind::Remote);
        ledger.reserve(remote, BufferClass::Data, bytes);
    }
    let spare = ledger.open(ConnectionKind::Local);
    ledger.reserve(spare, BufferClass::Data, probe);
    hit("global-data-full");
    for _ in 0..tc.draw(gs::integers::<u8>().max_value(30)) {
        let index = tc.draw(gs::integers::<usize>().max_value(ledger.generations.len() - 1));
        let action = tc.draw(gs::integers::<u8>().max_value(5));
        tc.note(&format!("generation {index}, action {action}"));
        match action {
            0 => ledger.retire(index),
            1 if !ledger.charges.is_empty() => {
                let charge = tc.draw(gs::integers::<usize>().max_value(ledger.charges.len() - 1));
                ledger.release(charge);
            }
            2 | 3 => {
                ledger
                    .open([ConnectionKind::Local, ConnectionKind::Remote][usize::from(action - 2)]);
            }
            _ => {
                let class = if action == 4 {
                    BufferClass::Data
                } else {
                    BufferClass::Control
                };
                ledger.reserve(
                    index,
                    class,
                    tc.draw(gs::integers::<usize>().max_value(1024 * 1024)),
                );
            }
        }
    }
}

#[test]
fn owned_charges_bound_mixed_connection_generations() {
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "remote-128-control",
            "global-control-full-below-local",
            "retired-bytes-block-new-generation",
            "release-old-after-open-new",
            "global-data-full",
        ],
        ledger_case,
    );
}
