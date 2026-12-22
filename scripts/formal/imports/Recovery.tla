---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* One private fork exists. Inputs count completed writes, one peer edit,
\* and a finish request (1 discard, 2 publish). All other fields describe
\* rows visible after killing the writer and reopening its database.
Initial == [writes |-> 0, peer |-> 0, request |-> 0, draft |-> 1,
            first |-> 0, last |-> 0, other |-> 0, receipt |-> 0, pins |-> 0]
Copy(x) == [x EXCEPT !.writes = @ + 1]
Edit(x) == [x EXCEPT !.peer = 1, !.other = 1]
Finish(x, op) ==
  LET y == [x EXCEPT !.request = op, !.draft = 0]
  IN IF op = 1 \/ x.other = 1 THEN y
     ELSE [y EXCEPT !.first = 1, !.last = 1, !.receipt = 1, !.pins = @ + 1]

Done(x) == x.request # 0
Steps(x) ==
  CASE Done(x) -> {}
    [] x.writes = 0 -> {Copy(x)}
    [] x.writes = 1 -> {Copy(x), Finish(x, 1)}
    [] x.peer = 0 -> {Edit(x), Finish(x, 1), Finish(x, 2)}
    [] OTHER -> {Finish(x, 2)}
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
