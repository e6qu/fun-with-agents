---- MODULE Safety ----
EXTENDS Recovery

\* Authorization depends only on input history, never on a receipt.
Authorized == IF s.writes = 2 /\ s.peer # 1 /\ s.blocked = 0 /\ s.request = 2 THEN 1 ELSE 0
Visibility ==
  /\ s.first = s.last
  /\ s.first = Authorized
  /\ s.other = IF s.peer = 0 THEN 0 ELSE 1
  /\ s.copied = IF s.attempts = 0 THEN s.writes + s.partial ELSE 0
  /\ s.pending = IF s.attempts = 0 THEN s.partial ELSE 0
Durability ==
  /\ s.receipt = Authorized
  /\ s.pins = Authorized
  /\ s.returned = Authorized
  /\ s.draft = IF s.request = 0 THEN 1 ELSE 0
====
