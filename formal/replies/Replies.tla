----------------------------- MODULE Replies -----------------------------
(***************************************************************************)
(* One tracked entry of the reply-grant table in                            *)
(* packages/pi-peers/gateway/src/replies.rs, plus the daemon keeping or      *)
(* dropping that table across disconnects, reconnects, and remote identity   *)
(* changes / drift (daemon_replies.rs, daemon_remote.rs).                    *)
(* Bug = "none" is the current code. Each other value replays the pre-fix    *)
(* behaviour of one historical bug (or a labelled MUTATION):                 *)
(*   spendBeforeAdmission  #476  a refused reply still spends the slot      *)
(*   retryAfterUnknown     #495  an unknown outcome leaves the slot open    *)
(*   chargeRefusedUpdate   #503  an update is charged when authorized       *)
(*   dropOnDisconnect      #518  disconnect drops the reply table           *)
(*   identBusySetupDrift   #518  busy listener setup ignores identity drift *)
(*                               (pre-289893c, squashed in 0b39883)         *)
(*   identLateRefreshDrift #518  late refresh after disconnect ignores      *)
(*                               drift on parked windows (pre-1dd7bfa,      *)
(*                               squashed in 0b39883)                       *)
(*   identRefusalDriftLive #518  setup refusal observing drift does not     *)
(*                               revoke active link (pre-1dd7bfa/289893c,   *)
(*                               squashed in 0b39883)                       *)
(*   identMutationRestoreOther   MUTATION (not history): take_reply_windows *)
(*                               omits parked.matches(peer) filter at       *)
(*                               daemon_replies.rs:131                      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxUpdates, Bug

VARIABLES entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
          identLink, identOwner, identRefresh, identDrifted, identCleared

IdentVars == <<identLink, identOwner, identRefresh, identDrifted, identCleared>>
vars == <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect, IdentVars>>

(* Abstraction: identity_drift (daemon_replies.rs:47-55) compares both       *)
(* stable_id (Tailscale node key) and machine_id (MagicDNS label) for exact  *)
(* equality. Two symbolic identities {"A", "B"} stand in for any pair of     *)
(* authenticated peers differing in stable_id, machine_id, or both.          *)
IdentPeers == {"A", "B"}
IdentOther(p) == IF p = "A" THEN "B" ELSE "A"

Spent == updates + pending

TypeOK ==
    /\ entry \in {"absent", "live"}
    /\ slot \in {"open", "pending", "uncertain", "closed"}
    /\ link \in {"up", "down"}

IdentTypeOK ==
    /\ identLink \in IdentPeers
    /\ identOwner \in IdentPeers \cup {"none"}
    /\ (entry = "live") <=> (identOwner # "none")
    /\ identRefresh \in {"idle", "live", "parked"}
    /\ (link = "up") => identRefresh \in {"idle", "live"}
    /\ (link = "down") => identRefresh \in {"idle", "parked"}
    /\ identDrifted \in BOOLEAN
    /\ identCleared \in BOOLEAN

IdentInit ==
    /\ identLink = "A"
    /\ identOwner = "none"
    /\ identRefresh = "idle"
    /\ identDrifted = FALSE
    /\ identCleared = FALSE

Init ==
    /\ entry = "absent"
    /\ slot = "open"
    /\ updates = 0
    /\ pending = 0
    /\ sent = 0
    /\ admitted = 0
    /\ link = "up"
    /\ had = FALSE
    /\ replyLost = FALSE
    /\ reconnect = FALSE
    /\ IdentInit

Live == entry = "live" /\ link = "up"

\* Local send records the tracked entry in the active remote's table
\* (daemon_remote.rs:154-182 record_sent), binding it to identLink.
Send ==
    /\ link = "up"
    /\ entry = "absent"
    /\ ~had
    /\ entry' = "live"
    /\ had' = TRUE
    /\ identOwner' = identLink
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, replyLost, reconnect,
                   identLink, identRefresh, identDrifted, identCleared>>

ReserveReply ==
    /\ Live
    /\ slot \in {"open", "uncertain"}
    /\ slot' = "pending"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect, IdentVars>>

SettleReplyAdmitted ==
    /\ slot = "pending"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect, IdentVars>>

SettleReplyRefused ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "spendBeforeAdmission" THEN "closed" ELSE "open"
    /\ replyLost' = IF Bug = "spendBeforeAdmission" THEN TRUE ELSE replyLost
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, reconnect, IdentVars>>

SettleReplyUnknown ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "retryAfterUnknown" THEN "uncertain" ELSE "closed"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect, IdentVars>>

RetryUncertainAdmitted ==
    /\ Live
    /\ slot = "uncertain"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect, IdentVars>>

AuthorizeUpdate ==
    /\ Live
    /\ slot = "open"
    /\ IF Bug = "chargeRefusedUpdate"
          THEN /\ updates < MaxUpdates
               /\ updates' = updates + 1
               /\ UNCHANGED pending
          ELSE /\ Spent < MaxUpdates
               /\ pending' = pending + 1
               /\ UNCHANGED updates
    /\ UNCHANGED <<entry, slot, sent, admitted, link, had, replyLost, reconnect, IdentVars>>

SettleUpdate(outcome) ==
    /\ Bug # "chargeRefusedUpdate"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ updates' = IF outcome = "refused" THEN updates ELSE updates + 1
    /\ sent' = IF outcome = "refused" THEN sent ELSE sent + 1
    /\ UNCHANGED <<entry, slot, admitted, link, had, replyLost, reconnect, IdentVars>>

OldUpdateDelivered ==
    /\ Bug = "chargeRefusedUpdate"
    /\ Live
    /\ sent' = sent + 1
    /\ UNCHANGED <<entry, slot, updates, pending, admitted, link, had, replyLost, reconnect, IdentVars>>

\* Disconnect parks non-empty reply windows with the disconnecting link's
\* ConnectionId, stable_id and machine_id (daemon.rs:582-584,
\* daemon_replies.rs:146-156 park_reply_windows). Any in-flight whois refresh
\* for that link remains associated with ParkedReplies.origin if non-empty.
Disconnect ==
    /\ link = "up"
    /\ link' = "down"
    /\ entry' = IF Bug = "dropOnDisconnect" THEN "absent" ELSE entry
    /\ identOwner' = IF Bug = "dropOnDisconnect" THEN "none" ELSE identOwner
    /\ identRefresh' = IF identRefresh = "live" /\ entry' = "live" THEN "parked" ELSE "idle"
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect,
                   identLink, identDrifted, identCleared>>

\* Same-identity reconnect: take_reply_windows restores parked windows when
\* identity_drift is None (daemon_remote.rs:338, daemon_replies.rs:28-32,128-143).
\* Any stale refresh from the prior ConnectionId is ignored on the replacement
\* link (daemon_remote.rs:535-543, refresh_properties.rs:187-196).
ReconnectSame ==
    /\ link = "down"
    /\ link' = "up"
    /\ reconnect' = TRUE
    /\ identRefresh' = "idle"
    /\ identDrifted' = FALSE
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, had, replyLost,
                   identLink, identOwner, identCleared>>

\* Different-identity reconnect: take_reply_windows calls parked_replies.take()
\* and filters by parked.matches(peer) (daemon_replies.rs:128-143). When
\* stable_id or machine_id differs (identity_drift is Some, daemon_replies.rs:47-55),
\* the parked table is consumed and discarded and a fresh empty table is created.
IdentReconnectOther ==
    /\ link = "down"
    /\ link' = "up"
    /\ identLink' = IdentOther(identLink)
    /\ identRefresh' = "idle"
    /\ identDrifted' = FALSE
    /\ IF Bug = "identMutationRestoreOther"
          THEN UNCHANGED <<entry, identOwner, identCleared>>
          ELSE /\ entry' = "absent"
               /\ identOwner' = "none"
               /\ identCleared' = (identCleared \/ entry = "live")
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect>>

\* Periodic whois refresh started on the active link (daemon_remote.rs:504-529
\* refresh_due; at most one refresh in flight per link via remote.refresh.running).
IdentStartRefresh ==
    /\ link = "up"
    /\ identRefresh = "idle"
    /\ identRefresh' = "live"
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   identLink, identOwner, identDrifted, identCleared>>

\* Whois refresh completes with unchanged identity (daemon_remote.rs:534-564,
\* daemon_replies.rs:108-112, 211-234).
IdentRefreshOk ==
    /\ identRefresh \in {"live", "parked"}
    /\ identRefresh' = "idle"
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   identLink, identOwner, identDrifted, identCleared>>

\* Live whois refresh observes identity drift (renamed or re-keyed) or a
\* vanished/expired node (daemon_remote.rs:534-557, daemon_replies.rs:47-55,101-123).
\* revoke() clears remote.replies before cleanup/disconnect can park it and
\* fails the link (daemon_replies.rs:245-255, daemon.rs:278,428-440).
IdentRefreshDriftLive ==
    /\ link = "up"
    /\ identRefresh = "live"
    /\ entry' = "absent"
    /\ link' = "down"
    /\ identOwner' = "none"
    /\ identRefresh' = "idle"
    /\ identDrifted' = TRUE
    /\ identCleared' = (identCleared \/ entry = "live")
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect, identLink>>

\* Late whois refresh for the disconnected link (parked.origin == id) observes
\* identity drift after disconnect (daemon_remote.rs:541, daemon_replies.rs:211-234
\* refresh_parked_replies) and drops the parked table.
IdentRefreshDriftParked ==
    /\ link = "down"
    /\ identRefresh = "parked"
    /\ identRefresh' = "idle"
    /\ identDrifted' = TRUE
    /\ IF Bug = "identLateRefreshDrift"
          THEN UNCHANGED <<entry, identOwner, identCleared>>
          ELSE /\ entry' = "absent"
               /\ identOwner' = "none"
               /\ identCleared' = (identCleared \/ entry = "live")
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect, identLink>>

\* Busy listener authenticates a new setup matching the active peer's address,
\* stable_id, or machine_id whose identity has drifted (daemon_remote.rs:279-292,
\* daemon_replies.rs:58-68,177-208 revoke_from_link_setup). Refuses the incoming
\* connection as busy and revokes the active link, clearing its reply table.
IdentBusySetupDrift ==
    /\ link = "up"
    /\ identDrifted' = TRUE
    /\ IF Bug = "identBusySetupDrift"
          THEN UNCHANGED <<entry, link, identOwner, identRefresh, identCleared>>
          ELSE /\ entry' = "absent"
               /\ link' = "down"
               /\ identOwner' = "none"
               /\ identRefresh' = "idle"
               /\ identCleared' = (identCleared \/ entry = "live")
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect, identLink>>

\* Setup refusal (Step::Refused) matching the active or parked peer observes
\* identity drift or identity revocation (daemon_remote.rs:268-278,
\* daemon_replies.rs:34-43,58-87,159-174 invalidate_parked_replies / revoke_from_refusal).
IdentSetupRefusalDrift ==
    /\ (link = "up" \/ entry = "live")
    /\ identDrifted' = TRUE
    /\ IF link = "up"
          THEN IF Bug = "identRefusalDriftLive"
                  THEN UNCHANGED <<entry, link, identOwner, identRefresh, identCleared>>
                  ELSE /\ entry' = "absent"
                       /\ link' = "down"
                       /\ identOwner' = "none"
                       /\ identRefresh' = "idle"
                       /\ identCleared' = (identCleared \/ entry = "live")
          ELSE /\ entry' = "absent"
               /\ identOwner' = "none"
               /\ identRefresh' = "idle"
               /\ identCleared' = TRUE
               /\ UNCHANGED link
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect, identLink>>

IdentNext ==
    \/ IdentReconnectOther
    \/ IdentStartRefresh
    \/ IdentRefreshOk
    \/ IdentRefreshDriftLive
    \/ IdentRefreshDriftParked
    \/ IdentBusySetupDrift
    \/ IdentSetupRefusalDrift

Next ==
    \/ Send
    \/ ReserveReply
    \/ SettleReplyAdmitted
    \/ SettleReplyRefused
    \/ SettleReplyUnknown
    \/ RetryUncertainAdmitted
    \/ AuthorizeUpdate
    \/ \E o \in {"admitted", "refused", "unknown"}: SettleUpdate(o)
    \/ OldUpdateDelivered
    \/ Disconnect
    \/ ReconnectSame
    \/ IdentNext

Spec == Init /\ [][Next]_vars

AllowanceBound == Spent <= MaxUpdates
AtMostOnceReply == admitted <= 1
NoLeakOnRefusedReply == ~replyLost
UnknownClosesSlot == slot # "uncertain"
WindowSurvivesReconnect == (reconnect /\ had /\ ~identCleared) => entry = "live"
ChargedUpdatesWereDelivered == updates <= sent

\* A live entry in the active link's reply table always belongs to the link's
\* authenticated identity, so identity B can never reserve or admit answers
\* against a window granted to identity A.
IdentWindowBoundToOwner == (link = "up" /\ entry = "live") => identOwner = identLink

\* Observing identity drift on a live link revokes the link immediately.
IdentDriftRevokesLiveLink == identDrifted => link = "down"

\* Observing identity drift while disconnected drops any parked reply windows.
IdentDriftDropsParked == (identDrifted /\ link = "down") => entry = "absent"

\* Once discarded due to identity drift or a different-identity reconnect, the
\* tracked window never returns (even if the original identity later reconnects).
IdentClearedStaysAbsent == identCleared => entry = "absent"

=============================================================================
