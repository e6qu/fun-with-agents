import Contract

set_option warningAsError true

-- Runner order. The flag is the outstanding call and the number is spend.
def book (state : Bool × Nat) (msg : Option Nat) : Bool × Nat :=
  match state.1 with
  | false => state
  | true =>
    match msg with
    | none => state
    | some cost => (false, state.2 + cost)

private theorem closed (messages : List (Option Nat)) (cost : Nat) :
    messages.foldl book (false, cost) = (false, cost) := by
  induction messages with
  | nil => rfl
  | cons msg rest ih => cases msg <;> exact ih

theorem chargeOnce (messages : List (Option Nat)) :
    messages.foldl book (true, 0) = balance (firstReceipt messages) := by
  induction messages with
  | nil => rfl
  | cons msg rest ih =>
    cases msg with
    | none => exact ih
    | some cost =>
      change rest.foldl book (false, 0 + cost) = (false, cost)
      rw [Nat.zero_add]
      exact closed rest cost
