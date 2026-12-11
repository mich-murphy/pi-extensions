//! Manage which remote answers can reach local senders through a reply-only grant.
use std::net::IpAddr;

use serde_json::json;

use super::{Daemon, Remote};
use crate::budget::ConnectionId;
use crate::events::Events;
use crate::remote::{DEFAULT_REPLY_WINDOW, Refusal, Settings};
use crate::replies::Replies;
use crate::tailscale::{Failure, Peer};

/// Consecutive failed refreshes that revoke a link.
const REFRESH_FAILURES: u8 = 2;

/// In-memory windows carried between links, for just the last authenticated peer.
#[derive(Debug)]
pub(super) struct ParkedReplies {
    origin: ConnectionId,
    stable_id: String,
    machine_id: String,
    addresses: Vec<IpAddr>,
    listening: bool,
    refresh_failures: u8,
    table: Replies,
}

impl ParkedReplies {
    /// Restoration requires both authenticated identifiers to match.
    fn matches(&self, peer: &Peer) -> bool {
        identity_drift(&self.stable_id, &self.machine_id, peer).is_none()
    }

    /// Setup can identify the last peer by an address or either authenticated identifier.
    fn invalidated_by(&self, refusal: &Refusal) -> bool {
        setup_matches(
            refusal.address,
            refusal.peer.as_deref(),
            &self.addresses,
            &self.stable_id,
            &self.machine_id,
        ) && refusal_revocation(refusal, &self.stable_id, &self.machine_id).is_some()
    }
}

/// Identifies which pinned identifier changed in a trusted lookup.
fn identity_drift(stable_id: &str, machine_id: &str, peer: &Peer) -> Option<&'static str> {
    if peer.stable_id != stable_id {
        Some("stable-id-changed")
    } else if peer.machine_id != machine_id {
        Some("name-changed")
    } else {
        None
    }
}

/// Associates a setup result with the pinned peer by address or either identifier.
fn setup_matches(
    address: Option<IpAddr>,
    identified: Option<&Peer>,
    addresses: &[IpAddr],
    stable_id: &str,
    machine_id: &str,
) -> bool {
    address.is_some_and(|address| addresses.contains(&address))
        || identified
            .is_some_and(|peer| peer.stable_id == stable_id || peer.machine_id == machine_id)
}

/// Distinguishes setup revocations from failed transport or lookup attempts.
fn refusal_revocation(
    refusal: &Refusal,
    stable_id: &str,
    machine_id: &str,
) -> Option<&'static str> {
    refusal
        .peer
        .as_deref()
        .and_then(|peer| identity_drift(stable_id, machine_id, peer))
        .or_else(|| match refusal.failure {
            failure @ (Failure::NotFound
            | Failure::Refused(
                "address" | "caps-bounds" | "expired" | "name" | "no-caps" | "self",
            )) => Some(failure.detail()),
            _ => None,
        })
}

/// The pinned identity and role a refresh applies to, whether linked or parked.
pub(super) struct RefreshIdentity<'a> {
    /// The node ID the link authenticated.
    pub(super) stable_id: &'a str,
    /// The name the link routes to.
    pub(super) machine_id: &'a str,
    /// Only a listener requires the peer to hold a grant.
    pub(super) listening: bool,
}

