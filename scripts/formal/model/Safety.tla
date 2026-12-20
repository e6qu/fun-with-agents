---- MODULE Safety ----
EXTENDS Recovery

\* Calculate expected receipts from inputs and mailbox depth alone.
Consumed == s.offered - s.answers
First == IF Consumed > 0 THEN 1 ELSE 0
Paid == IF s.failed = 0 THEN First ELSE 0

Obligation ==
  /\ s.pending + s.ticket = IF s.offered + s.elapsed = 0 THEN 1 ELSE 0
  /\ s.waiting = IF First = 0 /\ s.elapsed = s.timeouts THEN 1 ELSE 0
  /\ s.outstanding + First = 1
  /\ s.offered = s.answers + s.accepted + s.late + s.rejected
  /\ s.accepted + s.late = Paid
  /\ s.late = Paid * s.elapsed
Accounting ==
  /\ s.requests = First
  /\ s.bytes = 18 * First
  /\ s.tokens = 110 * Paid
  /\ s.spend = 120 * Paid
====
