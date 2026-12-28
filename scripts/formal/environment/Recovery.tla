---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s
\* The checkout was empty. A peer can insert a file before publication.
\* op 1 creates two files. op 2 requires the second file to exist.
\* op 3 kills the uploader before the last piece, 4 kills the commit.
\* op 5 reopens the store without retrying a native command.
Initial == [staged |-> 0, peer |-> 0, op |-> 0, other |-> 0, first |-> 0, last |-> 0, runnable |-> 0, accepted |-> 0]
Edit(x) == [x EXCEPT !.peer = 1, !.other = 1]
Apply(x, op) ==
  LET y == [x EXCEPT !.op = op]
  IN IF x.other = 1 \/ op = 2 THEN [y EXCEPT !.staged = 2]
     ELSE [y EXCEPT !.first = 1, !.last = 1, !.runnable = 1, !.accepted = 1]
Crash(x, op, written) == [x EXCEPT !.op = op, !.staged = written]
Restart(x) == [x EXCEPT !.op = 5, !.staged = 0]
Done(x) == x.op \in {1, 2}
Steps(x) ==
  CASE Done(x) -> {}
    [] x.op \in {3, 4} -> {Restart(x)}
    [] x.op = 5 -> {Apply(x, 1)}
    [] x.peer = 1 -> {Apply(x, 1)}
    [] OTHER -> {Edit(x), Apply(x, 1), Apply(x, 2), Crash(x, 3, 1), Crash(x, 4, 2)}
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
