//! Foreground single-worker Unix daemon with bounded routes, forwarding and output queues.
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::Instant;

use serde_json::{Value, json};
use tokio::net::{UnixListener, UnixStream};

use crate::breaker::LinkView;
use crate::budget::{BufferClass, ConnectionId, ConnectionKind};
use crate::config::{Config, Permission};
use crate::events::Events;
use crate::link::{Driver, Step};
use crate::replies::AnswerOutcome;

#[path = "daemon_forward.rs"]
mod forwarding;
#[path = "daemon_local.rs"]
mod local_requests;
#[path = "daemon_remote.rs"]
mod remote_routing;
#[path = "daemon_replies.rs"]
mod reply_routing;
#[cfg(test)]
#[path = "daemon_reply_tests.rs"]
mod reply_tests;
use crate::transport::{self, Accounting, Charge, Event, ForwardPermit, Output, SourceEpoch};
use crate::wire::{self, Role};

const OPERATION_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONNECTIONS: usize = 30;
const MAX_OPERATIONS: usize = 256;
const MAX_LOCAL_OPERATIONS: usize = 8;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lifetime {
    Manual,
    Managed,
}

#[derive(Debug)]
struct Watch {
    rid: String,
    generation: u64,
    scopes: Vec<String>,
    events: usize,
    bytes: usize,
}
#[derive(Debug)]
struct Client {
    output: mpsc::Sender<Output>,
    abort: AbortHandle,
    source: SourceEpoch,
    descriptor: Option<Value>,
    watch: Option<Watch>,
    remote: Option<Remote>,
    link_events: Option<String>,
    closing: bool,
    failed: bool,
}
#[derive(Debug)]
struct Remote {
    roster: Vec<(Value, Charge, SourceEpoch)>,
    snapshot_rid: String,
    established: bool,
    last_progress: Instant,
    ping: Option<String>,
    scopes: Vec<String>,
    /// Who tailscaled says the peer is and what it may do here; its `StableID` is pinned.
    peer: crate::tailscale::Peer,
    refresh: Refresh,
    /// Local messages sent to this remote that it may answer under `reply`.
    replies: crate::replies::Replies,
    /// Interning tables of this link generation; a new link starts empty.
    refs: crate::intern::Refs,
    /// Whether this side accepted the link: only a listener requires the peer to hold caps.
    listening: bool,
}
/// The periodic whois of a linked peer, run as a task so routing never waits on the CLI.
#[derive(Debug)]
struct Refresh {
    every: Duration,
    due: Instant,
    failures: u8,
    running: bool,
}
impl Refresh {
    fn new(now: Instant, every: Duration) -> Self {
        Self {
            every,
            due: now + every,
            failures: 0,
            running: false,
        }
    }
}
type Refreshed = (
    ConnectionId,
    Result<crate::tailscale::Peer, crate::tailscale::Failure>,
);
#[derive(Debug)]
struct Forward {
    origin: ConnectionId,
    destination: ConnectionId,
    /// The original request, retained for exact result binding and correlation checks.
    request: Value,
    deadline: Instant,
    reservation: Charge,
}

/// Explicitly bound volatile daemon; dropping it only removes its own socket inode.
#[derive(Debug)]
pub struct Daemon {
    config: Config,
    remote_degraded: Option<&'static str>,
    managed: bool,
    restart: Option<(ConnectionId, Instant)>,
    listener: UnixListener,
    socket_inode: u64,
    socket_device: u64,
    clients: HashMap<ConnectionId, Client>,
    buffers: Accounting,
    forwards: HashMap<String, Forward>,
    link: Option<Driver>,
    /// Only the last linked peer may recover its reply windows after a transport loss.
    parked_replies: Option<reply_routing::ParkedReplies>,
    refreshes: JoinSet<Refreshed>,
    link_view: Option<LinkView>,
    bound_at: Instant,
    events: Events,
    next_generation: u64,
    next_watch_generation: u64,
}

fn denied() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "the socket folder must be yours with mode 0700 and no links; run chmod 700 on it, or choose another socketPath",
    )
}

