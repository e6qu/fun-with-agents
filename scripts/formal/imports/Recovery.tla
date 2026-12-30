---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* After the first file the host may send only a prefix of the second.
\* It can try publication before the suffix has arrived.
\* peer 1/2 records an edit before/after the first finish. A second fork
\* at depth two blocks retaining the new snapshot. One retry per finish.
Initial == [partial |-> 0, pending |-> 0, writes |-> 0, peer |-> 0, blocked |-> 0, request |-> 0, attempts |-> 0,
            draft |-> 1, copied |-> 0, first |-> 0, last |-> 0, other |-> 0,
            receipt |-> 0, pins |-> 0, returned |-> 0]
Copy(x) == [x EXCEPT !.writes = @ + 1, !.copied = @ + 1]
Prefix(x) == [x EXCEPT !.partial = 1, !.pending = 1, !.copied = @ + 1]
Complete(x) == [x EXCEPT !.partial = 0, !.pending = 0, !.writes = @ + 1]
Edit(x) == [x EXCEPT !.peer = 1 + x.attempts, !.other = 1]
Block(x) == [x EXCEPT !.blocked = 1]
Finish(x, op) ==
  LET y == [x EXCEPT !.request = op, !.attempts = 1, !.draft = 0, !.copied = 0, !.pending = 0]
  IN IF op = 1 \/ x.pending = 1 \/ x.other = 1 \/ x.blocked = 1 THEN y
     ELSE [y EXCEPT !.first = 1, !.last = 1, !.receipt = 1, !.pins = @ + 1, !.returned = 1]
Retry(x) == [x EXCEPT !.attempts = 2, !.returned = x.receipt]

Done(x) == x.attempts = 2
Steps(x) ==
  CASE Done(x) -> {}
    [] x.attempts = 1 -> {Retry(x)} \cup
         (IF x.partial = 0 /\ x.request = 2 /\ x.peer = 0 /\ x.blocked = 0 THEN {Edit(x)} ELSE {})
    [] x.partial = 1 -> {Complete(x), Finish(x, 1), Finish(x, 2)}
    [] x.blocked = 1 -> {Finish(x, 2)}
    [] x.peer = 1 -> {Finish(x, IF x.writes = 2 THEN 2 ELSE 1)}
    [] x.writes = 0 -> {Copy(x), Finish(x, 1)}
    [] x.writes = 1 -> {Copy(x), Prefix(x), Edit(x), Finish(x, 1)}
    [] OTHER -> {Edit(x), Block(x), Finish(x, 1), Finish(x, 2)}
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
