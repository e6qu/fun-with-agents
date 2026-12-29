import Contract

set_option warningAsError true

def checkSlots : Nat → List Slot → Bool
  | _, [] => true
  | _, (_, _, none) :: _ => false
  | next, (slot, stored, some current) :: rest =>
    if slot == next then
      if stored == current then checkSlots (next + 1) rest else false
    else false

def canMount := checkSlots 0

private theorem sameNumber (n : Nat) : (n == n) = true := by
  induction n with
  | zero => rfl
  | succ _ eq => exact eq

private theorem slotsExact (rows : List Slot) (start : Nat) :
    checkSlots start rows = true ↔ safeFrom start rows := by
  induction rows generalizing start with
  | nil =>
    constructor
    · intro _ i r found
      rw [slotAt] at found
      contradiction
    · intro _
      rfl
  | cons r rest ih =>
    constructor
    · intro accepted
      have step : (r.1 = start ∧ r.2.2 = some r.2.1) ∧ checkSlots (start + 1) rest = true := by
        obtain ⟨slot, stored, current⟩ := r
        cases current with
        | none =>
          rw [checkSlots] at accepted
          contradiction
        | some current =>
          rw [checkSlots] at accepted
          cases idx : slot == start with
          | false =>
            rw [idx] at accepted
            contradiction
          | true =>
            rw [idx] at accepted
            cases eq : stored == current with
            | false =>
              rw [eq] at accepted
              contradiction
            | true =>
              rw [eq] at accepted
              cases Nat.eq_of_beq_eq_true eq
              exact ⟨⟨Nat.eq_of_beq_eq_true idx, rfl⟩, accepted⟩
      intro i row found
      cases i with
      | zero =>
        rw [slotAt] at found
        cases found
        exact step.1
      | succ i =>
        have later := (ih (start + 1)).mp step.2 i row found
        exact ⟨later.1.trans (Nat.succ_add start i), later.2⟩
    · intro safe
      have tail : checkSlots (start + 1) rest = true := by
        apply (ih (start + 1)).mpr
        intro i row found
        have later := safe (i + 1) row found
        exact ⟨later.1.trans (Nat.succ_add start i).symm, later.2⟩
      have head := safe 0 r rfl
      obtain ⟨slot, stored, current⟩ := r
      change slot = start ∧ current = some stored at head
      obtain ⟨idx, eq⟩ := head
      cases eq
      rw [checkSlots, idx, sameNumber, sameNumber]
      exact tail

theorem mountExact (rows : List Slot) :
    canMount rows = true ↔ safeMount rows :=
  slotsExact rows 0