impl Daemon {
    /// Binds a new socket only within an existing private directory owned by this user.
    ///
    /// Never unlinks an existing path, creates directories or starts another process.
    ///
    /// # Errors
    /// Rejects unsafe directory ancestry, existing socket paths, overlong paths and bind errors.
    pub fn bind(config: Config) -> io::Result<Self> {
        crate::paths::private_parent(&config.socket_path)?;
        let (link, remote_degraded) = match config
            .remote
            .as_ref()
            .map(|settings| settings.prepare(&config.machine_id))
        {
            None => (None, None),
            Some(Err(failure)) => (None, Some(failure.reason())),
            Some(Ok(prepared)) => match Driver::new(prepared) {
                Ok(link) => (Some(link), None),
                Err(error) => match crate::remote::degradation(&error) {
                    Some(reason) => (None, Some(reason)),
                    None => return Err(error),
                },
            },
        };
        let parent = config.socket_path.parent().ok_or_else(denied)?;
        // peer credentials are not process attestation; the socket directory is the boundary.
        let owner = current_uid();
        let metadata = std::fs::symlink_metadata(parent)?;
        if !metadata.is_dir()
            || metadata.file_type().is_symlink()
            || metadata.uid() != owner
            || metadata.mode() & 0o077 != 0
        {
            return Err(denied());
        }
        reject_symlink_ancestors(parent)?;
        if config.socket_path.as_os_str().len() > 100 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "socket path is longer than 100 bytes; shorten socketPath",
            ));
        }
        let listener = UnixListener::bind(&config.socket_path).map_err(|error| {
            if error.kind() == io::ErrorKind::AddrInUse {
                io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "socket path is already in use; stop the gateway or program using it, or choose another socketPath",
                )
            } else {
                error
            }
        })?;
        std::fs::set_permissions(&config.socket_path, std::fs::Permissions::from_mode(0o600))?;
        let socket = std::fs::symlink_metadata(&config.socket_path)?;
        Ok(Self {
            config,
            remote_degraded,
            managed: false,
            restart: None,
            link,
            parked_replies: None,
            refreshes: JoinSet::new(),
            link_view: None,
            bound_at: Instant::now(),
            events: Events::default(),
            listener,
            socket_inode: socket.ino(),
            socket_device: socket.dev(),
            clients: HashMap::new(),
            buffers: Accounting::default(),
            forwards: HashMap::new(),
            next_generation: 1,
            next_watch_generation: 1,
        })
    }

    /// Returns the explicitly configured Unix socket path for readiness reporting.
    pub fn socket_path(&self) -> &Path {
        &self.config.socket_path
    }
    /// Returns a sanitized startup credential degradation reason, not live link status.
    pub fn remote_degraded_reason(&self) -> Option<&'static str> {
        self.remote_degraded
    }

    /// Returns the remote listener's actually bound address, resolving a configured port 0.
    ///
    /// `None` when no remote is configured or the remote endpoint connects out.
    pub fn remote_listen_address(&self) -> Option<std::net::SocketAddr> {
        self.link.as_ref().and_then(Driver::local_address)
    }
    /// Returns the configured authoritative local machine identity.
    pub fn machine_id(&self) -> &str {
        &self.config.machine_id
    }

    /// Runs one routing owner, at most 30 local tasks and one leased remote stream.
    ///
    /// Queues use nonblocking bounded offers. Idle streams have no periodic timer;
    /// only actual assembly/write/forward deadlines schedule time wakeups.
    ///
    /// # Errors
    /// Returns fatal listener errors; connection errors retire only affected routes.
    pub async fn run(self, shutdown: impl Future<Output = ()>) -> io::Result<()> {
        self.run_lifetime(shutdown, Lifetime::Manual).await
    }

    /// Runs until shutdown or bounded absence of registered local participants.
    ///
    /// Startup allows ten seconds for first registration; after participation,
    /// an empty local roster allows 750ms for reload/reconnect handoff. Remote
    /// links and unregistered sockets never extend either interval.
    ///
    /// # Errors
    /// Returns fatal listener or connection-task errors, as with [`Self::run`].
    pub async fn run_managed(self, shutdown: impl Future<Output = ()>) -> io::Result<()> {
        self.run_lifetime(shutdown, Lifetime::Managed).await
    }

    async fn run_lifetime(
        mut self,
        shutdown: impl Future<Output = ()>,
        lifetime: Lifetime,
    ) -> io::Result<()> {
        let managed = lifetime == Lifetime::Managed;
        self.managed = managed;
        tokio::pin!(shutdown);
        let mut idle = managed.then(|| Instant::now() + crate::managed::STARTUP_GRACE);
        let mut participated = false;
        let (events, mut receive) = mpsc::channel(68);
        let mut tasks = JoinSet::new();
        loop {
            self.cleanup();
            let participants = self.clients.values().any(|client| {
                client.remote.is_none()
                    && client.descriptor.is_some()
                    && !client.closing
                    && !client.failed
            });
            if managed && participants {
                participated = true;
                idle = None;
            } else if managed && participated && idle.is_none() {
                idle = Some(Instant::now() + crate::managed::DISCONNECT_GRACE);
            }
            let active = self.remote_id().is_some();
            if !active && let Some(link) = self.link.as_mut() {
                link.start();
            }
            self.announce_link();
            let deadline = self.deadline();
            tokio::select! {
                () = &mut shutdown => return Ok(()),
                () = transport::next_deadline(idle) => return Ok(()),
                () = transport::next_deadline(self.restart.map(|(_, deadline)| deadline)) => return Ok(()),
                accepted = self.listener.accept() => {
                    let (stream, _) = accepted?;
                    if tasks.len() < MAX_CONNECTIONS + usize::from(self.remote_id().is_some()) && self.clients.values().filter(|client| client.remote.is_none()).count() < MAX_CONNECTIONS { self.accept(stream, &events, &mut tasks)?; }
                }
                step = remote_progress(self.link.as_mut()) => self.link_step(step?, &events, &mut tasks)?,
                Some(event) = receive.recv() => self.event(event),
                Some(joined) = self.refreshes.join_next(), if !self.refreshes.is_empty() => {
                    if let Ok((id, result)) = joined { self.refreshed(id, result); }
                }
                Some(joined) = tasks.join_next(), if !tasks.is_empty() => {
                    match joined {
                        Ok(id) => {
                            if self.restart.is_some_and(|(requester, _)| requester == id) { return Ok(()); }
                            self.disconnect(id);
                        },
                        Err(error) if error.is_cancelled() => {},
                        Err(_) => return Err(io::Error::other("a connection task failed, so the gateway stopped; start it again, and report this if it repeats")),
                    }
                }
                () = transport::next_deadline(deadline) => {
                    self.liveness();
                    self.refresh_due(Instant::now());
                    let now = Instant::now();
                    let expired: Vec<_> = self.forwards.iter().filter(|(_, forward)| forward.deadline <= now).map(|(rid, _)| rid.clone()).collect();
                    for rid in expired {
                        let remote = self.forwards.get(&rid).is_some_and(|forward| self.is_remote(forward.destination));
                        self.events.emit("forward_timeout", json!({"event":"forward_timeout","remote":remote}));
                        self.retire(&rid, "unavailable");
                    }
                }
            }
        }
    }

    fn accept(
        &mut self,
        stream: UnixStream,
        events: &mpsc::Sender<Event>,
        tasks: &mut JoinSet<ConnectionId>,
    ) -> io::Result<()> {
        // A peer may disconnect before accept/credential inspection. Reject that
        // connection only; it must not terminate the listener or managed grace.
        if !stream
            .peer_cred()
            .is_ok_and(|credentials| credentials.uid() == current_uid())
        {
            return Ok(());
        }
        let id = ConnectionId(self.next_generation);
        self.next_generation = self.next_generation.checked_add(1).ok_or_else(|| {
            io::Error::other("the gateway ran out of connection numbers; restart it")
        })?;
        self.buffers.open(id, ConnectionKind::Local).map_err(|_| {
            io::Error::other("the gateway could not account for a new connection; restart it")
        })?;
        let (output, receiver) = mpsc::channel(256);
        let accounting = self.buffers.clone();
        let events = events.clone();
        let abort = tasks.spawn(async move {
            transport::connection(id, stream, accounting, events, receiver).await;
            id
        });
        self.clients.insert(
            id,
            Client {
                output,
                abort,
                source: SourceEpoch::new(),
                descriptor: None,
                remote: None,
                watch: None,
                link_events: None,
                closing: false,
                failed: false,
            },
        );
        Ok(())
    }

    fn event(&mut self, event: Event) {
        match event {
            Event::Frame { id, bytes, charge } => {
                if self
                    .clients
                    .get(&id)
                    .is_some_and(|client| !client.failed && !client.closing)
                {
                    if let Ok(parser) = self.buffers.reserve(id, BufferClass::Data, bytes.len() * 2)
                    {
                        let remote = self
                            .clients
                            .get(&id)
                            .is_some_and(|client| client.remote.is_some());
                        match wire::decode_body(
                            &bytes,
                            if remote {
                                Role::RemoteLink
                            } else {
                                Role::LocalClient
                            },
                        ) {
                            Ok(value) if remote => self.remote_frame(id, value),
                            Ok(value) => self.handle(id, value),
                            Err(_) => self.fail(id),
                        }
                        drop(parser);
                    } else {
                        self.fail(id);
                    }
                }
                drop(bytes);
                drop(charge);
            }
            Event::Written { id, watch, bytes } => {
                if let Some(active) = self
                    .clients
                    .get_mut(&id)
                    .and_then(|client| client.watch.as_mut())
                    .filter(|active| active.generation == watch)
                {
                    active.events = active.events.saturating_sub(1);
                    active.bytes = active.bytes.saturating_sub(bytes);
                }
            }
        }
    }

    fn cleanup(&mut self) {
        let failed: Vec<_> = self
            .clients
            .iter()
            .filter(|(_, client)| {
                client.failed || (client.remote.is_some() && !client.source.active())
            })
            .map(|(id, _)| *id)
            .collect();
        for id in failed {
            self.disconnect(id);
        }
    }

    fn fail(&mut self, id: ConnectionId) {
        if let Some(client) = self.clients.get_mut(&id) {
            client.failed = true;
        }
    }

    fn queue(
        &mut self,
        id: ConnectionId,
        value: &Value,
        class: BufferClass,
        watch_generation: Option<u64>,
    ) -> bool {
        self.queue_authorized(id, value, class, watch_generation, None, None)
    }

    fn queue_authorized(
        &mut self,
        id: ConnectionId,
        value: &Value,
        class: BufferClass,
        watch_generation: Option<u64>,
        source: Option<ForwardPermit>,
        start_by: Option<Instant>,
    ) -> bool {
        let Some(length) = encoded_length(value).filter(|length| *length <= wire::MAX_BODY) else {
            return false;
        };
        let Ok(charge) = self.buffers.reserve(id, class, length + 4) else {
            return false;
        };
        let mut bytes = Vec::with_capacity(length + 4);
        let Ok(length_prefix) = u32::try_from(length) else {
            drop(charge);
            return false;
        };
        bytes.extend_from_slice(&length_prefix.to_be_bytes());
        if serde_json::to_writer(&mut bytes, value).is_err() {
            drop(charge);
            return false;
        }
        let Some(client) = self.clients.get(&id) else {
            return false;
        };
        if client.failed {
            return false;
        }
        client
            .output
            .try_send(Output {
                bytes,
                enqueued: Instant::now(),
                reservation: charge,
                watch: watch_generation,
                source,
                start_by,
                finish: value["op"] == "result"
                    && matches!(value["forOp"].as_str(), Some("close" | "gateway.restart"))
                    && value["outcome"]["tag"] == "ok",
            })
            .is_ok()
    }

    fn respond(&mut self, id: ConnectionId, request: &Value, outcome: Value) {
        // Echo the request's version: only a v1 `gateway.restart` can differ from v2.
        let version = if request["op"] == "gateway.restart" && request["v"] == 1 {
            1
        } else {
            wire::WIRE_VERSION
        };
        let mut response =
            json!({"v":version,"op":"result","rid":request["rid"],"forOp":request["op"]});
        response["outcome"] = outcome;
        if !self.queue(id, &response, BufferClass::Control, None) {
            self.fail(id);
        }
    }

    fn reject(&mut self, id: ConnectionId, request: &Value, code: &str, resource: Option<&str>) {
        if code == "overloaded"
            && let Some(resource) = resource
        {
            self.events.emit(
                &format!("overloaded:{resource}"),
                json!({"event":"overloaded","resource":resource,"op":request["op"]}),
            );
        }
        let mut outcome = if request["op"] == "send" {
            let sender = if self.is_remote(id) {
                request.get("from")
            } else {
                self.descriptor(id).map(|descriptor| &descriptor["peer"])
            };
            if sender.is_none() {
                self.fail(id);
                return;
            }
            json!({"tag":"not_admitted","messageId":request["message"]["id"],"code":code})
        } else {
            json!({"tag":"error","code":code})
        };
        if let Some(resource) = resource {
            outcome["resource"] = Value::from(resource);
        }
        self.respond(id, request, outcome);
    }

    fn disconnect(&mut self, id: ConnectionId) {
        let remote = self
            .clients
            .get_mut(&id)
            .and_then(|client| client.remote.as_mut());
        let was_remote = remote.is_some();
        if let Some(remote) = remote {
            remote.replies.prune(Instant::now());
            self.audit_link_down(id);
        }
        self.withdraw(id);
        let affected: Vec<_> = self
            .forwards
            .iter()
            .filter(|(_, forward)| forward.origin == id || forward.destination == id)
            .map(|(rid, _)| rid.clone())
            .collect();
        for rid in affected {
            if self
                .forwards
                .get(&rid)
                .is_some_and(|forward| forward.origin == id)
            {
                if let Some(forward) = self.forwards.remove(&rid) {
                    self.settle_remote_answer(id, &forward.request, &rid, AnswerOutcome::Unknown);
                    drop(forward.reservation);
                }
            } else {
                self.retire(&rid, "unavailable");
            }
        }
        if let Some(client) = self.clients.remove(&id) {
            client.abort.abort();
            if let Some(remote) = client.remote {
                self.park_reply_windows(id, remote);
            }
        }
        self.buffers.close(id);
        if was_remote
            && !self.clients.values().any(|client| client.remote.is_some())
            && let Some(link) = self.link.as_mut()
        {
            link.lost();
        }
    }
}

