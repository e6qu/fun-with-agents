---- MODULE Recovery ----
EXTENDS Naturals
VARIABLE s

\* One connection restoring two existing blocks. Each offered input
\* includes a crash cut, even between a valid seal and the first reply.
\* seal 0/1/2 = absent/matches/corrupt, reply 0..6 = absent, Opened,
\* Created, changed root, malformed, fault, disconnect.
Initial == [blocks |-> 0, seal |-> 0, reply |-> 0, accepted |-> 0, rejected |-> 0,
            left |-> 0, right |-> 0, manifest |-> 0]

Block(x) == [x EXCEPT !.blocks = @ + 1]
Seal(x) == [x EXCEPT !.seal = 1]
Reject(x) == [x EXCEPT !.rejected = @ + 1]
Publish(x) == [x EXCEPT !.left = 1, !.right = 1, !.manifest = 1, !.accepted = @ + 1]
Answer(x, kind) ==
  LET y == [x EXCEPT !.reply = kind]
  IN IF x.seal = 1 /\ kind = 1 THEN Publish(y) ELSE Reject(y)

Done(x) == x.reply # 0 \/ x.seal = 2
Steps(x) ==
  IF Done(x) THEN {} ELSE
    {Answer(x, 1), Answer(x, 6)}
    \cup (IF x.blocks < 2 THEN {Block(x)}
          ELSE IF x.seal = 0 THEN {Seal(x), Reject([x EXCEPT !.seal = 2])}
          ELSE {Answer(x, k) : k \in 2..5})

Init == s = Initial
Next == s' \in Steps(s) \/ (Done(s) /\ UNCHANGED s)
====
