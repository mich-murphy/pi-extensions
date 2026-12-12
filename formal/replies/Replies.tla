----------------------------- MODULE Replies -----------------------------
(***************************************************************************)
(* One tracked entry of the reply-grant table in                            *)
(* packages/pi-peers/gateway/src/replies.rs, plus the daemon keeping or      *)
(* dropping that table across a disconnect and a reconnect of the same node. *)
(* Bug = "none" is the current code. Each other value replays the pre-fix    *)
(* behaviour of one historical bug:                                         *)
(*   spendBeforeAdmission  #476  a refused reply still spends the slot      *)
(*   retryAfterUnknown     #495  an unknown outcome leaves the slot open    *)
(*   chargeRefusedUpdate   #503  an update is charged when authorized       *)
(*   dropOnDisconnect      #518  disconnect drops the reply table           *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxUpdates, Bug

VARIABLES entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect

vars == <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>

Spent == updates + pending

TypeOK ==
    /\ entry \in {"absent", "live"}
    /\ slot \in {"open", "pending", "uncertain", "closed"}
    /\ link \in {"up", "down"}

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

Live == entry = "live" /\ link = "up"

Send ==
    /\ link = "up"
    /\ entry = "absent"
    /\ entry' = "live"
    /\ had' = TRUE
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, replyLost, reconnect>>

ReserveReply ==
    /\ Live
    /\ slot \in {"open", "uncertain"}
    /\ slot' = "pending"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect>>

SettleReplyAdmitted ==
    /\ slot = "pending"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect>>

SettleReplyRefused ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "spendBeforeAdmission" THEN "closed" ELSE "open"
    /\ replyLost' = IF Bug = "spendBeforeAdmission" THEN TRUE ELSE replyLost
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, reconnect>>

SettleReplyUnknown ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "retryAfterUnknown" THEN "uncertain" ELSE "closed"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect>>

RetryUncertainAdmitted ==
    /\ Live
    /\ slot = "uncertain"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect>>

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
    /\ UNCHANGED <<entry, slot, sent, admitted, link, had, replyLost, reconnect>>

SettleUpdate(outcome) ==
    /\ Bug # "chargeRefusedUpdate"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ updates' = IF outcome = "refused" THEN updates ELSE updates + 1
    /\ sent' = IF outcome = "refused" THEN sent ELSE sent + 1
    /\ UNCHANGED <<entry, slot, admitted, link, had, replyLost, reconnect>>

OldUpdateDelivered ==
    /\ Bug = "chargeRefusedUpdate"
    /\ Live
    /\ sent' = sent + 1
    /\ UNCHANGED <<entry, slot, updates, pending, admitted, link, had, replyLost, reconnect>>

Disconnect ==
    /\ link = "up"
    /\ link' = "down"
    /\ entry' = IF Bug = "dropOnDisconnect" THEN "absent" ELSE entry
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect>>

ReconnectSame ==
    /\ link = "down"
    /\ link' = "up"
    /\ reconnect' = TRUE
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, had, replyLost>>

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

Spec == Init /\ [][Next]_vars

AllowanceBound == Spent <= MaxUpdates
AtMostOnceReply == admitted <= 1
NoLeakOnRefusedReply == ~replyLost
UnknownClosesSlot == slot # "uncertain"
WindowSurvivesReconnect == (reconnect /\ had) => entry = "live"
ChargedUpdatesWereDelivered == updates <= sent

=============================================================================
