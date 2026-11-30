# Dependencies

- Runtime: Node >=22.5 (Linux and macOS), standard library only,
  including the built-in SQLite module. Zero third-party runtime
  dependencies; no `dependencies` in `package.json`, no install step
  needed to run tests (`node --test`) or the CLI
  (`node bin/wants.mjs`).
- OpenClaw discovers the packaged skill through the Codex bundle manifest.
  The agent needs Node on its path and uses `node "{baseDir}/bin/wants.mjs"`
  from the installed bundle. The public registry install remains unverified.
  See `references/catalogue-install.md` for the tested local archive install.
- Explicitly no dependency on Todero, Hive, Shopify Shop, or any
  network service for the wants runtime. Local recording is fully offline; `test/offline.test.mjs`
  scans `src/` and `bin/` for network/third-party imports.
- The optional Todero connector is a separate script. On an explicit Todero
  action it calls the stateless HTTPS MCP endpoint with Node's built-in fetch.
  Set `OPENCLAW_SHOPPING_TODERO_MCP_URL` to use a self-hosted endpoint, or
  `OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN` to use an existing Todero OAuth
  account with the required scopes. Keep that token in the environment of
  the owning agent. A single store belongs to one shopper. Multi-user gateways
  need separate agents, stores, and credentials for independent shoppers.
- Unit tests use `node:test` and `node:assert/strict`. The clean-profile
  install test needs npm, OpenClaw, jq and a POSIX shell. The live gateway
  and Telegram checks run separately from the offline suite.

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

For chat cart controls, the optional external Shop CLI must be executable in the gateway service environment. The interactive shell and the service can select different Node installations.
