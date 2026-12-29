import Contract

set_option warningAsError true

def canMount : List Slot → Bool
  | [] => true
  | (_, none) :: _ => false
  | (stored, some current) :: rest =>
    if stored == current then canMount rest else false

theorem mountExact (rows : List Slot) :
    canMount rows = true ↔ safeMount rows := by
  induction rows with
  | nil =>
    constructor
    · intro _ _ member
      cases member
    · intro _
      rfl
  | cons r rest ih =>
    constructor
    · intro accepted x member
      have step : r.2 = some r.1 ∧ canMount rest = true := by
        obtain ⟨stored, current⟩ := r
        cases current with
        | none =>
          rw [canMount] at accepted
          contradiction
        | some current =>
          rw [canMount] at accepted
          cases eq : stored == current with
          | false =>
            rw [eq] at accepted
            contradiction
          | true =>
            rw [eq] at accepted
            cases Nat.eq_of_beq_eq_true eq
            exact ⟨rfl, accepted⟩
      cases member with
      | head => exact step.1
      | tail _ h => exact (ih.mp step.2) x h
    · intro safe
      have tail := ih.mpr (fun x h => safe x (.tail r h))
      have head := safe r (.head rest)
      obtain ⟨stored, current⟩ := r
      change current = some stored at head
      cases head
      have reflexive : ∀ n : Nat, (n == n) = true := by
        intro n
        induction n with
        | zero => rfl
        | succ _ eq => exact eq
      rw [canMount, reflexive]
      exact tail
