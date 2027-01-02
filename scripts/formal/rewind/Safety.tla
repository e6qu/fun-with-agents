---- MODULE Safety ----
EXTENDS Recovery

\* Check each recipient independently, including after deletion on ack.
Obligation ==
  /\ (s.changed = 1 => s.journal # 0)
  /\ (s.journal = 2 => s.changed = 1)
Protection ==
  /\ s.present = s.wrote
  /\ (s.interrupted = 1 => s.changed = 0)
Publication ==
  /\ s.issued = IF s.journal = 2 THEN 2 ELSE 0
  /\ s.author + s.ackA = s.reader + s.ackB
  /\ s.author + s.reader + s.ackA + s.ackB = s.issued
====
