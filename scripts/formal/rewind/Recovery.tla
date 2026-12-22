---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* One author, one other member, one shared rewind. journal 0 = absent,
\* 1 = recorded before dispatch, 2 = notices queued. Death discards all
\* volatile state. A restart can only read the durable workspace result.
Initial == [journal |-> 0, changed |-> 0, issued |-> 0,
            author |-> 0, reader |-> 0, ackA |-> 0, ackB |-> 0]
Record(x) == [x EXCEPT !.journal = 1]
Apply(x) == [x EXCEPT !.changed = 1]
Recover(x) ==
  IF x.changed = 0 THEN [x EXCEPT !.journal = 0]
  ELSE [x EXCEPT !.journal = 2, !.issued = @ + 2, !.author = 1, !.reader = 1]
TakeA(x) == [x EXCEPT !.author = 0, !.ackA = 1]
TakeB(x) == [x EXCEPT !.reader = 0, !.ackB = 1]

Steps(x) ==
  CASE x.journal = 0 -> {Record(x)}
    [] x.journal = 1 -> {Recover(x)} \cup (IF x.changed = 0 THEN {Apply(x)} ELSE {})
    [] OTHER -> (IF x.author = 1 THEN {TakeA(x)} ELSE {})
                \cup (IF x.reader = 1 THEN {TakeB(x)} ELSE {})
Done(x) == x = Initial \/ (x.ackA = 1 /\ x.ackB = 1)
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
