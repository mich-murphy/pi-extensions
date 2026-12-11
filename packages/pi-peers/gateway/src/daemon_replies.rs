//! Manage which remote answers can reach local senders through a reply-only grant.
use std::net::IpAddr;

use super::{Daemon, Remote};
use crate::remote::{DEFAULT_REPLY_WINDOW, Refusal, Settings};
use crate::replies::Replies;
use crate::tailscale::{Failure, Peer};

/// In-memory windows carried between links, for just the last authenticated peer.
#[derive(Debug)]
pub(super) struct ParkedReplies {
    stable_id: String,
    machine_id: String,
    ip: IpAddr,
    table: Replies,
}

impl ParkedReplies {
    fn matches(&self, peer: &Peer) -> bool {
        self.stable_id == peer.stable_id && self.machine_id == peer.machine_id
    }

    fn invalidated_by(&self, refusal: &Refusal) -> bool {
        refusal.address == Some(self.ip)
            && (refusal
                .peer
                .as_deref()
                .is_some_and(|peer| !self.matches(peer))
                || matches!(
                    refusal.failure,
                    Failure::NotFound
                        | Failure::Refused(
                            "address" | "caps-bounds" | "expired" | "name" | "no-caps" | "self"
                        )
                ))
    }
}

impl Daemon {
    /// Restores open and spent entries only if the new link has the same authenticated identity.
    pub(super) fn take_reply_windows(&mut self, peer: &Peer) -> Replies {
        self.parked_replies
            .take()
            .filter(|parked| parked.matches(peer))
            .map_or_else(
                || {
                    Replies::new(
                        self.config
                            .remote
                            .as_ref()
                            .map_or(DEFAULT_REPLY_WINDOW, Settings::reply_window),
                    )
                },
                |parked| parked.table,
            )
    }

    /// Saves at most one table, after settling all forwards lost with this connection.
    pub(super) fn park_reply_windows(&mut self, remote: Remote) {
        self.parked_replies = (remote.replies.len() != 0).then_some(ParkedReplies {
            stable_id: remote.peer.stable_id,
            machine_id: remote.peer.machine_id,
            ip: remote.peer.ip,
            table: remote.replies,
        });
    }

    /// Drops parked windows after a setup observes revocation or identity drift at the last IP.
    pub(super) fn invalidate_parked_replies(&mut self, refusal: &Refusal) {
        if self
            .parked_replies
            .as_ref()
            .is_some_and(|parked| parked.invalidated_by(refusal))
        {
            self.parked_replies = None;
        }
    }
}
