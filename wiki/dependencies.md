# Dependencies

- Runtime: Node >=22.5 (Linux and macOS), standard library only,
  including the built-in SQLite module. Zero third-party runtime
  dependencies; no `dependencies` in `package.json`, no install step
  needed to run tests (`node --test`) or the CLI
  (`node bin/wants.mjs`).
- Host: OpenClaw loads the skill (`SKILL.md` + `references/`); skill
  install metadata declares `install: [{kind: node, package:
  "openclaw-shopping", bins: ["wants"]}]`. npm publication is not yet
  done (see [[gaps]]); the repo-checkout invocation is the interim
  path.
- Explicitly no dependency on Todero, Hive, Shopify Shop, or any
  network service for the wants runtime. Local recording is fully offline; `test/offline.test.mjs`
  scans `src/` and `bin/` for network/third-party imports.
- Development: `node:test` + `node:assert/strict` only.

- Optional purchase capability: the OpenClaw agent uses the independently installed
  Shopify Shop skill/CLI, discovered through `shop tools` and command schemas.
  Missing/old CLI gives merchant-link/manual guidance; sign-in is optional until
  requested purchase work requires it. Wants never launches that executable.
- Purchase currency exponents are checked-in data from the SIX ISO 4217 List One,
  published 2026-09-17, retrieved 2026-11-14 (source URL in the JSON). There is no
  runtime lookup/network dependency. Unknown exponents fail closed.
- Offline tests use synthetic response fixtures and a captured Shop create input
  schema. Responses are illustrative: installed input schemas and guidance do
  not certify returned merchant shapes, delivery coverage or real purchases.
  `references/private-terms-digest.mjs` uses only Node stdlib and private files.
