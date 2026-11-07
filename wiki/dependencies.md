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
  network service. Operation is fully offline; `test/offline.test.mjs`
  scans `src/` and `bin/` for network/third-party imports.
- Development: `node:test` + `node:assert/strict` only.
