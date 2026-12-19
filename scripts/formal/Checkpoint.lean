import Contract

set_option warningAsError true

-- Scan in sequence order. Retain the last checkpoint itself and its tail.
def retain (kept : List (Event α)) (e : Event α) : List (Event α) :=
  match e with
  | .change _ => kept ++ [e]
  | .checkpoint _ => [e]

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

-- State equality by itself would allow an implementation that keeps the
-- entire log. The selected rows must be exactly the latest checkpoint and
-- everything that follows it, or every change if the log has no checkpoint.
private theorem appendOne (xs : List α) (x : α) (ys : List α) :
    (xs ++ [x]) ++ ys = xs ++ (x :: ys) := by
  induction xs with
  | nil => rfl
  | cons h _ ih => exact congrArg (List.cons h) ih

theorem keepChanges (kept : List (Event α)) (fs : List (α → α)) :
    (fs.map Event.change).foldl retain kept = kept ++ fs.map Event.change := by
  induction fs generalizing kept with
  | nil =>
    change kept = kept ++ []
    induction kept with
    | nil => rfl
    | cons h _ ih => exact congrArg (List.cons h) ih
  | cons f rest ih =>
    change (rest.map Event.change).foldl retain (kept ++ [.change f]) =
      kept ++ (.change f :: rest.map Event.change)
    rw [ih]
    exact appendOne kept (.change f) (rest.map Event.change)

theorem latestCheckpoint (before kept : List (Event α)) (saved : α) (fs : List (α → α)) :
    (before ++ (.checkpoint saved :: fs.map Event.change)).foldl retain kept =
      .checkpoint saved :: fs.map Event.change := by
  induction before generalizing kept with
  | nil => exact keepChanges [.checkpoint saved] fs
  | cons e _ ih => exact ih (retain kept e)

-- Independent examples catch a trivial replay or a scan that just keeps everything.
private def sample : List (Event Nat) := [.change Nat.succ, .checkpoint 10, .change Nat.succ]
#guard replay 0 sample == 11
#guard (sample.foldl retain []).length == 2