async fn remote_progress(link: Option<&mut Driver>) -> io::Result<Step> {
    match link {
        Some(link) => link.progress().await,
        None => std::future::pending().await,
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if std::fs::symlink_metadata(&self.config.socket_path).is_ok_and(|metadata| {
            metadata.ino() == self.socket_inode && metadata.dev() == self.socket_device
        }) {
            let _ = std::fs::remove_file(&self.config.socket_path);
        }
    }
}
fn member(descriptor: &Value, scope: &str) -> bool {
    descriptor["scopeIds"]
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|value| value == scope))
}
fn project(descriptor: &Value, scopes: &[String]) -> Option<Value> {
    let projected: Vec<_> = descriptor["scopeIds"]
        .as_array()?
        .iter()
        .filter(|value| {
            value
                .as_str()
                .is_some_and(|scope| scopes.iter().any(|selected| selected == scope))
        })
        .cloned()
        .collect();
    if projected.is_empty() {
        None
    } else {
        Some(json!({"peer":descriptor["peer"],"label":descriptor["label"],"scopeIds":projected}))
    }
}
fn matches_result(forward: &Forward, outcome: &Value) -> bool {
    outcome["messageId"] == forward.request["message"]["id"]
        && (outcome["tag"] != "admitted"
            || (outcome["correlation"] == "none")
                == forward.request["message"].get("replyTo").is_none())
}
fn random_id() -> io::Result<String> {
    use std::fmt::Write;
    use std::io::Read;
    let mut bytes = [0_u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let mut id = String::with_capacity(32);
    for byte in bytes {
        write!(id, "{byte:02x}").map_err(io::Error::other)?;
    }
    Ok(id)
}
struct Counter(usize);
impl io::Write for Counter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_add(bytes.len())
            .filter(|length| *length <= wire::MAX_BODY)
            .ok_or_else(|| io::Error::other("frame too large"))?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn encoded_length(value: &Value) -> Option<usize> {
    let mut counter = Counter(0);
    serde_json::to_writer(&mut counter, value).ok()?;
    Some(counter.0)
}
fn reject_symlink_ancestors(path: &Path) -> io::Result<()> {
    // Canonicalization would silently follow operator-supplied symlinks. Reject instead.
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(
            component,
            std::path::Component::ParentDir | std::path::Component::CurDir
        ) {
            return Err(denied());
        }
        current.push(component);
        if std::fs::symlink_metadata(&current)?
            .file_type()
            .is_symlink()
        {
            return Err(denied());
        }
    }
    Ok(())
}
fn current_uid() -> u32 {
    rustix::process::geteuid().as_raw()
}

#[cfg(test)]
#[path = "daemon_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "daemon_properties.rs"]
mod daemon_properties;

#[cfg(test)]
#[path = "remote_properties.rs"]
mod remote_properties;

#[cfg(test)]
#[path = "refresh_properties.rs"]
mod refresh_properties;

#[cfg(test)]
#[path = "watch_properties.rs"]
mod watch_properties;

#[cfg(test)]
#[path = "operation_properties.rs"]
mod operation_properties;
