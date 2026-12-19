----------------------------- MODULE Recovery -----------------------------
EXTENDS Naturals
VARIABLE s

\* One actor, one model reply requesting one non-replayable workspace write.
\* Each action is one SQL commit or a port dispatch. Recover includes loss
\* of the old process, which can no longer dispatch or submit an answer.
\* ready counts volatile dispatch entries. sent is history, never a guard.
Initial == [reply |-> 1, calls |-> 0, pending |-> 0, resumed |-> 0,
            ready |-> 0, sent |-> 0, answers |-> 0, results |-> 0, unknown |-> 0]

Issue(x) == [x EXCEPT !.reply = @ - 1, !.calls = @ + 1, !.pending = @ + 1, !.ready = @ + 1]
Dispatch(x) == [x EXCEPT !.ready = @ - 1, !.sent = @ + 1]
Recover(x) == [x EXCEPT !.pending = @ - 1, !.resumed = @ + 1, !.ready = 0]
Answer(x) == [x EXCEPT !.pending = @ - 1, !.answers = @ + 1]
Complete(x) == [x EXCEPT !.answers = @ - 1, !.results = @ + 1]
ReportUnknown(x) == [x EXCEPT !.resumed = @ - 1, !.unknown = @ + 1]

Done(x) == x.results + x.unknown = 1
Steps(x) ==
    (IF x.reply > 0 THEN {Issue(x)} ELSE {})
  \cup (IF x.pending > 0 THEN {Recover(x)} ELSE {})
  \cup (IF x.ready > 0 THEN {Dispatch(x)} ELSE {})
  \cup (IF x.pending > 0 /\ x.ready = 0 THEN {Answer(x)} ELSE {})
  \cup (IF x.answers > 0 THEN {Complete(x)} ELSE {})
  \cup (IF x.resumed > 0 THEN {ReportUnknown(x)} ELSE {})

Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)

\* Count durable obligations independently of how any action updates them.
Conservation ==
  /\ s.reply + s.calls = 1
  /\ s.calls = s.pending + s.resumed + s.answers + s.results + s.unknown
DispatchSafety ==
  /\ s.sent <= s.calls
  /\ s.answers + s.results <= s.sent

====
