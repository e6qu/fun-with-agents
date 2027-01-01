import Contract

set_option warningAsError true

-- A retry accepts a mix of originals and already published files.
def canPublish : List ExportRow → Bool
  | [] => true
  | r :: rest =>
    if r.2.1 == r.1 then canPublish rest
    else if r.2.1 == r.2.2 then canPublish rest
    else false

theorem exportExact (rows : List ExportRow) :
    canPublish rows = true ↔ safeDestination rows := by
  induction rows with
  | nil =>
    constructor
    · intro _ _ h
      cases h
    · intro _
      rfl
  | cons r rest ih =>
    constructor
    · intro accepted x member
      have step : (r.2.1 = r.1 ∨ r.2.1 = r.2.2) ∧ canPublish rest = true := by
        rw [canPublish] at accepted
        cases orig : r.2.1 == r.1 with
        | true =>
          rw [orig] at accepted
          exact ⟨Or.inl (Nat.eq_of_beq_eq_true orig), accepted⟩
        | false =>
          rw [orig] at accepted
          cases done : r.2.1 == r.2.2 with
          | true =>
            rw [done] at accepted
            exact ⟨Or.inr (Nat.eq_of_beq_eq_true done), accepted⟩
          | false =>
            rw [done] at accepted
            contradiction
      cases member with
      | head => exact step.1
      | tail _ h => exact (ih.mp step.2) x h
    · intro safe
      have tail := ih.mpr (fun x h => safe x (.tail r h))
      rw [canPublish]
      have reflexive : ∀ n : Nat, (n == n) = true := by
        intro n
        induction n with
        | zero => rfl
        | succ _ eq => exact eq
      cases safe r (.head rest) with
      | inl original =>
        rw [original, reflexive]
        exact tail
      | inr written =>
        rw [written, reflexive]
        cases r.2.2 == r.1 <;> exact tail

-- Strict replacement is the case in which neither the destination nor
-- the temporary file allows an alternative version at publication.
theorem replacementExact (dest current staged observed : Nat) :
    canPublish [(dest, current, dest), (staged, observed, staged)] = true ↔
      current = dest ∧ observed = staged := by
  constructor
  · intro accepted
    have h := (exportExact _).mp accepted
    have d : current = dest ∨ current = dest := h (dest, current, dest) (.head _)
    have t : observed = staged ∨ observed = staged := h (staged, observed, staged) (.tail _ (.head _))
    exact ⟨d.elim id id, t.elim id id⟩
  · intro h
    apply (exportExact _).mpr
    intro r mem
    cases mem with
    | head => exact Or.inl h.1
    | tail _ rest =>
      cases rest with
      | head => exact Or.inl h.2
      | tail _ empty => cases empty
