import Contract

set_option warningAsError true

-- Stop at the first unreadable row or gap. Never resume from a later row.
def usable (start : Nat) : List (Option Nat) → Nat
  | [] => 0
  | row :: rest =>
    match row with
    | none => 0
    | some seq => if seq = start then usable (start + 1) rest + 1 else 0

-- Both directions matter. Returning zero unconditionally would never use
-- a corrupt row, but would discard every valid row before it.
theorem prefixExact (start k : Nat) (rows : List (Option Nat)) :
    k ≤ usable start rows ↔ rows.take k = consecutive start k := by
  induction k generalizing start rows with
  | zero => exact ⟨fun _ => rfl, fun _ => Nat.zero_le _⟩
  | succ k ih =>
    cases rows with
    | nil =>
      constructor
      · intro h; exact (Nat.not_succ_le_zero _ h).elim
      · intro h; cases h
    | cons row rest =>
      change _ ↔ row :: rest.take k = some start :: consecutive (start + 1) k
      cases row with
      | none =>
        constructor
        · intro h; exact (Nat.not_succ_le_zero _ h).elim
        · intro h; cases h
      | some seq =>
        by_cases same : seq = start
        · subst seq
          change k + 1 ≤ (if start = start then usable (start + 1) rest + 1 else 0) ↔ _
          rw [ite_eq_left rfl]
          constructor
          · intro h
            exact congrArg (List.cons (some start)) ((ih _ _).mp (Nat.le_of_succ_le_succ h))
          · intro h
            exact Nat.succ_le_succ ((ih _ _).mpr (List.cons.inj h).2)
        · change k + 1 ≤ (if seq = start then usable (start + 1) rest + 1 else 0) ↔ _
          rw [ite_eq_right same]
          constructor
          · intro h; exact (Nat.not_succ_le_zero _ h).elim
          · intro h; exact (same (Option.some.inj (List.cons.inj h).1)).elim
