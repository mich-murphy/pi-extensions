use super::*;
use hegel::{TestCase, generators as gs};
use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use tokio::io::ReadBuf;

#[path = "../tests/support/reach.rs"]
pub(crate) mod reach;
#[path = "../tests/support/mod.rs"]
pub(crate) mod support;

const DESTINATION: ConnectionId = ConnectionId(1);

fn ledger() -> Accounting {
    let accounting = Accounting::default();
    accounting
        .open(DESTINATION, ConnectionKind::Local)
        .expect("fresh connection");
    accounting
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .start_paused(true)
        .build()
        .expect("paused Tokio runtime")
}

fn stream_chunks(tc: &TestCase, bodies: &[Vec<u8>], suffix: &[u8]) -> Vec<Vec<u8>> {
    let frames: Vec<_> = bodies
        .iter()
        .map(|body| {
            let prefix = u32::try_from(body.len())
                .expect("small fixture")
                .to_be_bytes();
            [&prefix[..], body].concat()
        })
        .collect();
    let prefix = tc.draw(gs::integers::<usize>().min_value(1).max_value(3));
    let first_body = tc.draw(
        gs::integers::<usize>()
            .min_value(5)
            .max_value(frames[0].len() - 1),
    );
    let mut chunks = vec![
        frames[0][..prefix].to_vec(),
        frames[0][prefix..first_body].to_vec(),
        frames[0][first_body..].to_vec(),
        frames[1..3].concat(),
    ];
    let rest = [&frames[3..].concat()[..], suffix].concat();
    let stride = tc.draw(gs::integers::<usize>().min_value(1).max_value(32));
    chunks.extend(rest.chunks(stride).map(<[u8]>::to_vec));
    chunks
}

async fn check_stream(bodies: &[Vec<u8>], chunks: &[Vec<u8>]) {
    let accounting = ledger();
    let (mut sender, mut reader) = tokio::io::duplex(1024);
    let (events, mut received) = mpsc::channel(bodies.len() + 1);
    let mut read = std::pin::pin!(tokio::task::unconstrained(read_frames(
        DESTINATION,
        &mut reader,
        &accounting,
        &events,
    )));
    let mut expected = bodies.iter().peekable();
    let mut unconsumed = 0;
    for chunk in chunks {
        sender.write_all(chunk).await.expect("bounded duplex write");
        unconsumed += chunk.len();
        assert!(
            poll(read.as_mut()).is_pending(),
            "reader must wait for the next chunk"
        );
        while let Some(body) = expected.next_if(|body| body.len() + 4 <= unconsumed) {
            unconsumed -= body.len() + 4;
            let Event::Frame { id, bytes, .. } = received
                .try_recv()
                .expect("each complete frame emits immediately")
            else {
                panic!("reader emitted a non-frame event");
            };
            assert_eq!(id, DESTINATION);
            assert_eq!(&bytes, body, "complete frame bytes in stream order");
        }
        assert!(
            received.try_recv().is_err(),
            "no event for an incomplete frame or duplicate"
        );
    }
    drop(sender);
    let Poll::Ready(Err(error)) = poll(read.as_mut()) else {
        panic!("EOF must end the read loop");
    };
    assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof);
    assert!(expected.next().is_none());
    assert!(
        received.try_recv().is_err(),
        "EOF fragment must not emit an event"
    );
}

fn poll<T>(future: Pin<&mut impl Future<Output = T>>) -> Poll<T> {
    future.poll(&mut Context::from_waker(Waker::noop()))
}

