import Contract

set_option warningAsError true

-- Replay oldest to newest for one member. Each fresh publication adds
-- one receipt and replaces the single pin. Retries reuse their receipt.
abbrev Pins := List Nat × Option Nat

def recorded (key : Nat) : List Nat → Bool
  | [] => false
  | h :: t => if h == key then true else recorded key t

def publish (owner : Nat) (p : Publication) (state : Pins) : Pins :=
  if p.1 == owner then
    if recorded p.2 state.1 then state else (p.2 :: state.1, some p.2)
  else state

def recoverPins (owner : Nat) (history : List Publication) : Pins :=
  history.foldr (publish owner) ([], none)

theorem receiptsExact (owner key : Nat) (history : List Publication) :
    recorded key (recoverPins owner history).1 = previously owner key history := by
  induction history with
  | nil => rfl
  | cons p earlier ih =>
    change recorded key (publish owner p (recoverPins owner earlier)).1 = _
    rw [publish, previously]
    cases own : p.1 == owner with
    | false => exact ih
    | true =>
      cases seen : recorded p.2 (recoverPins owner earlier).1 with
      | false =>
        change recorded key (p.2 :: (recoverPins owner earlier).1) = _
        rw [recorded, ih]
        rfl
      | true =>
        change recorded key (recoverPins owner earlier).1 = _
        cases eq : p.2 == key with
        | false => exact ih
        | true =>
          have same : p.2 = key := Nat.eq_of_beq_eq_true eq
          subst key
          exact seen

theorem pinExact (owner : Nat) (history : List Publication) :
    (recoverPins owner history).2 = comparisonBase owner history := by
  induction history with
  | nil => rfl
  | cons p earlier ih =>
    change (publish owner p (recoverPins owner earlier)).2 = _
    rw [publish, comparisonBase, receiptsExact]
    cases own : p.1 == owner with
    | false => exact ih
    | true =>
      cases seen : previously owner p.2 earlier with
      | false => rfl
      | true => exact ih

#guard comparisonBase 1 [(1, 3), (2, 4), (1, 2), (1, 3)] == some 2
#guard comparisonBase 1 [(2, 4)] == none
#guard (recoverPins 1 [(1, 3), (2, 4), (1, 2), (1, 3)]).2 == some 2
