-- K8. A checkpoint carries the complete replacement state, including the
-- updated sequence and reset counter. An ordinary event may read any field.
set_option warningAsError true

inductive Event (α : Type) where
  | change (apply : α → α)
  | checkpoint (replacement : α)

def applyEvent (state : α) : Event α → α
  | .change f => f state
  | .checkpoint saved => saved

-- Scan in sequence order. Retain the last checkpoint itself and its tail.
def retain (kept : List (Event α)) (e : Event α) : List (Event α) :=
  match e with
  | .change _ => kept ++ [e]
  | .checkpoint _ => [e]

def replay (initial : α) (log : List (Event α)) := log.foldl applyEvent initial

private theorem replayChange (initial : α) (kept : List (Event α)) (f : α → α) :
    replay initial (kept ++ [.change f]) = f (replay initial kept) := by
  induction kept generalizing initial with
  | nil => rfl
  | cons e _ ih => exact ih (applyEvent initial e)

theorem scan (initial : α) (log kept : List (Event α)) :
    replay initial (log.foldl retain kept) = replay (replay initial kept) log := by
  induction log generalizing kept with
  | nil => rfl
  | cons e tail ih =>
    rw [List.foldl_cons, ih]
    have step : replay initial (retain kept e) = applyEvent (replay initial kept) e := by
      cases e with
      | checkpoint => rfl
      | change f => exact replayChange initial kept f
    rw [step]
    rfl

theorem checkpointRecovery (initial : α) (log : List (Event α)) :
    replay initial (log.foldl retain []) = replay initial log :=
  scan initial log []

-- Keep the required type explicit. A new premise must not slip in unnoticed.
example (initial : α) (log : List (Event α)) :
    replay initial (log.foldl retain []) = replay initial log :=
  checkpointRecovery initial log

#print axioms checkpointRecovery

-- Independent examples catch a trivial replay or a scan that just keeps everything.
private def sample : List (Event Nat) := [.change Nat.succ, .checkpoint 10, .change Nat.succ]
#guard replay 0 sample == 11
#guard (sample.foldl retain []).length == 2

-- The runner passes one line per real log, C for checkpoint and . for change.
-- Only event tags affect the read window.
def main : IO Unit := do
  let input ← IO.getStdin
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    let events : List (Event Nat) := line.trimAscii.toString.toList.map fun tag =>
      if tag == 'C' then .checkpoint 0 else .change Nat.succ
    IO.println (events.foldl retain []).length
