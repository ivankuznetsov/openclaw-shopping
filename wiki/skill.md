# OpenClaw skill and documentation

Evidence: `SKILL.md`, `references/cli.md`, `references/examples.md`, and
`references/smoke.md` at `eff8af8de775fa74735653946710b21e8cae07a8` on
`local-shopping-store-cli-and-261105-856c`, inspected without checkout.

The `openclaw-shopping` skill instructs an agent to use the local `wants` CLI.
Its OpenClaw metadata requires the `wants` binary and advertises a Node installer
for package `openclaw-shopping`. It also documents the checkout fallback
`node <skill-dir>/bin/wants.mjs ...`. Commit
`7b264667654190d21b6043139ca5125108f43454` explicitly adds Node >=22.5
to that checkout instruction, matching the package engine floor and CLI reference.
This is declarative installation/workflow
metadata, not evidence of package publication or a successful live installation.
The command reference documents local-disk storage and Linux/macOS support.

## Agent workflow

- Save immediately with known information; a title is sufficient. Infer
  `specific` for a model, variant or link and `need` for a category/problem/gift
  request or unclear intent. Saving starts no watch or background activity.
- Confirm list, title and any budget briefly, offering at most one next step.
  Do not expose raw JSON or request service/account connections.
- Review outstanding wants by reading `wants item list` and summarizing by
  priority. SQLite is the shopping-record source of truth; conversation memory
  may hold preferences only.
- On `possible_duplicate`, mention the existing item and ask whether to keep
  both. On `ambiguous`, ask the user to choose from candidates, then retry with
  an exact title or ID instead of guessing.
- Record purchases made elsewhere with `item purchase`, including price and
  place when supplied. Research, comparisons, watches and checkout are absent;
  for a watch request, offer to note the target price in notes or a budget.
- Export on request. Delete all only on an explicit request for all shopping
  data, restating irreversibility before `delete-all --confirm-delete-all`.
  Never turn single-item removal into whole-store deletion.
- Never store payment credentials, invent records or conceal command failures.
  Retry `busy` shortly; never remove store or lock files by hand.

These are agent instructions; the commit adds no new CLI enforcement or schema.
See [[commands]], [[transfer]], and [[dependencies]] for implementation and tests.

## Manual smoke procedure

`references/smoke.md` asks for a scratch OpenClaw workspace, an available CLI
(or checkout fallback), and an empty store. Its conversational checks cover
saving headphones without prerequisite questions, reading outstanding wants,
recording an external purchase and excluding it from outstanding results,
exporting without deletion, and optionally clarifying ambiguous mugs.
The procedure is explicitly manual, not a CI gate, and says a live OpenClaw run
is not required for this version. No such run was performed by this refresh;
see [[gaps]].
