---- MODULE Safety ----
EXTENDS Recovery

\* Recovered bytes and forwarded replies are observations. Neither
\* determines whether the inputs were sufficient to replace the image.
Success == (s.command = 0 /\ s.reply = 1) \/ (s.command = 1 /\ s.reply = 7)
Replacement == IF s.blocks = 2 /\ s.seal = 1 /\ Success THEN 1 ELSE 0
UnchangedReply == s.command = 1 /\ s.blocks = 0 /\ s.reply = 7
AtomicImage ==
  /\ s.left = s.right
  /\ s.manifest = s.left
  /\ s.left = Replacement
Acknowledgement ==
  /\ s.accepted = (IF UnchangedReply THEN 1 ELSE Replacement)
  /\ s.accepted + s.rejected = IF s.reply # 0 \/ s.seal = 2 THEN 1 ELSE 0
====
