----------------------------- MODULE Recovery -----------------------------
EXTENDS Naturals
VARIABLE s

\* One actor, one model reply requesting one non-replayable workspace write.
\* Each action is one SQL commit or a port dispatch. Recover includes loss
\* of the old process, which can no longer dispatch or submit an answer.
\* ready counts volatile dispatch entries. sent is history, never a guard.
Initial == [reply |-> 1, calls |-> 0, running |-> 0, pending |-> 0, resumed |-> 0,
            ready |-> 0, sent |-> 0, answers |-> 0, results |-> 0, unknown |-> 0,
            elapsed |-> 0, timeouts |-> 0, failed |-> 0, offered |-> 0, late |-> 0]

Issue(x) == [x EXCEPT !.reply = @ - 1, !.calls = @ + 1, !.running = @ + 1, !.pending = @ + 1, !.ready = @ + 1]
Dispatch(x) == [x EXCEPT !.ready = @ - 1, !.sent = @ + 1]
Recover(x) == [x EXCEPT !.pending = @ - 1, !.resumed = @ + 1, !.ready = 0]
\* One port reply may be offered, even after expiry. Only the first
\* settlement consumes the outbox entry. Both messages use Next FIFO.
Answer(x) == [x EXCEPT !.pending = @ - 1, !.answers = @ + 1, !.offered = @ + 1]
Expire(x) == [x EXCEPT !.pending = @ - 1, !.elapsed = @ + 1, !.timeouts = @ + 1]
HandleTimeout(x) == [x EXCEPT !.timeouts = @ - 1, !.failed = @ + 1, !.running = @ - 1, !.unknown = @ + 1]
LateReply(x) == [x EXCEPT !.answers = @ + 1, !.offered = @ + 1]
RecordLate(x) == [x EXCEPT !.answers = @ - 1, !.late = @ + 1]
Complete(x) == [x EXCEPT !.answers = @ - 1, !.running = @ - 1, !.results = @ + 1]
ReportUnknown(x) == [x EXCEPT !.resumed = @ - 1, !.running = @ - 1, !.unknown = @ + 1]

Done(x) == x.results + x.unknown = 1 /\ x.answers = 0
\* elapsed and offered are inputs from the timer and the workspace. Dequeue
\* routing uses the live slot, never a result, unknown, failed or late count.
Steps(x) ==
    (IF x.reply > 0 THEN {Issue(x)} ELSE {})
  \cup (IF x.pending > 0 THEN {Recover(x)} ELSE {})
  \cup (IF x.ready > 0 THEN {Dispatch(x)} ELSE {})
  \cup (IF x.pending > 0 /\ x.ready = 0 THEN {Answer(x), Expire(x)} ELSE {})
  \cup (IF x.timeouts > 0 THEN {HandleTimeout(x)} ELSE {})
  \cup (IF x.elapsed > 0 /\ x.offered = 0 THEN {LateReply(x)} ELSE {})
  \cup (IF x.answers > 0 /\ x.timeouts = 0
        THEN {IF x.running > 0 THEN Complete(x) ELSE RecordLate(x)} ELSE {})
  \cup (IF x.resumed > 0 THEN {ReportUnknown(x)} ELSE {})

Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)

====
