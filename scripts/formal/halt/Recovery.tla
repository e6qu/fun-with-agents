---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* One unreadable log at a fixed position, one retry after the first
\* failure, and one detached directory report. tries saturates at 3.
\* A failed transaction or a restart without durable changes stutters.
Initial == [tries |-> 0, marker |-> 0, stops |-> 0, pending |-> 0, receipts |-> 0]

Attempt(x) == [x EXCEPT !.tries = @ + 1]
Halt(x) == [x EXCEPT !.marker = 1, !.stops = @ + 1, !.pending = @ + 1]
Deliver(x) == [x EXCEPT !.pending = @ - 1, !.receipts = @ + 1]

Steps(x) ==
    (IF x.marker = 0 THEN {IF x.tries < 3 THEN Attempt(x) ELSE Halt(x)} ELSE {})
  \cup (IF x.pending > 0 THEN {Deliver(x)} ELSE {})

Done(x) == x.receipts = 1
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
