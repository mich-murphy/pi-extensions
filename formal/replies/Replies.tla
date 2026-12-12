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
(*   capParkWithoutPrune   #518  disconnect parks expired entries (pre-289893c) *)
(*   capMutationOffByOne         MUTATION: > instead of >= at replies.rs:175 *)
(*   capMutationExcludeClosed    MUTATION: closed entries excluded from cap *)
(*   capMutationNoPruneOnFull    MUTATION: prune omitted before full refusal *)
(*   capMutationNoRollback       MUTATION: unsent omitted on queue failure  *)
(*                                                                          *)
(* Abstractions for the cap slice:                                          *)
(*   CapMaxEntries (3 in Replies.cfg) stands in for MAX_ENTRIES = 4096      *)
(*   (replies.rs:16). Other table entries are tracked abstractly as three   *)
(*   counts (capOpen, capClosed, capExpired) rather than a set of records.  *)
(*   Expiry of other entries is a discrete nondeterministic step            *)
(*   (CapExpireOther) rather than a real clock; tracked-entry expiry is     *)
(*   left to the separate expiry slice.                                     *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxUpdates, CapMaxEntries, Bug

VARIABLES entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect
VARIABLES capOpen, capClosed, capExpired, capParked, capFalseFull, capParkedStale

CapVars == <<capOpen, capClosed, capExpired, capParked, capFalseFull, capParkedStale>>

vars == <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect, CapVars>>

Spent == updates + pending

\* replies.rs:16 (MAX_ENTRIES = 4096), replies.rs:283-285 (len includes closed & unpruned expired)
CapTracked == IF entry = "live" THEN 1 ELSE 0
CapUnexpired == CapTracked + capOpen + capClosed
CapCount == CapUnexpired + capExpired
CapOpenUnexpired == (IF entry = "live" /\ slot # "closed" THEN 1 ELSE 0) + capOpen

\* replies.rs:172-177: prune runs when entries.len() >= MAX_ENTRIES, then re-checks >= MAX_ENTRIES
CapFullBeforePrune ==
    IF Bug = "capMutationExcludeClosed"
       THEN CapOpenUnexpired >= CapMaxEntries
       ELSE CapCount >= CapMaxEntries

CapCanInsertAfterPrune ==
    IF Bug = "capMutationOffByOne"
       THEN CapUnexpired <= CapMaxEntries
    ELSE IF Bug = "capMutationExcludeClosed"
       THEN CapOpenUnexpired < CapMaxEntries
    ELSE IF Bug = "capMutationNoPruneOnFull"
       THEN CapCount < CapMaxEntries
    ELSE CapUnexpired < CapMaxEntries

CapExpiredAfterSend ==
    IF Bug = "capMutationNoPruneOnFull"
       THEN capExpired
    ELSE IF CapFullBeforePrune
       THEN 0
    ELSE capExpired

TypeOK ==
    /\ entry \in {"absent", "live"}
    /\ slot \in {"open", "pending", "uncertain", "closed"}
    /\ link \in {"up", "down"}

CapTypeOK ==
    /\ capOpen \in 0..(CapMaxEntries + 1)
    /\ capClosed \in 0..CapMaxEntries
    /\ capExpired \in 0..CapMaxEntries
    /\ capParked \in 0..CapMaxEntries
    /\ capFalseFull \in BOOLEAN
    /\ capParkedStale \in BOOLEAN

CapInit ==
    /\ capOpen = 0
    /\ capClosed = 0
    /\ capExpired = 0
    /\ capParked = 0
    /\ capFalseFull = FALSE
    /\ capParkedStale = FALSE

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
    /\ CapInit

Live == entry = "live" /\ link = "up"

\* daemon_forward.rs:155-182, daemon_remote.rs:154-200, replies.rs:156-188:
\* a fresh send prunes if at cap and succeeds iff room remains; resends of a live
\* entry return Ok(false) without touching the cap (replies.rs:167-171).
Send ==
    /\ link = "up"
    /\ entry = "absent"
    /\ CapCanInsertAfterPrune
    /\ entry' = "live"
    /\ had' = TRUE
    /\ capExpired' = CapExpiredAfterSend
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, replyLost, reconnect>>
    /\ UNCHANGED <<capOpen, capClosed, capParked, capFalseFull, capParkedStale>>

ReserveReply ==
    /\ Live
    /\ slot \in {"open", "uncertain"}
    /\ slot' = "pending"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED CapVars

\* replies.rs:255-265: closing a reply keeps entry = "live" so it still counts against MAX_ENTRIES.
SettleReplyAdmitted ==
    /\ slot = "pending"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect>>
    /\ UNCHANGED CapVars

SettleReplyRefused ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "spendBeforeAdmission" THEN "closed" ELSE "open"
    /\ replyLost' = IF Bug = "spendBeforeAdmission" THEN TRUE ELSE replyLost
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, reconnect>>
    /\ UNCHANGED CapVars

SettleReplyUnknown ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "retryAfterUnknown" THEN "uncertain" ELSE "closed"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED CapVars

RetryUncertainAdmitted ==
    /\ Live
    /\ slot = "uncertain"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect>>
    /\ UNCHANGED CapVars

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
    /\ UNCHANGED CapVars

SettleUpdate(outcome) ==
    /\ Bug # "chargeRefusedUpdate"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ updates' = IF outcome = "refused" THEN updates ELSE updates + 1
    /\ sent' = IF outcome = "refused" THEN sent ELSE sent + 1
    /\ UNCHANGED <<entry, slot, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED CapVars

OldUpdateDelivered ==
    /\ Bug = "chargeRefusedUpdate"
    /\ Live
    /\ sent' = sent + 1
    /\ UNCHANGED <<entry, slot, updates, pending, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED CapVars

\* daemon.rs:549-585, daemon_replies.rs:146-156:
\* disconnect prunes expired entries (daemon.rs:556, fixed in 289893c / #518), then parks
\* remaining unexpired entries (or drops the table under pre-#518 Bug = "dropOnDisconnect").
Disconnect ==
    /\ link = "up"
    /\ link' = "down"
    /\ entry' = IF Bug = "dropOnDisconnect" THEN "absent" ELSE entry
    /\ capOpen' = IF Bug = "dropOnDisconnect" THEN 0 ELSE capOpen
    /\ capClosed' = IF Bug = "dropOnDisconnect" THEN 0 ELSE capClosed
    /\ capExpired' = IF Bug = "capParkWithoutPrune" THEN capExpired ELSE 0
    /\ capParked' = IF Bug = "dropOnDisconnect" THEN 0
                    ELSE IF Bug = "capParkWithoutPrune" THEN CapCount
                    ELSE CapUnexpired
    /\ capParkedStale' = IF Bug = "capParkWithoutPrune" /\ capExpired > 0
                         THEN TRUE ELSE capParkedStale
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect, capFalseFull>>

\* daemon_remote.rs:338, daemon_replies.rs:128-143:
\* take_reply_windows restores the parked table verbatim, preserving its entry count.
ReconnectSame ==
    /\ link = "down"
    /\ link' = "up"
    /\ reconnect' = TRUE
    /\ capParked' = 0
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, had, replyLost>>
    /\ UNCHANGED <<capOpen, capClosed, capExpired, capFalseFull, capParkedStale>>

\* daemon_forward.rs:155-182, daemon_remote.rs:201-214, replies.rs:191-201:
\* if queue_authorized fails after sent() created a new entry, unrecord_sent rolls it back.
CapSendTrackedQueueFail ==
    /\ link = "up"
    /\ entry = "absent"
    /\ CapCanInsertAfterPrune
    /\ entry' = IF Bug = "capMutationNoRollback" THEN "live" ELSE "absent"
    /\ capExpired' = CapExpiredAfterSend
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED <<capOpen, capClosed, capParked, capFalseFull, capParkedStale>>

\* replies.rs:156-188, daemon_remote.rs:154-200:
\* a new local send for another key prunes when at cap and inserts an open entry if room remains.
CapSendOther ==
    /\ link = "up"
    /\ CapCanInsertAfterPrune
    /\ capOpen' = capOpen + 1
    /\ capExpired' = CapExpiredAfterSend
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED <<capClosed, capParked, capFalseFull, capParkedStale>>

\* replies.rs:172-177, daemon_remote.rs:174-180,194-199:
\* a full table refuses new sends (emits reply_table_full, rejects overloaded/receipts)
\* without creating a grant or mutating live entries.
CapRefuseFull ==
    /\ link = "up"
    /\ ~CapCanInsertAfterPrune
    /\ capExpired' = CapExpiredAfterSend
    /\ capFalseFull' = IF CapUnexpired < CapMaxEntries THEN TRUE ELSE capFalseFull
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED <<capOpen, capClosed, capParked, capParkedStale>>

\* replies.rs:15,255-265: closing another entry keeps it in self.entries until it expires.
CapCloseOther ==
    /\ link = "up"
    /\ capOpen > 0
    /\ capOpen' = capOpen - 1
    /\ capClosed' = capClosed + 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED <<capExpired, capParked, capFalseFull, capParkedStale>>

\* replies.rs:144-147,282-285: minimal expiry for other entries (open or closed), online or parked.
\* Expired entries stay in self.entries until pruned on full send, authorize_answer, or disconnect.
CapExpireOther ==
    /\ (capOpen > 0 \/ capClosed > 0)
    /\ \/ /\ capOpen > 0
          /\ capOpen' = capOpen - 1
          /\ UNCHANGED capClosed
       \/ /\ capClosed > 0
          /\ capClosed' = capClosed - 1
          /\ UNCHANGED capOpen
    /\ capExpired' = capExpired + 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED <<capParked, capFalseFull, capParkedStale>>

\* replies.rs:213-216: authorize_answer removes an expired entry when probed.
CapPruneOneExpired ==
    /\ link = "up"
    /\ capExpired > 0
    /\ capExpired' = capExpired - 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect>>
    /\ UNCHANGED <<capOpen, capClosed, capParked, capFalseFull, capParkedStale>>

CapNext ==
    \/ CapSendTrackedQueueFail
    \/ CapSendOther
    \/ CapRefuseFull
    \/ CapCloseOther
    \/ CapExpireOther
    \/ CapPruneOneExpired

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
    \/ CapNext

Spec == Init /\ [][Next]_vars

AllowanceBound == Spent <= MaxUpdates
AtMostOnceReply == admitted <= 1
NoLeakOnRefusedReply == ~replyLost
UnknownClosesSlot == slot # "uncertain"
WindowSurvivesReconnect == (reconnect /\ had) => entry = "live"
ChargedUpdatesWereDelivered == updates <= sent

CapBound == CapCount <= CapMaxEntries
CapNoGrantWithoutSend == (entry = "live") => had
CapExpiredMakeRoom == ~capFalseFull
CapDisconnectPrunesExpired == ~capParkedStale
CapParkedCountMatches == (link = "down") => (CapCount = capParked)

=============================================================================
