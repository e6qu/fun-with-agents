---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s
\* The checkout was empty. A peer can insert a file before publication.
\* op 1 creates two files. op 2 requires the second file to exist.
Initial == [peer |-> 0, op |-> 0, other |-> 0, first |-> 0, last |-> 0, runnable |-> 0, accepted |-> 0]
Edit(x) == [x EXCEPT !.peer = 1, !.other = 1]
Apply(x, op) ==
  LET y == [x EXCEPT !.op = op]
  IN IF x.other = 1 \/ op = 2 THEN y
     ELSE [y EXCEPT !.first = 1, !.last = 1, !.runnable = 1, !.accepted = 1]
Done(x) == x.op # 0
Steps(x) ==
  CASE Done(x) -> {}
    [] x.peer = 1 -> {Apply(x, 1)}
    [] OTHER -> {Edit(x), Apply(x, 1), Apply(x, 2)}
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
