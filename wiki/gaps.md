# Wiki Gaps

| Area | Gap | Notes |
|------|-----|-------|
| Branch provenance | Default-branch integration is not established by this refresh. | Coverage is from `6c0e4b0b521a3308a77f9fb4909352aa82f6b706` on `local-shopping-store-cli-and-261105-856c`; refresh base was `8b0394843bfcb0523854eb26d0d7d2c952ad4bc5`. |
| Validation | No passing runtime or concurrency test result is established. | Source commit contains test helpers/scenarios but no assertion test files; this documentation refresh did not execute application tests. |
| Future integrations | Research, monitoring, checkout, OpenClaw orchestration and Todero sync remain outside this implementation. | Reserved tables are storage scaffolding; the product brief describes broader goals. |
| Migration compatibility | Only schema migration to v1 is shipped; export migration step list is empty. | Synthetic v2 helper scenarios do not establish a supported v2 schema. |
| Input edge cases | Budget kind alone on an item without a budget accesses a null existing budget in `parseBudget`. | Static inspection indicates an internal error path; not runtime-verified here. Supply amount and currency for a new budget. |
| Import hardening | Import is not a full strict schema validator. | Version fields need not equal 1; reserved column names are derived from input keys; several field types rely on binding/DB constraints. Behavior for arbitrary malformed documents is not verified. |
