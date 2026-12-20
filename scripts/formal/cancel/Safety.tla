---- MODULE Safety ----
EXTENDS Recovery

\* Expected traffic and completions use only offered inputs. In particular
\* a missing Exec cannot justify losing the unrelated request.
Dispatch ==
  /\ s.sent = IF s.ready = 1 /\ s.stop # 1 THEN 1 ELSE 0
  /\ s.kills = IF s.stop >= 2 THEN 1 ELSE 0
  /\ s.notices = s.started
Completion ==
  /\ s.result = IF s.finish = 1 THEN 1 ELSE IF s.stop = 1 \/ s.finish # 0 THEN 2 ELSE 0
  /\ s.peer = IF s.ready = 1 THEN 1 ELSE IF s.finish = 3 THEN 2 ELSE 0
====
