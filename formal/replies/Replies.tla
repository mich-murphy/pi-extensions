----------------------------- MODULE Replies -----------------------------
(***************************************************************************)
(* One tracked entry of the reply-grant table in                            *)
(* packages/pi-peers/gateway/src/replies.rs, plus the daemon keeping or      *)
(* dropping that table across a disconnect and a reconnect of the same node. *)
(* Bug = "none" is the current code. Each other value replays the pre-fix    *)
(* behaviour of one historical bug, or a labelled MUTATION where no past     *)
(* bug existed on main:                                                      *)
(*   spendBeforeAdmission           #476      a refused reply still spends the slot *)
(*   retryAfterUnknown              #495      an unknown outcome leaves the slot open *)
(*   chargeRefusedUpdate            #503      an update is charged when authorized *)
(*   dropOnDisconnect               #518      disconnect drops the reply table *)
(*   expiryParkWithoutPrune       #518      disconnect parks expired entries without pruning (219883a, fixed in 1dd7bfa/289893c -> 0b39883) *)
(*   expiryMutationAtDeadline     MUTATION  authorize_answer uses > instead of >= at replies.rs:213 *)
(*   expiryMutationResendExtends  MUTATION  sent resets first_sent on resend at replies.rs:167-170 *)
(*                                                                           *)
(* Abstractions for expiry:                                                  *)
(*   - ExpiryWindow (2 in Replies.cfg) stands in for remote.replyWindowSeconds *)
(*     (default 7200s, range 60..=86400s; remote.rs:24-29,101,105-107).      *)
(*   - ExpiryNow \in 0..ExpiryMaxTime (ExpiryMaxTime = 3) abstracts monotonic *)
(*     tokio::time::Instant ticks to keep the state space finite.            *)
(*   - Tracks a single send window (one message's first send through expiry); *)
(*     sending the same key again after expiry creates a fresh entry in      *)
(*     replies.rs:167-187 rather than extending the expired window.          *)
(*   - Forward-budget expiry (daemon.rs:324-329 deadline <= now -> retire as *)
(*     AnswerOutcome::Unknown; #476 transport.rs:199-207 start_by drop)      *)
(*     surfaces in the reply table through SettleReplyUnknown / SettleUpdate *)
(*     with outcome "unknown".                                               *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxUpdates, Bug, ExpiryWindow, ExpiryMaxTime

VARIABLES entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect
VARIABLES ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, ExpiryParkedExpired

ExpiryVars == <<ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, ExpiryParkedExpired>>
vars == <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect, ExpiryVars>>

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

ExpiryInit ==
    /\ ExpiryNow = 0
    /\ ExpiryFirstSent = 0
    /\ ExpiryDeadline = 0
    /\ ExpiryLateAuth = FALSE
    /\ ExpiryParkedExpired = FALSE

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

Live == entry = "live" /\ link = "up"

\* replies.rs:156-188: first send creates the entry with first_sent = now
\* and deadline = first_sent + window.
Send ==
    /\ link = "up"
    /\ ~had
    /\ entry = "absent"
    /\ entry' = "live"
    /\ had' = TRUE
    /\ ExpiryFirstSent' = ExpiryNow
    /\ ExpiryDeadline' = ExpiryNow + ExpiryWindow
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, replyLost, reconnect,
                   ExpiryNow, ExpiryLateAuth, ExpiryParkedExpired>>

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
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryParkedExpired>>

\* replies.rs:255-280 (settle_answer): an already-authorized in-flight forward may
\* still settle after the reply window closes (within its own forward deadline,
\* daemon_forward.rs:227-258), or be a no-op if the entry was already pruned.
SettleReplyAdmitted ==
    /\ slot = "pending"
    /\ slot' = "closed"
    /\ admitted' = admitted + 1
    /\ UNCHANGED <<entry, updates, pending, sent, link, had, replyLost, reconnect, ExpiryVars>>

SettleReplyRefused ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "spendBeforeAdmission" THEN "closed" ELSE "open"
    /\ replyLost' = IF Bug = "spendBeforeAdmission" THEN TRUE ELSE replyLost
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, reconnect, ExpiryVars>>

SettleReplyUnknown ==
    /\ slot = "pending"
    /\ slot' = IF Bug = "retryAfterUnknown" THEN "uncertain" ELSE "closed"
    /\ UNCHANGED <<entry, updates, pending, sent, admitted, link, had, replyLost, reconnect, ExpiryVars>>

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
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryParkedExpired>>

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
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryParkedExpired>>

SettleUpdate(outcome) ==
    /\ Bug # "chargeRefusedUpdate"
    /\ pending > 0
    /\ pending' = pending - 1
    /\ updates' = IF outcome = "refused" THEN updates ELSE updates + 1
    /\ sent' = IF outcome = "refused" THEN sent ELSE sent + 1
    /\ UNCHANGED <<entry, slot, admitted, link, had, replyLost, reconnect, ExpiryVars>>

OldUpdateDelivered ==
    /\ Bug = "chargeRefusedUpdate"
    /\ Live
    /\ sent' = sent + 1
    /\ UNCHANGED <<entry, slot, updates, pending, admitted, link, had, replyLost, reconnect, ExpiryVars>>

\* daemon.rs:549-585 & daemon_replies.rs:146-156: disconnect calls
\* remote.replies.prune(Instant::now()) before park_reply_windows, dropping
\* already-expired entries so only unexpired windows are parked.
\* Pre-fix PR #518 commit 219883a (Bug = "expiryParkWithoutPrune") parked
\* remote.replies without pruning expired entries first.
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
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, had, replyLost, reconnect,
                   ExpiryNow, ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth>>

\* daemon_replies.rs:128-143 (take_reply_windows): restores parked.table with its
\* original first_sent (does not reset the window or prune on reconnect; an entry
\* that expired while parked is dropped on the next authorize_answer or prune).
ReconnectSame ==
    /\ link = "down"
    /\ link' = "up"
    /\ reconnect' = TRUE
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, had, replyLost, ExpiryVars>>

\* Abstract monotonic clock tick (tokio::time::Instant). Fires whether link is up
\* or down, so parked reply windows keep aging while disconnected.
ExpiryTick ==
    /\ ExpiryNow < ExpiryMaxTime
    /\ ExpiryNow' = ExpiryNow + 1
    /\ UNCHANGED <<entry, slot, updates, pending, sent, admitted, link, had, replyLost, reconnect,
                   ExpiryFirstSent, ExpiryDeadline, ExpiryLateAuth, ExpiryParkedExpired>>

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
                   ExpiryNow, ExpiryFirstSent, ExpiryLateAuth, ExpiryParkedExpired>>

\* replies.rs:213-216 (authorize_answer -> Denied::Expired) & replies.rs:144-147 (prune):
\* an expired entry denies answers and is dropped from the table when found.
ExpiryDenyExpired ==
    /\ Live
    /\ ~ExpiryCanAuthorize
    /\ entry' = "absent"
    /\ UNCHANGED <<slot, updates, pending, sent, admitted, link, had, replyLost, reconnect, ExpiryVars>>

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

=============================================================================
