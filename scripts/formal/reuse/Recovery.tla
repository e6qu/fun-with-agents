---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s
\* One original chunk (1), a peer replacement (2), a later edit (3).
\* op 1 enables execution, 2 is protected, 3 fails on a later removal,
\* 4 clears execution and 5 writes fresh bytes over a retained file.
Initial == [op |-> 0, peer |-> 0, base |-> 1, baseMode |-> 0,
            live |-> 1, mode |-> 0, refs |-> 1, accepted |-> 0]
Edit(x) == [x EXCEPT !.peer = 1, !.live = 2]
Retain(x, op) ==
  LET y == [x EXCEPT !.op = op]
  IN IF x.live # 1 \/ op # 1 THEN y
     ELSE [y EXCEPT !.refs = @ + 1, !.mode = 1, !.accepted = 1]
Undo(x) == [x EXCEPT !.op = 4, !.mode = 0]
Replace(x) == [x EXCEPT !.op = 5, !.live = 3, !.refs = @ - 1]
Done(x) == x.op # 0 /\ (x.op # 1 \/ x.peer = 1)
Steps(x) ==
  CASE Done(x) -> {}
    [] x.op = 1 -> {Undo(x), Replace(x)}
    [] x.peer = 1 -> {Retain(x, 1)}
    [] OTHER -> {Edit(x), Retain(x, 1), Retain(x, 2), Retain(x, 3)}
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
