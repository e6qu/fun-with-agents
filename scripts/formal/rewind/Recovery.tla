---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* One author, one other member, one shared rewind. journal 0 = absent,
\* 1 = recorded before dispatch, 2 = notices queued. Death discards all
\* volatile state. A restart can only read the durable workspace result.
Initial == [journal |-> 0, changed |-> 0, issued |-> 0,
            wrote |-> 0, present |-> 0, interrupted |-> 0,
            author |-> 0, reader |-> 0, ackA |-> 0, ackB |-> 0]
Record(x) == [x EXCEPT !.journal = 1]
Edit(x) == [x EXCEPT !.wrote = 1, !.present = 1]
LoseSession(x) == [x EXCEPT !.interrupted = 1]
Apply(x) == [x EXCEPT !.changed = 1, !.present = 0]
Recover(x) ==
  IF x.changed = 0 THEN [x EXCEPT !.journal = 0]
  ELSE [x EXCEPT !.journal = 2, !.issued = @ + 2, !.author = 1, !.reader = 1]
Attempt(x) ==
  IF x.interrupted = 1 \/ x.present = 1 THEN Recover(x) ELSE Apply(x)
TakeA(x) == [x EXCEPT !.author = 0, !.ackA = 1]
TakeB(x) == [x EXCEPT !.reader = 0, !.ackB = 1]

Steps(x) ==
  CASE x.journal = 0 -> IF x = Initial THEN {Record(x)} ELSE {}
    [] x.journal = 1 ->
         IF x.changed = 1 THEN {Recover(x)}
         ELSE {Attempt(x), Recover(x)}
              \cup (IF x.wrote = 0 THEN {Edit(x)} ELSE {})
              \cup (IF x.interrupted = 0 THEN {LoseSession(x)} ELSE {})
    [] OTHER -> (IF x.author = 1 THEN {TakeA(x)} ELSE {})
                \cup (IF x.reader = 1 THEN {TakeB(x)} ELSE {})
Done(x) == x.journal = 0 \/ (x.ackA = 1 /\ x.ackB = 1)
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
