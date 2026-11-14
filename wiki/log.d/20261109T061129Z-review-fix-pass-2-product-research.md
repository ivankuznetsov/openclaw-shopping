# 2026-11-09 — Stage 6 review fix pass 2 (product research)

Two unrestorable-row holes closed. The v1→v2 migration preflight now
aborts a legacy decision whose candidate belongs to a different item
(append-only decisions have no post-migration repair, and export would
refuse such a store forever) and a legacy decision whose `created_at`
is not a strict ISO-8601 instant. Import timestamp validation is now
strict everywhere it canonicalizes (`lists`/`items`/`candidate_offers`/
`decisions`/reserved `created_at`/`updated_at`): loose
`Date.parse`-accepted text such as `Jan 2, 2026 10:00:00 GMT` refuses
as `invalid_input` instead of being stored verbatim, so stored
timestamp text is always canonical Z and text ordering equals instant
ordering for latest-decision selection. Regression tests added; full
suite 110/110 pass.
