---- MODULE Safety ----
EXTENDS Recovery

\* Count durable obligations independently of how any action updates them.
Conservation ==
  /\ s.reply + s.calls = 1
  /\ s.calls = s.running + s.results + s.unknown
  /\ s.calls = s.pending + s.resumed + s.timeouts + s.results + s.unknown
               + (IF s.elapsed = 0 THEN s.answers ELSE 0)
DispatchSafety ==
  /\ s.sent <= s.calls
  /\ s.offered <= s.sent
  /\ s.timeouts + s.failed + s.results <= s.sent

\* Count both the late reply and the timeout, with a single tool outcome.
ResponseSafety ==
  /\ s.elapsed = s.timeouts + s.failed
  /\ s.offered = s.answers + s.results + s.late
  /\ s.late <= s.failed
  /\ s.failed <= s.unknown
  /\ s.failed + s.results <= 1

====