impl RefreshIdentity<'_> {
    /// Applies the same refresh revocation rules to active and parked windows.
    pub(super) fn revocation(
        self,
        result: &Result<Peer, Failure>,
        failures: &mut u8,
        events: &mut Events,
    ) -> Option<&'static str> {
        match result {
            Ok(peer) => {
                *failures = 0;
                identity_drift(self.stable_id, self.machine_id, peer)
                    .or_else(|| (self.listening && peer.caps.is_empty()).then_some("no-caps"))
            }
            Err(failure @ (Failure::NotFound | Failure::Refused(_))) => Some(failure.detail()),
            Err(failure) => {
                *failures = failures.saturating_add(1);
                events.emit(
                &format!("whois_failed:{}", failure.detail()),
                json!({"event":"whois_failed","stableId":self.stable_id,"reason":failure.detail(),"failures":failures}),
            );
                (*failures >= REFRESH_FAILURES).then_some("refresh-failed")
            }
        }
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

    /// Saves at most one table, after pruning and settling the forwards lost with this connection.
    pub(super) fn park_reply_windows(&mut self, origin: ConnectionId, remote: Remote) {
        self.parked_replies = (remote.replies.len() != 0).then_some(ParkedReplies {
            origin,
            stable_id: remote.peer.stable_id,
            machine_id: remote.peer.machine_id,
            addresses: remote.peer.addresses,
            listening: remote.listening,
            refresh_failures: remote.refresh.failures,
            table: remote.replies,
        });
    }

    /// Drops parked windows after a setup observes revocation or identity drift.
    pub(super) fn invalidate_parked_replies(&mut self, refusal: &Refusal) {
        if self
            .parked_replies
            .as_ref()
            .is_some_and(|parked| parked.invalidated_by(refusal))
        {
            self.parked_replies = None;
        }
    }

    /// Revokes the current link when a refusal identifies it and invalidates its authority.
    pub(super) fn revoke_from_refusal(&mut self, refusal: &Refusal) {
        self.revoke_from_setup(refusal.address, refusal.peer.as_deref(), |peer| {
            refusal_revocation(refusal, &peer.stable_id, &peer.machine_id)
        });
    }

    /// Revokes the current link if a busy listener has authenticated a changed identity for it.
    pub(super) fn revoke_from_link_setup(&mut self, identified: &Peer) {
        self.revoke_from_setup(Some(identified.ip), Some(identified), |peer| {
            identity_drift(&peer.stable_id, &peer.machine_id, identified)
        });
    }

    /// Applies the setup verdict to the registered remote, even if its transport just exited.
    fn revoke_from_setup(
        &mut self,
        address: Option<IpAddr>,
        identified: Option<&Peer>,
        verdict: impl FnOnce(&Peer) -> Option<&'static str>,
    ) {
        let Some((&id, peer)) = self
            .clients
            .iter()
            .find_map(|(id, client)| client.remote.as_ref().map(|remote| (id, &remote.peer)))
        else {
            return;
        };
        if setup_matches(
            address,
            identified,
            &peer.addresses,
            &peer.stable_id,
            &peer.machine_id,
        ) && let Some(reason) = verdict(peer)
        {
            let stable_id = peer.stable_id.clone();
            self.revoke(id, &stable_id, reason);
        }
    }

    /// Revokes a parked table if the refresh belonged to the link that parked it.
    pub(super) fn refresh_parked_replies(
        &mut self,
        id: ConnectionId,
        result: &Result<Peer, Failure>,
    ) {
        let Some(parked) = self
            .parked_replies
            .as_mut()
            .filter(|parked| parked.origin == id)
        else {
            return;
        };
        let identity = RefreshIdentity {
            stable_id: &parked.stable_id,
            machine_id: &parked.machine_id,
            listening: parked.listening,
        };
        if let Some(reason) =
            identity.revocation(result, &mut parked.refresh_failures, &mut self.events)
            && let Some(parked) = self.parked_replies.take()
        {
            self.audit_revoked(&parked.stable_id, reason);
        }
    }

    /// Records the same revocation event for a live link or a parked table.
    fn audit_revoked(&mut self, stable_id: &str, reason: &str) {
        self.events.emit(
            &format!("link_revoked:{reason}"),
            json!({"event":"link_revoked","stableId":stable_id,"reason":reason}),
        );
    }

    /// Clears the table before cleanup can park it, then marks the link for disconnect.
    pub(super) fn revoke(&mut self, id: ConnectionId, stable_id: &str, reason: &str) {
        if let Some(remote) = self
            .clients
            .get_mut(&id)
            .and_then(|client| client.remote.as_mut())
        {
            remote.replies.clear();
        }
        self.audit_revoked(stable_id, reason);
        self.fail(id);
    }
}
