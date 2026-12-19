---- MODULE Safety ----
EXTENDS Recovery

\* The marker is the runner's restart guard. The event and receipt
\* counts are observations, never guards for a new halt or delivery.
HaltIntegrity ==
  /\ s.stops <= 1
  /\ s.marker = s.stops
  /\ (s.stops > 0 => s.tries = 3)
ReportIntegrity ==
  /\ s.stops = s.pending + s.receipts
  /\ s.receipts <= 1
====
