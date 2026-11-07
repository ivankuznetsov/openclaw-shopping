# Wiki Gaps

| Area | Gap | Notes |
|------|-----|-------|
| Node floor | Real Node 22.5–22.12 runtime not exercised | Execution host is Node v26.2.0 (flag-free probe). The flagged re-exec path is covered via the forced-reexec hook and injectable seams; a bare-`wants` smoke on an installed 22.5–22.12 would close this. Do not raise the >=22.5 floor silently. |
| Platforms | macOS unverified | Suite ran on Linux only. Code uses portable stdlib POSIX APIs (atomic mkdir, realpath, pid liveness); XDG path is mandated on both OSes. |
| Network isolation | Full suite not run network-isolated | `test/offline.test.mjs` passed under `unshare -rn`; the whole suite was not re-run in a network namespace. |
| Install story | npm/ClawHub publication not done | `install kind: node` metadata assumes a publishable package; real OpenClaw installs may fail to fetch until a separately authorised publication task. Repo-checkout invocation documented in `SKILL.md`. |
| OpenClaw loader | Skill frontmatter not verified against a live OpenClaw | Shape mirrors the locally verified `shop` skill; manual smoke steps are in `references/smoke.md` (not a gate). No live smoke was run. |
| Text matching | Simple Unicode lowercasing, not full case folding | List-name uniqueness and item reference/find matching both use JS `toLowerCase()` (Unicode-aware simple lowercasing); full case folding/normalization (e.g. ß→ss, accents) is not applied. |
| Money | 2dp display for all currencies | Zero-decimal (JPY) and 3dp (KWD) amounts stored with `.00`; revisit with minor units if price arithmetic lands. |
| Lifecycle lock | Local POSIX filesystem assumed | Network filesystems or foreign-host leases count as live and can `busy` until manually cleared; an empty `.lifecycle` dir may remain after crashes. |
| Future features | Reserved tables have no workflow | candidate_offers, decisions, watches, order_references, todero_mappings are schema-only in v1 by design; research/watches/checkout/Todero are later tasks. |
