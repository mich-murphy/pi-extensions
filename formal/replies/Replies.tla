----------------------------- MODULE Replies -----------------------------
(***************************************************************************)
(* One tracked entry of the reply-grant table in                            *)
(* packages/pi-peers/gateway/src/replies.rs, plus the daemon keeping or      *)
(* dropping that table across a disconnect and a reconnect of the same node, *)
(* and Tailscale capability/whois revocation of active and parked tables.    *)
(* Bug = "none" is the current code. Each other value replays the pre-fix    *)
(* behaviour of one historical bug:                                         *)
(*   spendBeforeAdmission     #476  a refused reply still spends the slot   *)
(*   retryAfterUnknown        #495  an unknown outcome leaves the slot open *)
(*   chargeRefusedUpdate      #503  an update is charged when authorized    *)
(*   dropOnDisconnect         #518  disconnect drops the reply table        *)
(*   revokeSkipParkedRefresh  #518  late refresh skips parked table revoke  *)
(*   revokeSkipSetupRefusal   #518  setup refusal skips active link revoke  *)
(*                                                                          *)
(* Abstractions for the revoke slice:                                       *)
(*   - RevokeFailureLimit = 2 matches REFRESH_FAILURES = 2                  *)
(*     (daemon_replies.rs:14) exactly.                                      *)
(*   - The 15 s periodic refresh timer (REFRESH_EVERY, daemon_remote.rs:28) *)
(*     is abstracted as nondeterministic RevokeStartRefresh while linked    *)
(*     with no refresh already running (remote.refresh.running,             *)
(*     daemon_remote.rs:511-515).                                           *)
(*   - Tailscale app capability github.com/mich-murphy/cap/pi-peers         *)
(*     (caps.rs:15) is abstracted to three states for the tracked scope:    *)
(*       "reply": reply verb granted on this scope                          *)
(*       "other": reply lost on this scope, link kept up (another cap       *)
(*                remains, or connector with empty caps; caps_changed)      *)
(*       "none":  link down / revoked                                       *)
(*   - Identity drift is out of scope (handled by another slice).           *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxUpdates, Bug, RevokeFailureLimit

VARIABLES entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
          RevokeCaps, RevokeFailures, RevokeRefresh, RevokeDiscarded

RevokeVars == <<RevokeCaps, RevokeFailures, RevokeRefresh, RevokeDiscarded>>

vars == <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect, RevokeVars>>

Spent == updates + pending

TypeOK ==
    /\ entry \in {"absent", "live"}
    /\ slot \in {"open", "pending", "uncertain", "closed"}
    /\ link \in {"up", "down"}

RevokeInit ==
    /\ RevokeCaps = "reply"
    /\ RevokeFailures = 0
    /\ RevokeRefresh = "idle"
    /\ RevokeDiscarded = FALSE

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
    /\ RevokeInit

(* daemon_remote.rs:103-127 remote_admits requires Verb::Reply on the scope *)
Live == entry = "live" /\ link = "up" /\ RevokeCaps = "reply"

(* daemon.rs:580-585 disconnect -> daemon_replies.rs:146-156 park_reply_windows:
   when a non-empty table is parked, ParkedReplies retains origin (so an in-flight
   refresh can still revoke it) and refresh_failures. *)
RevokeOnDisconnect ==
    /\ RevokeCaps' = "none"
    /\ RevokeRefresh' = IF entry' = "live" /\ RevokeRefresh = "active"
                        THEN "parked" ELSE "idle"
    /\ RevokeFailures' = IF entry' = "live" THEN RevokeFailures ELSE 0
    /\ UNCHANGED RevokeDiscarded

(* daemon_remote.rs:304-379 activate -> daemon_replies.rs:128-143 take_reply_windows:
   fresh whois succeeded in accept/connect, Refresh::new resets failures = 0, and any
   stale refresh from the previous ConnectionId can no longer match clients or parked. *)
RevokeOnReconnect ==
    /\ RevokeCaps' = "reply"
    /\ RevokeFailures' = 0
    /\ RevokeRefresh' = "idle"
    /\ UNCHANGED RevokeDiscarded

(* daemon_replies.rs:245-255 revoke + replies.rs:139-141 clear + daemon.rs:549-593
   disconnect (via cleanup(), daemon.rs:278): clears the reply table before
   park_reply_windows runs, drops in-flight forwards, and closes the link. *)
RevokeClearActive ==
    /\ link' = "down"
    /\ entry' = "absent"
    /\ slot' = "open"
    /\ pending' = 0
    /\ RevokeCaps' = "none"
    /\ RevokeFailures' = 0
    /\ RevokeRefresh' = "idle"
    /\ RevokeDiscarded' = IF entry = "live" THEN TRUE ELSE RevokeDiscarded
    /\ UNCHANGED <<updates, sent, admitted, had, replyLost, reconnect>>

(* daemon_replies.rs:211-234 refresh_parked_replies / 159-167 invalidate_parked_replies:
   discards parked_replies so a later reconnect cannot restore the table. *)
RevokeClearParked ==
    /\ entry' = "absent"
    /\ slot' = "open"
    /\ pending' = 0
    /\ RevokeCaps' = "none"
    /\ RevokeFailures' = 0
    /\ RevokeRefresh' = "idle"
    /\ RevokeDiscarded' = IF entry = "live" THEN TRUE ELSE RevokeDiscarded
    /\ UNCHANGED <<updates, sent, admitted, link, had, replyLost, reconnect>>

Send ==
    /\ link = "up"
    /\ entry = "absent"
    /\ ~RevokeDiscarded
    /\ entry' = "live"
    /\ had' = TRUE
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, replyLost, reconnect, RevokeVars>>

ReserveReply ==
    /\ Live
    /\ slot \in {"open", "uncertain"}
    /\ slot' = "pending"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect, RevokeVars>>

SettleReplyAdmitted ==
    /\ slot = "pending"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect, RevokeVars>>

SettleReplyRefused ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "spendBeforeAdmission" THEN "closed" ELSE "open"
    /\ replyLost' = IF Bug = "spendBeforeAdmission" THEN TRUE ELSE replyLost
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, reconnect, RevokeVars>>

SettleReplyUnknown ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "retryAfterUnknown" THEN "uncertain" ELSE "closed"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect, RevokeVars>>

RetryUncertainAdmitted ==
    /\ Live
    /\ slot = "uncertain"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect, RevokeVars>>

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
    /\ UNCHANGED <<entry, slot, sent, admitted, link, had, replyLost, reconnect, RevokeVars>>

SettleUpdate(outcome) ==
    /\ Bug # "chargeRefusedUpdate"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ updates' = IF outcome = "refused" THEN updates ELSE updates + 1
    /\ sent' = IF outcome = "refused" THEN sent ELSE sent + 1
    /\ UNCHANGED <<entry, slot, admitted, link, had, replyLost, reconnect, RevokeVars>>

OldUpdateDelivered ==
    /\ Bug = "chargeRefusedUpdate"
    /\ Live
    /\ sent' = sent + 1
    /\ UNCHANGED <<entry, slot, updates, pending, admitted, link, had, replyLost, reconnect, RevokeVars>>

Disconnect ==
    /\ link = "up"
    /\ link' = "down"
    /\ entry' = IF Bug = "dropOnDisconnect" THEN "absent" ELSE entry
    /\ RevokeOnDisconnect
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect>>

ReconnectSame ==
    /\ link = "down"
    /\ link' = "up"
    /\ reconnect' = TRUE
    /\ RevokeOnReconnect
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, had, replyLost>>

(* daemon_remote.rs:504-529 refresh_due: spawns at most one whois task per active link. *)
RevokeStartRefresh ==
    /\ link = "up"
    /\ RevokeRefresh = "idle"
    /\ RevokeRefresh' = "active"
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   RevokeCaps, RevokeFailures, RevokeDiscarded>>

(* daemon_remote.rs:534-568 refreshed + daemon_replies.rs:108-112 RefreshIdentity::revocation:
   Ok(peer) with non-empty caps (or connector with empty caps) resets failures = 0 and updates
   remote.peer.caps (caps_changed); losing reply denies answers without clearing the table. *)
RevokeRefreshOk(cap) ==
    /\ link = "up"
    /\ RevokeRefresh = "active"
    /\ RevokeCaps' = cap
    /\ RevokeFailures' = 0
    /\ RevokeRefresh' = "idle"
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   RevokeDiscarded>>

(* daemon_remote.rs:552-557 refreshed + daemon_replies.rs:111,113 RefreshIdentity::revocation:
   empty caps on a listener ("no-caps") or Failure::NotFound / Failure::Refused(_) revokes. *)
RevokeRefreshHard ==
    /\ link = "up"
    /\ RevokeRefresh = "active"
    /\ RevokeClearActive

(* daemon_replies.rs:114-121 RefreshIdentity::revocation:
   transient whois failures (Missing, NotRunning, Error) increment failures and revoke
   with "refresh-failed" once failures >= REFRESH_FAILURES (2). *)
RevokeRefreshTransientFail ==
    /\ link = "up"
    /\ RevokeRefresh = "active"
    /\ IF RevokeFailures + 1 >= RevokeFailureLimit
          THEN RevokeClearActive
          ELSE /\ RevokeFailures' = RevokeFailures + 1
               /\ RevokeRefresh' = "idle"
               /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had,
                              replyLost, reconnect, RevokeCaps, RevokeDiscarded>>

(* daemon_remote.rs:541 -> daemon_replies.rs:211-234 refresh_parked_replies:
   late Ok(peer) with valid caps (or connector with empty caps) resets parked refresh_failures. *)
RevokeParkedRefreshOk ==
    /\ link = "down"
    /\ RevokeRefresh = "parked"
    /\ RevokeRefresh' = "idle"
    /\ RevokeFailures' = IF Bug = "revokeSkipParkedRefresh" THEN RevokeFailures ELSE 0
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   RevokeCaps, RevokeDiscarded>>

(* daemon_remote.rs:541 -> daemon_replies.rs:211-234 refresh_parked_replies:
   late refresh observing empty caps (listener) or NotFound/Refused revokes the parked table.
   Pre-1dd7bfa (#518), refreshed() returned early when the link had already disconnected. *)
RevokeParkedRefreshHard ==
    /\ link = "down"
    /\ RevokeRefresh = "parked"
    /\ IF Bug = "revokeSkipParkedRefresh"
          THEN /\ RevokeRefresh' = "idle"
               /\ RevokeDiscarded' = IF entry = "live" THEN TRUE ELSE RevokeDiscarded
               /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had,
                              replyLost, reconnect, RevokeCaps, RevokeFailures>>
          ELSE RevokeClearParked

(* daemon_remote.rs:541 -> daemon_replies.rs:211-234 refresh_parked_replies:
   late transient whois failure increments parked.refresh_failures and revokes at
   REFRESH_FAILURES (e.g. 1 failure while linked + 1 late failure while parked). *)
RevokeParkedRefreshTransientFail ==
    /\ link = "down"
    /\ RevokeRefresh = "parked"
    /\ IF RevokeFailures + 1 >= RevokeFailureLimit
          THEN IF Bug = "revokeSkipParkedRefresh"
                  THEN /\ RevokeRefresh' = "idle"
                       /\ RevokeDiscarded' = IF entry = "live" THEN TRUE ELSE RevokeDiscarded
                       /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had,
                                      replyLost, reconnect, RevokeCaps, RevokeFailures>>
                  ELSE RevokeClearParked
          ELSE /\ RevokeRefresh' = "idle"
               /\ RevokeFailures' = IF Bug = "revokeSkipParkedRefresh"
                                    THEN RevokeFailures ELSE RevokeFailures + 1
               /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had,
                              replyLost, reconnect, RevokeCaps, RevokeDiscarded>>

(* daemon_remote.rs:268-270 link_step(Step::Refused) ->
   daemon_replies.rs:159-167 invalidate_parked_replies & 170-208 revoke_from_refusal /
   revoke_from_setup: setup refusal carrying a revocation failure (NotFound or
   Refused("address"|"caps-bounds"|"expired"|"name"|"no-caps"|"self")) revokes either
   the parked table or the active link. Pre-1dd7bfa (#518), link_step skipped
   revoke_from_refusal on an active link. *)
RevokeSetupRefusal ==
    \/ /\ link = "down"
       /\ entry = "live"
       /\ RevokeClearParked
    \/ /\ link = "up"
       /\ IF Bug = "revokeSkipSetupRefusal"
             THEN /\ RevokeDiscarded' = IF entry = "live" THEN TRUE ELSE RevokeDiscarded
                  /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had,
                                 replyLost, reconnect, RevokeCaps, RevokeFailures, RevokeRefresh>>
             ELSE RevokeClearActive

RevokeNext ==
    \/ RevokeStartRefresh
    \/ \E c \in {"reply", "other"}: RevokeRefreshOk(c)
    \/ RevokeRefreshHard
    \/ RevokeRefreshTransientFail
    \/ RevokeParkedRefreshOk
    \/ RevokeParkedRefreshHard
    \/ RevokeParkedRefreshTransientFail
    \/ RevokeSetupRefusal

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
    \/ RevokeNext

Spec == Init /\ [][Next]_vars

AllowanceBound == Spent <= MaxUpdates
AtMostOnceReply == admitted <= 1
NoLeakOnRefusedReply == ~replyLost
UnknownClosesSlot == slot # "uncertain"
WindowSurvivesReconnect == (reconnect /\ had /\ ~RevokeDiscarded) => entry = "live"
ChargedUpdatesWereDelivered == updates <= sent

RevokeTypeOK ==
    /\ RevokeCaps \in {"reply", "other", "none"}
    /\ RevokeFailures \in 0..(RevokeFailureLimit - 1)
    /\ RevokeRefresh \in {"idle", "active", "parked"}
    /\ RevokeDiscarded \in BOOLEAN

RevokeFailuresBounded == RevokeFailures < RevokeFailureLimit
RevokeTableEmpty == RevokeDiscarded => entry = "absent"
RevokeCannotAdmit == RevokeDiscarded => (~Live /\ slot # "pending" /\ pending = 0)
RevokeNotRestored == (RevokeDiscarded /\ reconnect) => entry = "absent"

=============================================================================
