# Wiki Gaps

| Area | Gap | Notes |
|------|-----|-------|
| Branch provenance | Default-branch integration is not established by this refresh. | Coverage includes `6c0e4b0b521a3308a77f9fb4909352aa82f6b706` and `30357501178bf4575fb854ba71230d43a872c2bc` on `local-shopping-store-cli-and-261105-856c`; latest refresh base was `4248133f7801153410cc01cedb47a024810efc1b`. |
| Validation | No passing runtime or concurrency test result is established. | Commit `30357501178bf4575fb854ba71230d43a872c2bc` adds seven assertion suites; this documentation refresh inspected them but did not execute application tests. |
| Future integrations | Research, monitoring, checkout, OpenClaw orchestration and Todero sync remain outside this implementation. | Reserved tables are storage scaffolding; the product brief describes broader goals. |
| Migration compatibility | Only schema migration to v1 is shipped; export migration step list is empty. | Synthetic v2 helper scenarios do not establish a supported v2 schema. |
| Input edge cases | Budget kind alone on an item without a budget accesses a null existing budget in `parseBudget`. | Static inspection indicates an internal error path; not runtime-verified here. Supply amount and currency for a new budget. |
| Import hardening | Import is not a full strict schema validator. | Version fields need not equal 1; reserved column names are derived from input keys; several field types rely on binding/DB constraints. Behavior for arbitrary malformed documents is not verified. |
| Test coverage limits | Test names do not establish exhaustive concurrency or offline guarantees. | The transfer suite's “concurrent writers loop” invokes synchronous `runCli` sequentially. Separate barrier-based tests exercise specific races; offline checks scan source text for selected APIs/imports rather than denying network access at runtime. |
