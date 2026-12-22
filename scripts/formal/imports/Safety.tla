---- MODULE Safety ----
EXTENDS Recovery

\* Authorization depends only on input history, never on a receipt.
Authorized == IF s.writes = 2 /\ s.peer = 0 /\ s.request = 2 THEN 1 ELSE 0
Visibility ==
  /\ s.first = s.last
  /\ s.first = Authorized
  /\ s.other = s.peer
Durability ==
  /\ s.receipt = Authorized
  /\ s.pins = s.receipt
  /\ s.draft = IF s.request = 0 THEN 1 ELSE 0
====
