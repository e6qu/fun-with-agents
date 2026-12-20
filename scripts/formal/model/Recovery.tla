---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* One committed model call. The first result can be a failure or a
\* completion. The second is a conflicting completion. The ports supply
\* offered, failed and elapsed. All other fields come from durable state.
Initial == [pending |-> 1, ticket |-> 0, answers |-> 0, timeouts |-> 0,
            offered |-> 0, failed |-> 0, elapsed |-> 0,
            waiting |-> 1, outstanding |-> 1, accepted |-> 0, late |-> 0,
            rejected |-> 0, requests |-> 0, bytes |-> 0, tokens |-> 0, spend |-> 0]

Recover(x) == [x EXCEPT !.pending = @ - 1, !.ticket = @ + 1]
Retry(x) == [x EXCEPT !.ticket = @ - 1, !.pending = @ + 1]
Expire(x) == [x EXCEPT !.pending = @ - 1, !.timeouts = @ + 1, !.elapsed = @ + 1]
Timeout(x) == [x EXCEPT !.timeouts = @ - 1, !.waiting = 0]
Offer(x, failure) == [x EXCEPT !.pending = 0, !.answers = @ + 1,
                                 !.offered = @ + 1, !.failed = failure]
Duplicate(x) == [x EXCEPT !.answers = @ + 1, !.offered = @ + 1]

Consume(x) ==
  IF x.outstanding = 0
  THEN [x EXCEPT !.answers = @ - 1, !.rejected = @ + 1]
  ELSE LET y == [x EXCEPT !.answers = @ - 1, !.waiting = 0, !.outstanding = 0,
                           !.requests = @ + 1, !.bytes = @ + 18]
       IN IF x.failed = 1 THEN [y EXCEPT !.rejected = @ + 1]
          ELSE [y EXCEPT !.tokens = @ + 110, !.spend = @ + 120,
                         !.accepted = @ + x.waiting, !.late = @ + (1 - x.waiting)]

\* Expiry settles the outbox before a late answer is offered. Both
\* messages have Next priority, so the timeout is consumed first.
Steps(x) ==
    (IF x.pending > 0 THEN {Recover(x), Expire(x)} ELSE {})
  \cup (IF x.ticket > 0 THEN {Retry(x)} ELSE {})
  \cup (IF x.pending > 0 \/ (x.elapsed > 0 /\ x.offered = 0)
        THEN {Offer(x, 0), Offer(x, 1)} ELSE {})
  \cup (IF x.offered = 1 THEN {Duplicate(x)} ELSE {})
  \cup (IF x.timeouts > 0 THEN {Timeout(x)} ELSE {})
  \cup (IF x.answers > 0 /\ x.timeouts = 0 THEN {Consume(x)} ELSE {})

Done(x) == x.offered = 2 /\ x.answers = 0
Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
