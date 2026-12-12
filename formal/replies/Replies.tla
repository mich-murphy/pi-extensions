----------------------------- MODULE Replies -----------------------------
(***************************************************************************)
(* One tracked entry of the reply-grant table in                            *)
(* packages/pi-peers/gateway/src/replies.rs, plus the daemon keeping or      *)
(* dropping that table across a disconnect and a reconnect of the same node. *)
(* Bug = "none" is the current code. Each other value replays the pre-fix    *)
(* behaviour of one historical bug, or a labelled MUTATION where no past     *)
(* bug existed on main:                                                      *)
(*   spendBeforeAdmission         #476      a refused reply still spends the slot *)
(*   retryAfterUnknown            #495      an unknown outcome leaves the slot open *)
(*   chargeRefusedUpdate          #503      an update is charged when authorized *)
(*   dropOnDisconnect             #518      disconnect drops the reply table *)
(*   expiryParkWithoutPrune       #518      disconnect parks expired entries without pruning *)
(*                                          (same pre-fix commit 219883a as capParkWithoutPrune, *)
(*                                           fixed in 1dd7bfa/289893c -> 0b39883; checks ExpiryNoExpiredParked) *)
(*   expiryMutationAtDeadline     MUTATION  authorize_answer uses > instead of >= at replies.rs:213 *)
(*   expiryMutationResendExtends  MUTATION  sent resets first_sent on resend at replies.rs:167-170 *)
(*   capParkWithoutPrune          #518      disconnect parks expired entries without pruning *)
(*                                          (same pre-fix commit 219883a as expiryParkWithoutPrune, *)
(*                                           fixed in 1dd7bfa/289893c -> 0b39883; checks CapDisconnectPrunesExpired) *)
(*   capMutationOffByOne          MUTATION  > instead of >= at replies.rs:175 *)
(*   capMutationExcludeClosed     MUTATION  closed entries excluded from cap *)
(*   capMutationNoPruneOnFull     MUTATION  prune omitted before full refusal *)
(*   capMutationNoRollback        MUTATION  unsent omitted on queue failure *)
(*                                                                           *)
(* Abstractions for expiry:                                                  *)
(*   - ExpiryWindow (2 in Replies.cfg) stands in for remote.replyWindowSeconds *)
(*     (default 7200s, range 60..=86400s; remote.rs:24-29,101,105-107).      *)
(*   - ExpiryNow \in 0..ExpiryMaxTime abstracts monotonic tokio::time::Instant *)
(*     ticks to keep the state space finite.                                 *)
(*   - Tracks a single send window (one message's first send through expiry); *)
(*     sending the same key again after expiry creates a fresh entry in      *)
(*     replies.rs:167-187 rather than extending the expired window.          *)
(*   - Forward-budget expiry (daemon.rs:324-329 deadline <= now -> retire as *)
(*     AnswerOutcome::Unknown; #476 transport.rs:199-207 start_by drop)      *)
(*     surfaces in the reply table through SettleReplyUnknown / SettleUpdate *)
(*     with outcome "unknown".                                               *)
(*                                                                           *)
(* Abstractions for cap:                                                     *)
(*   - CapMaxEntries stands in for MAX_ENTRIES = 4096 (replies.rs:16).       *)
(*   - Other table entries are tracked abstractly as three counts (capOpen,  *)
(*     capClosed, capExpired) rather than a set of records.                  *)
(*   - Expiry of other entries is a discrete nondeterministic step           *)
(*     (CapExpireOther) rather than a real clock; tracked-entry expiry is    *)
(*     governed by ExpiryNow and ExpiryDeadline.                             *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxUpdates, Bug, ExpiryWindow, ExpiryMaxTime, CapMaxEntries

VARIABLES entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect
VARIABLES ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, ExpiryParkedExpired
VARIABLES capOpen, capClosed, capExpired, capParked, capFalseFull, capParkedStale

ExpiryVars == <<ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, ExpiryParkedExpired>>
CapVars == <<capOpen, capClosed, capExpired, capParked, capFalseFull, capParkedStale>>
vars == <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
          ExpiryVars, CapVars>>

Spent == updates + pending

\* replies.rs:146,168,213: entry is live on [first_sent, first_sent + window)
\* and expired once now >= first_sent + window.
ExpiryIsExpired == had /\ ExpiryNow >= ExpiryDeadline

\* replies.rs:213: authorize_answer denies with Denied::Expired when
\* now >= entry.first_sent + self.window.
\* MUTATION expiryMutationAtDeadline flips >= to >, admitting at exact deadline.
ExpiryCanAuthorize ==
    IF Bug = "expiryMutationAtDeadline"
       THEN ExpiryNow <= ExpiryDeadline
       ELSE ExpiryNow < ExpiryDeadline

\* replies.rs:16 (MAX_ENTRIES = 4096), replies.rs:283-285 (len includes closed & unpruned expired)
CapTracked == IF entry = "live" THEN 1 ELSE 0
CapTrackedUnexpired == IF entry = "live" /\ ~ExpiryIsExpired THEN 1 ELSE 0
CapUnexpired == CapTrackedUnexpired + capOpen + capClosed
CapCount == CapTracked + capOpen + capClosed + capExpired
CapOpenUnexpired == (IF entry = "live" /\ ~ExpiryIsExpired /\ slot # "closed" THEN 1 ELSE 0) + capOpen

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

CapEntryAfterPrune ==
    IF Bug = "capMutationNoPruneOnFull"
       THEN entry
    ELSE IF CapFullBeforePrune /\ entry = "live" /\ ExpiryIsExpired
       THEN "absent"
    ELSE entry

TypeOK ==
    /\ entry \in {"absent", "live"}
    /\ slot \in {"open", "pending", "uncertain", "closed"}
    /\ link \in {"up", "down"}

ExpiryTypeOK ==
    /\ ExpiryNow \in 0..ExpiryMaxTime
    /\ ExpiryFirstSent \in 0..ExpiryMaxTime
    /\ ExpiryDeadline \in 0..(ExpiryMaxTime + ExpiryWindow)
    /\ ExpiryLateAuth \in BOOLEAN
    /\ ExpiryParkedExpired \in BOOLEAN

CapTypeOK ==
    /\ capOpen \in 0..(CapMaxEntries + 1)
    /\ capClosed \in 0..CapMaxEntries
    /\ capExpired \in 0..CapMaxEntries
    /\ capParked \in 0..CapMaxEntries
    /\ capFalseFull \in BOOLEAN
    /\ capParkedStale \in BOOLEAN

ExpiryInit ==
    /\ ExpiryNow = 0
    /\ ExpiryFirstSent = 0
    /\ ExpiryDeadline = 0
    /\ ExpiryLateAuth = FALSE
    /\ ExpiryParkedExpired = FALSE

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
    /\ ExpiryInit
    /\ CapInit

Live == entry = "live" /\ link = "up"

\* daemon_forward.rs:155-182, daemon_remote.rs:154-200, replies.rs:156-188:
\* first send prunes if at cap, succeeds iff room remains, and creates the entry
\* with first_sent = now and deadline = first_sent + window.
Send ==
    /\ link = "up"
    /\ ~had
    /\ entry = "absent"
    /\ CapCanInsertAfterPrune
    /\ entry' = "live"
    /\ had' = TRUE
    /\ ExpiryFirstSent' = ExpiryNow
    /\ ExpiryDeadline' = ExpiryNow + ExpiryWindow
    /\ capExpired' = CapExpiredAfterSend
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, replyLost, reconnect,
                   ExpiryNow, ExpiryLateAuth, ExpiryParkedExpired,
                   capOpen, capClosed, capParked, capFalseFull, capParkedStale>>

\* replies.rs:204-225,237-253 (authorize_answer + reserve_answer for Reply):
\* admission checks now < first_sent + window before reserving the reply slot.
ReserveReply ==
    /\ Live
    /\ ExpiryCanAuthorize
    /\ slot \in {"open", "uncertain"}
    /\ slot' = "pending"
    /\ ExpiryLateAuth' =
        IF ExpiryNow >= ExpiryFirstSent + ExpiryWindow
           THEN TRUE
           ELSE ExpiryLateAuth
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryParkedExpired, CapVars>>

\* replies.rs:255-280 (settle_answer): an already-authorized in-flight forward may
\* still settle after the reply window closes (within its own forward deadline,
\* daemon_forward.rs:227-258), or be a no-op if the entry was already pruned;
\* closing a reply keeps entry = "live" so it still counts against MAX_ENTRIES.
SettleReplyAdmitted ==
    /\ slot = "pending"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect,
                   ExpiryVars, CapVars>>

SettleReplyRefused ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "spendBeforeAdmission" THEN "closed" ELSE "open"
    /\ replyLost' = IF Bug = "spendBeforeAdmission" THEN TRUE ELSE replyLost
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, reconnect,
                   ExpiryVars, CapVars>>

SettleReplyUnknown ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "retryAfterUnknown" THEN "uncertain" ELSE "closed"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, CapVars>>

RetryUncertainAdmitted ==
    /\ Live
    /\ ExpiryCanAuthorize
    /\ slot = "uncertain"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ ExpiryLateAuth' =
        IF ExpiryNow >= ExpiryFirstSent + ExpiryWindow
           THEN TRUE
           ELSE ExpiryLateAuth
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect,
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryParkedExpired, CapVars>>

\* replies.rs:204-225,237-253 (authorize_answer + reserve_answer for Update):
\* admission checks now < first_sent + window before reserving an update slot.
AuthorizeUpdate ==
    /\ Live
    /\ ExpiryCanAuthorize
    /\ slot = "open"
    /\ IF Bug = "chargeRefusedUpdate"
          THEN /\ updates < MaxUpdates
               /\ updates' = updates + 1
               /\ UNCHANGED pending
          ELSE /\ Spent < MaxUpdates
               /\ pending' = pending + 1
               /\ UNCHANGED updates
    /\ ExpiryLateAuth' =
        IF ExpiryNow >= ExpiryFirstSent + ExpiryWindow
           THEN TRUE
           ELSE ExpiryLateAuth
    /\ UNCHANGED <<entry, slot, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryParkedExpired, CapVars>>

SettleUpdate(outcome) ==
    /\ Bug # "chargeRefusedUpdate"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ updates' = IF outcome = "refused" THEN updates ELSE updates + 1
    /\ sent' = IF outcome = "refused" THEN sent ELSE sent + 1
    /\ UNCHANGED <<entry, slot, admitted, link, had, replyLost, reconnect, ExpiryVars, CapVars>>

OldUpdateDelivered ==
    /\ Bug = "chargeRefusedUpdate"
    /\ Live
    /\ sent' = sent + 1
    /\ UNCHANGED <<entry, slot, updates, pending, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, CapVars>>

\* daemon.rs:549-585 & daemon_replies.rs:146-156: disconnect calls
\* remote.replies.prune(Instant::now()) before park_reply_windows, dropping
\* already-expired entries so only unexpired windows are parked (or drops the
\* table under pre-#518 Bug = "dropOnDisconnect").
\* Pre-fix PR #518 commit 219883a (expiryParkWithoutPrune / capParkWithoutPrune)
\* parked remote.replies without pruning expired entries first.
Disconnect ==
    /\ link = "up"
    /\ link' = "down"
    /\ entry' =
        IF Bug = "dropOnDisconnect" THEN "absent"
        ELSE IF entry = "live" /\ ExpiryIsExpired /\ Bug # "expiryParkWithoutPrune"
             THEN "absent"
             ELSE entry
    /\ ExpiryParkedExpired' =
        IF entry = "live" /\ ExpiryIsExpired /\ Bug = "expiryParkWithoutPrune"
           THEN TRUE
           ELSE ExpiryParkedExpired
    /\ capOpen' = IF Bug = "dropOnDisconnect" THEN 0 ELSE capOpen
    /\ capClosed' = IF Bug = "dropOnDisconnect" THEN 0 ELSE capClosed
    /\ capExpired' =
        IF Bug = "dropOnDisconnect" THEN 0
        ELSE IF Bug = "capParkWithoutPrune" THEN capExpired
        ELSE 0
    /\ capParked' = (IF entry' = "live" THEN 1 ELSE 0) + capOpen' + capClosed' + capExpired'
    /\ capParkedStale' =
        IF Bug = "capParkWithoutPrune" /\ capExpired > 0
           THEN TRUE
           ELSE capParkedStale
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect,
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, capFalseFull>>

\* daemon_remote.rs:338, daemon_replies.rs:128-143 (take_reply_windows):
\* restores parked.table verbatim with its original first_sent and entry count
\* (does not reset the window or prune on reconnect; an entry that expired while
\* parked is dropped on the next authorize_answer or prune).
ReconnectSame ==
    /\ link = "down"
    /\ link' = "up"
    /\ reconnect' = TRUE
    /\ capParked' = 0
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, had, replyLost,
                   ExpiryVars, capOpen, capClosed, capExpired, capFalseFull, capParkedStale>>

\* Abstract monotonic clock tick (tokio::time::Instant). Fires whether link is up
\* or down, so parked reply windows keep aging while disconnected.
ExpiryTick ==
    /\ ExpiryNow < ExpiryMaxTime
    /\ ExpiryNow' = ExpiryNow + 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, ExpiryParkedExpired, CapVars>>

\* replies.rs:167-171: resending the same message while unexpired returns Ok(false)
\* without extending first_sent or resetting updates/reply.
\* MUTATION expiryMutationResendExtends overwrites deadline with now + window.
ExpiryResend ==
    /\ Live
    /\ ExpiryNow < ExpiryDeadline
    /\ ExpiryDeadline' =
        IF Bug = "expiryMutationResendExtends"
           THEN ExpiryNow + ExpiryWindow
           ELSE ExpiryDeadline
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryNow, ExpiryFirstSent, ExpiryLateAuth, ExpiryParkedExpired, CapVars>>

\* replies.rs:213-216 (authorize_answer -> Denied::Expired) & replies.rs:144-147 (prune):
\* an expired entry denies answers and is dropped from the table when found.
ExpiryDenyExpired ==
    /\ Live
    /\ ~ExpiryCanAuthorize
    /\ entry' = "absent"
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, CapVars>>

\* daemon_forward.rs:155-182, daemon_remote.rs:201-214, replies.rs:191-201:
\* if queue_authorized fails after sent() created a new entry, unrecord_sent rolls it back.
CapSendTrackedQueueFail ==
    /\ link = "up"
    /\ ~had
    /\ entry = "absent"
    /\ CapCanInsertAfterPrune
    /\ entry' = IF Bug = "capMutationNoRollback" THEN "live" ELSE "absent"
    /\ ExpiryFirstSent' = IF Bug = "capMutationNoRollback" THEN ExpiryNow ELSE ExpiryFirstSent
    /\ ExpiryDeadline' = IF Bug = "capMutationNoRollback" THEN ExpiryNow + ExpiryWindow ELSE ExpiryDeadline
    /\ capExpired' = CapExpiredAfterSend
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryNow, ExpiryLateAuth, ExpiryParkedExpired,
                   capOpen, capClosed, capParked, capFalseFull, capParkedStale>>

\* replies.rs:156-188, daemon_remote.rs:154-200:
\* a new local send for another key prunes when at cap and inserts an open entry if room remains.
CapSendOther ==
    /\ link = "up"
    /\ CapCanInsertAfterPrune
    /\ entry' = CapEntryAfterPrune
    /\ capOpen' = capOpen + 1
    /\ capExpired' = CapExpiredAfterSend
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, capClosed, capParked, capFalseFull, capParkedStale>>

\* replies.rs:172-177, daemon_remote.rs:174-180,194-199:
\* a full table refuses new sends (emits reply_table_full, rejects overloaded/receipts)
\* without creating a grant or mutating live entries.
CapRefuseFull ==
    /\ link = "up"
    /\ ~CapCanInsertAfterPrune
    /\ entry' = CapEntryAfterPrune
    /\ capExpired' = CapExpiredAfterSend
    /\ capFalseFull' = IF CapUnexpired < CapMaxEntries THEN TRUE ELSE capFalseFull
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, capOpen, capClosed, capParked, capParkedStale>>

\* replies.rs:15,255-265: closing another entry keeps it in self.entries until it expires.
CapCloseOther ==
    /\ link = "up"
    /\ capOpen > 0
    /\ capOpen' = capOpen - 1
    /\ capClosed' = capClosed + 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, capExpired, capParked, capFalseFull, capParkedStale>>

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
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, capParked, capFalseFull, capParkedStale>>

\* replies.rs:213-216: authorize_answer removes an expired entry when probed.
CapPruneOneExpired ==
    /\ link = "up"
    /\ capExpired > 0
    /\ capExpired' = capExpired - 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryVars, capOpen, capClosed, capParked, capFalseFull, capParkedStale>>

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
    \/ ExpiryTick
    \/ ExpiryResend
    \/ ExpiryDenyExpired
    \/ CapNext

Spec == Init /\ [][Next]_vars

AllowanceBound == Spent <= MaxUpdates
AtMostOnceReply == admitted <= 1
NoLeakOnRefusedReply == ~replyLost
UnknownClosesSlot == slot # "uncertain"
WindowSurvivesReconnect == (reconnect /\ had /\ ~ExpiryIsExpired) => entry = "live"
ChargedUpdatesWereDelivered == updates <= sent
ExpiryNoAnswerAfterDeadline == ~ExpiryLateAuth
ExpiryDeadlineStable == had => ExpiryDeadline = ExpiryFirstSent + ExpiryWindow
ExpiryNoExpiredParked == ~ExpiryParkedExpired

CapBound == CapCount <= CapMaxEntries
CapNoGrantWithoutSend == (entry = "live") => had
CapExpiredMakeRoom == ~capFalseFull
CapDisconnectPrunesExpired == ~capParkedStale
CapParkedCountMatches == (link = "down") => (CapCount = capParked)

=============================================================================
