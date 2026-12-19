---- MODULE Conformance ----
EXTENDS Recovery, Sequences, Observations

\* The initial state and transitions above never consult the observations.
\* Ignore stutters such as an empty Resumed or a rolled-back transaction.
Conforms ==
  \A t \in Traces :
    /\ t[1] = Initial
    /\ Done(t[Len(t)])
    /\ \A i \in 1..(Len(t)-1) : t[i+1] = t[i] \/ t[i+1] \in Steps(t[i])
Covered ==
  \A dst \in Steps(s) :
    \E t \in Traces : \E i \in 1..(Len(t)-1) : t[i] = s /\ t[i+1] = dst
=============================================================================
