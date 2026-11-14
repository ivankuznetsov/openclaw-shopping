# 2026-11-09 — Stage 6 review fix pass 1 (product research)

Review fixes for candidate/decision consistency: re-recording a legacy
candidate whose `checked_at` is unknown now refuses with a repair hint
instead of inventing the historical check time from `created_at`;
re-recording with a changed model/variant recomputes
`chosen_candidate_id` (as `candidate edit` already did); the v1→v2 store
migration and the v1 export-document migration derive the chosen
pointer from the migrated decisions instead of null; v1 documents with
non-array `items`/`candidate_offers`/`decisions` collections refuse as
`invalid_input` rather than throwing; imported timestamps (decisions in
particular) are canonicalized to Z before latest-wins ordering and
insert, in both the document importer and the store migration; blank
`--model`/`--variant` text is stored as null so canonical unknowns and
variant matching see the unconfirmed state. The process-spawn wording
guard now enforces the exact sanctioned line set in `src/sqlite.mjs`
with a negative control. `references/research.md` now states that a
product-rejection reversal must match the variant's presence exactly
and that re-recording must resupply `--variant`/`--condition`.
Regression tests added; full suite 109/109 pass.
