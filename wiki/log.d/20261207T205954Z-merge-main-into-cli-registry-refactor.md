# Merge current main into the CLI registry refactor (PR #7)

Merged `origin/main` (`f853ca2`, 15 commits through QA Pass 03 slice 12)
into the registry-dispatch branch. No new commands arrived upstream, so no
new registry registrations were needed: all 80 `COMMANDS` entries pair with
upstream's former `HANDLERS` map or its special-cased commands
(`export`/`import`/`info`/`delete-all`/`help`/`--version`).

Conflict resolutions:

- `src/resolve.mjs` — auto-merged; verified the result is upstream's
  hardened semantics (trimmed refs, list ULID-miss falls back to exact
  `name_ci`, empty-find guard, null-prototype frozen `PRIORITY_ORDER`) plus
  this branch's shared private by-ID probe for list/item/candidate.
- `src/cli.mjs` — auto-merged; verified upstream's flag/path hardening
  (`Object.create(null)` flag maps, `hasOwn` flag checks, NUL/blank `--db`,
  `--out`, and import-path rejection, `readImportText`/`writeExportFile`)
  survives alongside registry-owned dispatch.
- `test/cli-shell.test.mjs` — both sides appended tests; kept all of them.
- `wiki/architecture.md` — combined upstream's updated `resolve`/`validate`/
  `money` bullets with this branch's shared-probe sentence.

Validation: `node --test` — 412/412 pass on the merged tree.
