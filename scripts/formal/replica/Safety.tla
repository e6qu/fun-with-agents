---- MODULE Safety ----
EXTENDS Recovery

\* Recovered bytes and forwarded replies are observations. Neither
\* determines whether the inputs were sufficient to replace the image.
Replacement == IF s.blocks = 2 /\ s.seal = 1 /\ s.reply = 1 THEN 1 ELSE 0
AtomicImage ==
  /\ s.left = s.right
  /\ s.manifest = s.left
  /\ s.left = Replacement
Acknowledgement ==
  /\ s.accepted = Replacement
  /\ s.accepted + s.rejected = IF s.reply # 0 \/ s.seal = 2 THEN 1 ELSE 0
====
