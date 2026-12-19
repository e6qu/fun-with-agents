import Contract

set_option warningAsError true

-- Operational rule for a single dequeue. The counter tracks LateAnswer errors.
def acceptNotice (state : Resolution) : Notice → Resolution
  | .unrelated => state
  | .written =>
    match state.1 with
    | none => (some .success, state.2)
    | some result => (some result, state.2 + 1)
  | .uncertain =>
    match state.1 with
    | none => (some .unknown, state.2)
    | some _ => state

private theorem closedWrite (result : Outcome) (messages : List Notice) (n : Nat) :
    messages.foldl acceptNotice (some result, n) = (some result, writes messages + n) := by
  induction messages generalizing n with
  | nil =>
    change (some result, n) = (some result, 0 + n)
    rw [Nat.zero_add]
  | cons msg rest ih =>
    cases msg with
    | unrelated => exact ih n
    | uncertain => exact ih n
    | written =>
      change rest.foldl acceptNotice (some result, n + 1) = (some result, (writes rest + 1) + n)
      rw [ih, Nat.succ_add]
      rfl

theorem writeResolution (messages : List Notice) :
    messages.foldl acceptNotice (none, 0) = expected messages := by
  induction messages with
  | nil => rfl
  | cons msg rest ih =>
    cases msg with
    | unrelated => exact ih
    | written => exact closedWrite .success rest 0
    | uncertain => exact closedWrite .unknown rest 0
