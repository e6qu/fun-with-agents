import Checkpoint
import Write

-- These signatures belong to the contract. No caller-supplied premise is available.
set_option warningAsError true

theorem requiredCheckpoint (initial : α) (log : List (Event α)) :
    replay initial (log.foldl retain []) = replay initial log :=
  checkpointRecovery initial log

theorem requiredNoCheckpoint (fs : List (α → α)) :
    (fs.map Event.change).foldl retain [] = fs.map Event.change :=
  keepChanges [] fs

theorem requiredSuffix (before : List (Event α)) (saved : α) (fs : List (α → α)) :
    (before ++ (.checkpoint saved :: fs.map Event.change)).foldl retain [] =
      .checkpoint saved :: fs.map Event.change :=
  latestCheckpoint before [] saved fs

theorem requiredWrite (messages : List Notice) :
    messages.foldl acceptNotice (none, 0) = expected messages :=
  writeResolution messages

#print axioms requiredCheckpoint
#print axioms requiredNoCheckpoint
#print axioms requiredSuffix
#print axioms requiredWrite

-- C and . are event tags. W, T, R and . are dequeued messages for a write.
def checkWindow (line : String) : IO Unit := do
  let events : List (Event Nat) := line.toList.map fun tag =>
    if tag == 'C' then .checkpoint 0 else .change Nat.succ
  IO.println (events.foldl retain []).length

def checkWrite (line : String) : IO Unit := do
  let messages ← line.toList.mapM fun tag => do
    match tag with
    | 'W' => pure Notice.written
    | 'T' | 'R' => pure Notice.uncertain
    | '.' => pure Notice.unrelated
    | _ => throw (IO.userError "bad notice")
  let (outcome, late) := messages.foldl acceptNotice (none, 0)
  match outcome with
  | none => IO.println s!"0 0 {late}"
  | some .success => IO.println s!"1 0 {late}"
  | some .unknown => IO.println s!"0 1 {late}"

def main : IO Unit := do
  let input ← IO.getStdin
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    let tags := (line.drop 1).trimAscii.toString
    if line.startsWith "L" then checkWindow tags
    else if line.startsWith "M" then checkWrite tags
    else throw (IO.userError "bad trace")
