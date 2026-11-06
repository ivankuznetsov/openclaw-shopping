# 2026-11-06 — Local shopping store, CLI, and skill skeleton

Implemented the local-first foundation: `wants` JSON-only CLI backed
by a versioned SQLite store (canonical XDG path, lifecycle lock,
migrations + pre-migration backup, WAL after acceptance), lists/items
capture and management, lifecycle verbs, reference resolution with
ambiguity, export/import/delete-all, the OpenClaw `SKILL.md` +
`references/` documents with a verbatim doc-example test, and the
full `node --test` suite. Updated [[architecture]], [[decisions]],
[[dependencies]], and [[gaps]].

Execution evidence: Node v26.2.0 on Linux; full suite 63/63 pass,
no skips, no install step; SQLite probe flag-free (no
ExperimentalWarning observed); forced re-exec and its terminal
failure cases covered by tests; test SQLite child ran flag-free;
offline test also passed under `unshare -rn`; manual happy-path run
outside the harness. Node 22.5–22.12, macOS, and a live OpenClaw
smoke were not exercised — recorded in [[gaps]].
