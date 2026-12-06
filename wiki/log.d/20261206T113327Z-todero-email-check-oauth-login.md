# 2026-12-06T11:33:27Z — Todero CLI OAuth reuse, email-check gate, and OAuth device login

Prevented `openclaw-shopping` from silently creating anonymous Todero `.key` accounts when a user already has Todero CLI credentials or a registered Todero email account:

- **OAuth credential resolution & auto-refresh (`src/todero-state.mjs`):**
  - Implemented strict priority credential resolution: `OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN` -> owner-only (`0o600`), origin-matching `${XDG_CONFIG_HOME:-~/.config}/todero/credentials.json` -> plugin-stored `<prefix><context>.oauth.json` -> existing/created local anonymous `.key`.
  - Added lock-serialized automatic refresh (when `expires_at` is expired or within 60s and `refresh_token` + `client_id` are present) via an injected callback so `src/` stays offline, atomically updating the credential file (`0o600`) while preserving extra fields and failing closed with `ToderoAuthError("login_required")` on `invalid_grant` instead of falling back to an anonymous `.key`.
  - Unified `principal(accountId)` to `"oauth-account:" + accountId` across all OAuth sources (`env`, `cli_oauth`, `plugin_oauth`), updated `hasLocalToderoAccount`, added `discardLocalKey()` for newly created `.key` rollback, added `.oauth.json` / `.device.json` helpers and included both in `cleanupToderoStateForStore`.
- **Pre-auth email check, OAuth device login & email gate (`scripts/todero-list.mjs`):**
  - Added `check-email <email>` calling MCP `check_account` without an `Authorization` header.
  - Added `login [--scopes "read write share"] [--no-wait] [--complete] [--client-id <id>]` using `/.well-known/oauth-authorization-server` discovery with same-origin validation on endpoints and verification URIs, `0o600` `.device.json` / `.oauth.json` persistence, `account_info` confirmation, and zero token echoes in stdout/stderr.
  - Added `--email` / `OPENCLAW_SHOPPING_TODERO_EMAIL` (and `--anonymous` opt-in) across `wishlist`, `shopping`, `sync`, `pull`, `add`, `lists`, and `open`: registered emails start a pending device flow and return structured `{ ok: false, error: { code: "login_required", ... } }` without creating a `.key`; unregistered emails pass `{ email }` to `create_account` (falling back to `{}` on older servers); `create_account` returning `account_exists` deletes any newly created `.key` and returns `login_required`.
- **Skill docs & wiki (`SKILL.md`, `references/research.md`, `wiki/architecture.md`, `wiki/decisions.md`):**
  - Documented the email-check-first and OAuth device sign-in workflow for agents before creating any anonymous Todero account.
