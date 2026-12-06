use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use rustix::process::{Pid, Signal, kill_process};
use serde_json::json;
use tokio::net::UnixStream;
use tokio::time::{interval, timeout};

use super::gateway_client::Client;
use super::socket_directory::Directory;

const DEADLINE: Duration = Duration::from_secs(3);
const CHECK_INTERVAL: Duration = Duration::from_millis(5);

struct Reap(Option<Child>);

impl Drop for Reap {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let (done, waited) = mpsc::channel();
            std::thread::spawn(move || {
                let _ = done.send(child.wait());
            });
            let result = waited.recv_timeout(DEADLINE);
            if !std::thread::panicking() {
                result
                    .expect("SIGKILL reap deadline")
                    .expect("reap fixture");
            }
        }
    }
}

pub(crate) struct Gateway {
    child: Reap,
    directory: Directory,
}

impl Gateway {
    pub(crate) fn new() -> Self {
        let gateway = Self {
            child: Reap(None),
            directory: Directory::new(),
        };
        let config = json!({"machineId":"alpha","socketPath":gateway.socket(),"scopeIds":["team"],
            "policies":[{"machineId":"alpha","scopeId":"team","permissions":["push","discover"]}]});
        fs::write(gateway.directory.0.join("config"), config.to_string())
            .expect("write isolated config");
        gateway
    }

    pub(crate) fn path(&self) -> &Path {
        &self.directory.0
    }

    pub(crate) fn socket(&self) -> PathBuf {
        self.path().join("s")
    }

    pub(crate) async fn start(&mut self) -> Client {
        assert!(
            self.child.0.is_none(),
            "must reap prior child before starting a new one"
        );
        self.child.0 = Some(
            Command::new(env!("CARGO_BIN_EXE_pi-gateway"))
                .env_clear()
                .env("HOME", self.path())
                .env("XDG_CONFIG_HOME", self.path())
                .env("XDG_STATE_HOME", self.path())
                .env("XDG_RUNTIME_DIR", self.path())
                .arg("--managed")
                .arg("--config")
                .arg(self.path().join("config"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .expect("spawn checkout gateway"),
        );
        let socket = self.socket();
        timeout(DEADLINE, async {
            let mut poll = interval(CHECK_INTERVAL);
            loop {
                poll.tick().await;
                match UnixStream::connect(&socket).await {
                    Ok(stream) => return Client(stream),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                        ) =>
                    {
                        assert!(
                            self.child_mut()
                                .try_wait()
                                .expect("check startup child")
                                .is_none(),
                            "gateway exited before accepting a connection: {e}"
                        );
                    }
                    Err(e) => panic!("cannot connect to fixture socket: {e}"),
                }
            }
        })
        .await
        .expect("managed gateway socket readiness deadline")
    }

    pub(crate) async fn connect(&self) -> Client {
        Client(
            timeout(DEADLINE, UnixStream::connect(self.socket()))
                .await
                .expect("Unix socket connect deadline")
                .expect("connect to ready gateway"),
        )
    }

    pub(crate) async fn session(&self, name: &str, nonce: u64) -> (Client, serde_json::Value) {
        let mut client = self.connect().await;
        let peer = client.register(name, nonce).await;
        (client, peer)
    }

    fn child_mut(&mut self) -> &mut Child {
        self.child.0.as_mut().expect("started gateway")
    }

    pub(crate) async fn stop(&mut self, signal: Signal) -> ExitStatus {
        let pid = Pid::from_raw(i32::try_from(self.child_mut().id()).expect("Unix PID fits i32"))
            .expect("positive child PID");
        kill_process(pid, signal).expect("signal fixture child only");
        let status = timeout(DEADLINE, async {
            let mut poll = interval(CHECK_INTERVAL);
            loop {
                poll.tick().await;
                if let Some(status) = self.child_mut().try_wait().expect("check child exit") {
                    return status;
                }
            }
        })
        .await
        .expect("signal-to-exit deadline");
        self.child.0 = None;
        status
    }
}
