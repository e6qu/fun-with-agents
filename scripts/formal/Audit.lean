import Checkpoint
import Write
import Prefix
import Charge
import Import
import Export
import Cache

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

theorem requiredPrefix (start k : Nat) (rows : List (Option Nat)) :
    k ≤ usable start rows ↔ rows.take k = consecutive start k :=
  prefixExact start k rows

theorem requiredCharge (messages : List (Option Nat)) :
    messages.foldl book (true, 0) = balance (firstReceipt messages) :=
  chargeOnce messages

theorem requiredPin (owner : Nat) (history : List Publication) :
    (recoverPins owner history).2 = comparisonBase owner history :=
  pinExact owner history

theorem requiredExport (rows : List ExportRow) :
    canPublish rows = true ↔ safeDestination rows :=
  exportExact rows

theorem requiredReplacement (dest current staged observed : Nat) :
    canPublish [(dest, current, dest), (staged, observed, staged)] = true ↔
      current = dest ∧ observed = staged :=
  replacementExact dest current staged observed

theorem requiredMount (rows : List Slot) :
    canMount rows = true ↔ safeMount rows :=
  mountExact rows

#print axioms requiredMount
#print axioms requiredExport
#print axioms requiredReplacement
#print axioms requiredPin
#print axioms requiredPrefix
#print axioms requiredCheckpoint
#print axioms requiredNoCheckpoint
#print axioms requiredSuffix
#print axioms requiredWrite
#print axioms requiredCharge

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

-- P<start>,<index>,..., with X at damaged rows. Gaps stay visible.
def checkPrefix (line : String) : IO Unit := do
  let first :: rest := line.splitOn "," | throw (IO.userError "missing start")
  let some start := first.toNat? | throw (IO.userError "bad start")
  let rows ← rest.mapM fun tag => do
    if tag == "X" then return none
    let some seq := tag.toNat? | throw (IO.userError "bad index")
    return some seq
  IO.println (usable start rows)

-- B followed by comma-separated costs from dequeued provider results.
def checkCharge (line : String) : IO Unit := do
  let tags := if line.isEmpty then [] else line.splitOn ","
  let messages ← tags.mapM fun tag => do
    if tag == "." then return none
    let some amount := tag.toNat? | throw (IO.userError "bad receipt")
    return some amount
  let (pending, spend) := messages.foldl book (true, 0)
  IO.println s!"{if pending then 1 else 0} {spend}"

-- I<member>,<owner>:<key>,... in dispatch order.
def checkPin (line : String) : IO Unit := do
  let member :: tags := line.splitOn "," | throw (IO.userError "missing member")
  let some owner := member.toNat? | throw (IO.userError "bad member")
  let history ← tags.mapM fun tag => do
    let [m, k] := tag.splitOn ":" | throw (IO.userError "bad publication")
    let some who := m.toNat? | throw (IO.userError "bad owner")
    let some key := k.toNat? | throw (IO.userError "bad key")
    return (who, key)
  match (recoverPins owner history.reverse).2 with
  | none => IO.println "-"
  | some key => IO.println key

def checkExport (line : String) : IO Unit := do
  let rows ← (line.splitOn ",").mapM fun tag => do
    let [a, b, c] := tag.splitOn ":" | throw (IO.userError "bad export")
    let some before := a.toNat? | throw (IO.userError "bad original")
    let some localFile := b.toNat? | throw (IO.userError "bad destination")
    let some proposed := c.toNat? | throw (IO.userError "bad proposal")
    return (before, localFile, proposed)
  IO.println (canPublish rows)

def checkMount (line : String) : IO Unit := do
  let rows ← (line.splitOn ",").mapM fun tag => do
    let [s, a, b] := tag.splitOn ":" | throw (IO.userError "bad slot")
    let some slot := s.toNat? | throw (IO.userError "bad slot number")
    let some stored := a.toNat? | throw (IO.userError "bad stored version")
    if b == "-" then return (slot, stored, none)
    let some current := b.toNat? | throw (IO.userError "bad visible version")
    return (slot, stored, some current)
  IO.println (canMount rows)

def main : IO Unit := do
  let input ← IO.getStdin
  repeat
    let line ← input.getLine
    if line.isEmpty then break
    let tags := (line.drop 1).trimAscii.toString
    if line.startsWith "L" then checkWindow tags
    else if line.startsWith "M" then checkWrite tags
    else if line.startsWith "B" then checkCharge tags
    else if line.startsWith "C" then checkMount tags
    else if line.startsWith "E" then checkExport tags
    else if line.startsWith "I" then checkPin tags
    else if line.startsWith "P" then checkPrefix tags
    else throw (IO.userError "bad trace")
