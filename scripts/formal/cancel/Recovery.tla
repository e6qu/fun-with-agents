---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* Wake for one Exec and one independent mount request.
\* stop = 0 absent, 1 before Ready, 2 queued, 3 after Started.
\* finish = 0 absent, 1 Exited, 2 Killed while queued, 3 lost link.
\* result and peer = 0 pending, 1 success, 2 killed or failed.
Initial == [ready |-> 0, started |-> 0, stop |-> 0, finish |-> 0,
            sent |-> 0, kills |-> 0, notices |-> 0, result |-> 0, peer |-> 0]

Stop(x) == IF x.ready = 0 THEN [x EXCEPT !.stop = 1, !.result = 2]
           ELSE [x EXCEPT !.stop = 2 + x.started, !.kills = @ + 1]
Wake(x) ==
  LET y == [x EXCEPT !.ready = 1, !.peer = 1]
  IN IF x.result = 0 THEN [y EXCEPT !.sent = @ + 1] ELSE y
Start(x) == [x EXCEPT !.started = 1, !.notices = @ + 1]
Drop(x) == [x EXCEPT !.finish = 3, !.result = 2, !.peer = IF @ = 0 THEN 2 ELSE @]

Done(x) == x.finish # 0 \/ (x.stop = 1 /\ x.ready = 1)
Steps(x) ==
  IF Done(x) THEN {} ELSE
    {Drop(x)}
    \cup (IF x.stop = 0 THEN {Stop(x)} ELSE {})
    \cup (IF x.ready = 0 THEN {Wake(x)}
          ELSE IF x.started = 0 THEN {Start(x)}
          ELSE {[x EXCEPT !.finish = 1, !.result = 1]})
    \cup (IF x.stop = 2 /\ x.started = 0 THEN {[x EXCEPT !.finish = 2, !.result = 2]} ELSE {})

Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
