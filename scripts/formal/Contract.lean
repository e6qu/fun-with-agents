-- Required semantics, compiled before any candidate algorithms or proofs.
-- This file cannot call the candidate algorithms.
-- K8. A checkpoint carries the complete replacement state, including the
-- updated sequence and reset counter. An ordinary event may read any field.
set_option warningAsError true

inductive Event (α : Type) where
  | change (apply : α → α)
  | checkpoint (replacement : α)

def applyEvent (state : α) : Event α → α
  | .change f => f state
  | .checkpoint saved => saved

def replay (initial : α) (log : List (Event α)) := log.foldl applyEvent initial

-- K4 and section 23.2. Project the mailbox onto one non-replayable write.
-- A successful reply after a deadline or recovery is evidence of a late
-- answer. It must not turn uncertainty into a recorded tool success.
inductive Notice where
  | unrelated
  | written
  | uncertain

inductive Outcome where
  | success
  | unknown

abbrev Resolution := Option Outcome × Nat

-- Independent specification over the whole input, without using the transition.
def writes : List Notice → Nat
  | [] => 0
  | msg :: rest =>
    match msg with
    | .written => writes rest + 1
    | .unrelated => writes rest
    | .uncertain => writes rest

def expected : List Notice → Resolution
  | [] => (none, 0)
  | msg :: rest =>
    match msg with
    | .unrelated => expected rest
    | .written => (some .success, writes rest)
    | .uncertain => (some .unknown, writes rest)

-- K7. Each independently checkable row gives its index. An undecodable
-- or inconsistent row is absent (none). Decoding itself is outside Lean.
def consecutive (start : Nat) : Nat → List (Option Nat)
  | 0 => []
  | k + 1 => some start :: consecutive (start + 1) k

-- R1. For one dispatched call, none is an unrelated message or a timeout.
-- A final provider failure is some 0. No bound on duplicate deliveries.
def firstReceipt : List (Option Nat) → Option Nat
  | [] => none
  | msg :: rest =>
    match msg with
    | none => firstReceipt rest
    | some amount => some amount

def balance : Option Nat → Bool × Nat
  | none => (true, 0)
  | some cost => (false, cost)

-- 30.1. Successful publication requests, newest first. A repeat of the
-- same (member, import) has its original position, even after another
-- successful publication. Search the input history, ignoring any retry.
abbrev Publication := Nat × Nat

def previously (owner key : Nat) : List Publication → Bool
  | [] => false
  | p :: earlier =>
    if p.1 == owner && p.2 == key then true else previously owner key earlier

def comparisonBase (owner : Nat) : List Publication → Option Nat
  | [] => none
  | p :: earlier =>
    if p.1 == owner && !(previously owner p.2 earlier) then some p.2
    else comparisonBase owner earlier

-- 30.1. A version identifies the complete file, including executability.
-- Zero denotes absence. Each triple is (import, destination, proposed).
abbrev ExportRow := Nat × Nat × Nat

def safeDestination (rows : List ExportRow) : Prop :=
  ∀ r ∈ rows, r.2.1 = r.1 ∨ r.2.1 = r.2.2

-- One row per mounted slot, even if its path has disappeared.
-- Version IDs stand for (length, content hash). Absent, hidden and
-- non-file paths have no readable version.
-- Each row carries the declared slot number, stored version and
-- optional visible version. The list position is independent of the slot.
abbrev Slot := Nat × Nat × Option Nat

def slotAt : List Slot → Nat → Option Slot
  | [], _ => none
  | r :: _, 0 => some r
  | _ :: rest, n + 1 => slotAt rest n

def safeFrom (start : Nat) (rows : List Slot) : Prop :=
  ∀ i r, slotAt rows i = some r → r.1 = start + i ∧ r.2.2 = some r.2.1

def safeMount (rows : List Slot) : Prop := safeFrom 0 rows