#[test]
fn fragmented_streams_emit_only_complete_frames_in_order() {
    let runtime = runtime();
    reach::reach_run(
        support::property_settings(100, 12345),
        &["complete-then-eof-fragment"],
        move |tc, hit| {
            let count = tc.draw(gs::integers::<usize>().min_value(4).max_value(6));
            let bodies: Vec<_> = (0..count)
                .map(|tag| {
                    let n = tc.draw(gs::integers::<u16>());
                    format!(r#"{{"tag":{tag},"payload":{n}}}"#).into_bytes()
                })
                .collect();
            let suffix = &b"\0\0\0\x07{\"x\":1}"[..];
            let cut = tc.draw(gs::integers::<usize>().max_value(suffix.len() - 1));
            let chunks = stream_chunks(tc, &bodies, &suffix[..cut]);
            tc.note(&format!(
                "EOF has {cut} suffix bytes; chunk sizes={:?}",
                chunks.iter().map(Vec::len).collect::<Vec<_>>()
            ));
            runtime.block_on(check_stream(&bodies, &chunks));
            if cut > 0 {
                hit("complete-then-eof-fragment");
            }
        },
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stop {
    Skip,
    Partial,
    Flush,
    Expire,
    Resume,
}

struct Script {
    accepted: Vec<u8>,
    write_limit: usize,
    flush_limit: usize,
}

struct Writer<'a>(&'a RefCell<Script>);

impl AsyncRead for Writer<'_> {
    fn poll_read(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        _: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Poll::Pending
    }
}

impl AsyncWrite for Writer<'_> {
    fn poll_write(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let mut script = self.0.borrow_mut();
        let count = bytes.len().min(script.write_limit - script.accepted.len());
        if count == 0 {
            return Poll::Pending;
        }
        script.accepted.extend_from_slice(&bytes[..count]);
        Poll::Ready(Ok(count))
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        let script = self.0.borrow();
        if script.accepted.len() > script.flush_limit {
            return Poll::Pending;
        }
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

fn check_written(
    received: &mut mpsc::Receiver<Event>,
    frames: &[Vec<u8>],
    indices: impl Iterator<Item = usize>,
) {
    for index in indices {
        let Event::Written { id, watch, bytes } = received
            .try_recv()
            .expect("each flushed frame reports Written in FIFO order")
        else {
            panic!("write-only script produced a read event");
        };
        assert_eq!(
            (id, watch, bytes),
            (
                DESTINATION,
                index.try_into().expect("small index"),
                frames[index].len()
            )
        );
    }
    assert!(
        received.try_recv().is_err(),
        "no completion until flush and none for dropped frames"
    );
}

fn enqueue(
    frames: &[Vec<u8>],
    affected: usize,
    permit: ForwardPermit,
    accounting: &Accounting,
) -> mpsc::Receiver<Output> {
    let (sender, output) = mpsc::channel(frames.len());
    let mut permit = Some(permit);
    for (i, bytes) in frames.iter().enumerate() {
        sender
            .try_send(Output {
                bytes: bytes.clone(),
                enqueued: Instant::now(),
                reservation: accounting
                    .reserve(DESTINATION, BufferClass::Data, bytes.len())
                    .expect("frame charge"),
                watch: Some(i.try_into().expect("small index")),
                finish: false,
                source: if i == affected { permit.take() } else { None },
                start_by: None,
            })
            .expect("bounded output offer");
    }
    output
}

fn assert_charge(accounting: &Accounting, bytes: usize) {
    assert_eq!(
        accounting.0.lock().expect("ledger").retained_bytes(),
        bytes,
        "only pending bytes retain a charge"
    );
}

async fn release_gate(stop: Stop, script: &RefCell<Script>, epoch: &SourceEpoch) {
    match stop {
        Stop::Expire => tokio::time::advance(Duration::from_secs(5)).await,
        Stop::Resume => {
            let mut script = script.borrow_mut();
            script.write_limit = usize::MAX;
            script.flush_limit = usize::MAX;
        }
        _ => epoch.withdraw(),
    }
}

async fn check_output(
    frames: &[Vec<u8>],
    affected: usize,
    partial: usize,
    stop: Stop,
    gate: usize,
) {
    let accounting = ledger();
    let [source, target, authority] = std::array::from_fn(|_| SourceEpoch::new());
    let mut permit = source.permit();
    permit.bind_target(target.permit());
    permit.bind_authority(authority.permit());
    let epoch = [&source, &target, &authority][gate];
    let output = enqueue(frames, affected, permit, &accounting);
    assert_charge(&accounting, frames.iter().map(Vec::len).sum());

    let flushed = frames[..affected].concat();
    let prefix = [&flushed, &frames[affected][..partial]].concat();
    let limits = if stop == Stop::Skip {
        (usize::MAX, usize::MAX)
    } else {
        (prefix.len(), flushed.len())
    };
    let script = RefCell::new(Script {
        accepted: Vec::new(),
        write_limit: limits.0,
        flush_limit: limits.1,
    });
    let (events, mut received) = mpsc::channel(frames.len());
    let mut task = std::pin::pin!(connection(
        DESTINATION,
        Writer(&script),
        accounting.clone(),
        events,
        output,
    ));
    if stop == Stop::Skip {
        epoch.withdraw();
    } else {
        assert!(
            poll(task.as_mut()).is_pending(),
            "connection must wait at scripted barrier"
        );
        assert_eq!(
            script.borrow().accepted,
            prefix,
            "exact prefix accepted before barrier"
        );
        check_written(&mut received, frames, 0..affected);
        assert_charge(&accounting, frames[affected..].iter().map(Vec::len).sum());
        release_gate(stop, &script, epoch).await;
    }
    assert!(
        poll(task.as_mut()).is_ready(),
        "connection must stop or finish after the barrier"
    );
    let remaining = match stop {
        Stop::Skip => 0..frames.len(),
        Stop::Resume => affected..frames.len(),
        _ => 0..0,
    }
    .filter(|i| stop != Stop::Skip || *i != affected);
    let expected: Vec<_> = match stop {
        Stop::Skip => remaining
            .clone()
            .flat_map(|i| frames[i].iter().copied())
            .collect(),
        Stop::Resume => frames.concat(),
        _ => prefix,
    };
    assert_eq!(
        script.borrow().accepted,
        expected,
        "FIFO survivors or exact prefix on withdrawal/expiry"
    );
    check_written(&mut received, frames, remaining);
    assert_charge(&accounting, 0);
}

#[test]
fn output_queue_preserves_fifo_and_respects_authority_at_write_barriers() {
    let runtime = runtime();
    reach::reach_run(
        support::property_settings(150, 12345),
        &[
            "revoked-before-first-byte",
            "target-mid-body",
            "authority-mid-flush",
            "five-second-expiry",
            "unrelated-frame-survives",
        ],
        move |tc, hit| {
            let count = tc.draw(gs::integers::<usize>().min_value(3).max_value(5));
            let affected = tc.draw(gs::integers::<usize>().min_value(1).max_value(count - 2));
            let sizes = tc.draw(
                gs::vecs(gs::integers::<usize>().min_value(2).max_value(32))
                    .min_size(count)
                    .max_size(count),
            );
            let frames: Vec<_> = sizes
                .iter()
                .enumerate()
                .map(|(i, &size)| vec![u8::try_from(i).expect("small tag"); size])
                .collect();
            let (stop, gate) = tc.draw(gs::sampled_from(vec![
                (Stop::Skip, 0),
                (Stop::Skip, 1),
                (Stop::Skip, 2),
                (Stop::Partial, 0),
                (Stop::Partial, 1),
                (Stop::Flush, 1),
                (Stop::Flush, 2),
                (Stop::Expire, 2),
                (Stop::Resume, 0),
            ]));
            let partial = if matches!(stop, Stop::Flush | Stop::Expire) {
                sizes[affected]
            } else {
                tc.draw(
                    gs::integers::<usize>()
                        .min_value(1)
                        .max_value(sizes[affected] - 1),
                )
            };
            tc.note(&format!("sizes={sizes:?}, affected={affected}, stop={stop:?}, epoch={gate}, bytes accepted in affected frame={partial}"));
            runtime.block_on(check_output(&frames, affected, partial, stop, gate));
            match (stop, gate) {
                (Stop::Skip, _) => {
                    hit("revoked-before-first-byte");
                    hit("unrelated-frame-survives");
                }
                (Stop::Partial, 1) => hit("target-mid-body"),
                (Stop::Flush, 2) => hit("authority-mid-flush"),
                (Stop::Expire, _) => hit("five-second-expiry"),
                _ => {}
            }
        },
    );
}
