---- MODULE Safety ----
EXTENDS Recovery
\* Judge results from the attempted operations, independent of the reply.
Isolation ==
  /\ s.base = 1 /\ s.baseMode = 0
  /\ s.live = IF s.peer = 1 THEN 2 ELSE IF s.op = 5 THEN 3 ELSE 1
  /\ s.mode = IF s.peer = 0 /\ s.op \in {1, 5} THEN 1 ELSE 0
Sharing == s.refs = IF s.peer = 0 /\ s.op \in {1, 4} THEN 2 ELSE 1
Response == s.accepted = IF s.peer = 0 /\ s.op \in {1, 4, 5} THEN 1 ELSE 0
====
