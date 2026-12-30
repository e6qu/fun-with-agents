---- MODULE Safety ----
EXTENDS Recovery
\* Judge visibility from the requested operations, independent of the reply.
Atomicity ==
  /\ s.other = s.peer
  /\ s.first = s.last
  /\ s.runnable = s.first
  /\ s.first = IF s.peer = 0 /\ s.op = 1 THEN 1 ELSE 0
FileContents ==
  /\ s.saved = IF s.op = 1 /\ s.peer = 0 THEN 2 ELSE 0
  /\ s.left = 1 /\ s.right = 3
  /\ s.middle = IF s.op = 1 /\ s.peer = 0 THEN 4 ELSE 2
Cleanup ==
  /\ (s.op = 5 \/ s.accepted = 1) => s.staged = 0
Response == s.accepted = s.first
====
