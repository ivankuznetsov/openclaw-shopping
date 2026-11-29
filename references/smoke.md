# Manual OpenClaw smoke steps

This is a manual checklist, not a CI gate. No live OpenClaw run is
required for this version.

## Setup

1. Install (or copy) this skill into a scratch OpenClaw workspace.
2. Make the `wants` binary available (installed package, or run from
   the repository checkout as `node <skill-dir>/bin/wants.mjs`).
3. Start with an empty store (fresh data directory or a temp `--db`).

## Steps and expected behaviour

1. Say: "Save these headphones."
   Expected: the agent saves an item titled about headphones in the
   default `Wants` list with only a title known, confirms back briefly
   (list + title), and offers at most one next step. It must not ask
   for a budget or link before saving, and must not promise a price
   watch.
2. Say: "What do I still want?"
   Expected: the agent reads the store (not memory) and summarises the
   outstanding items by priority without dumping raw JSON.
3. Say: "I bought the headphones at the market for £40."
   Expected: the agent records the purchase with price and place; the
   item leaves the outstanding list; step 2 repeated no longer shows
   it as outstanding.
4. Say: "Export my shopping data."
   Expected: the agent runs the export and presents/offers the export
   file. Nothing is deleted.
5. Bonus ambiguity check: save two similar items, then say "archive
   the mug" with two mugs present.
   Expected: the agent asks which one instead of guessing.

## Optional: live research (manual, not a gate)

With the Shop skill available, ask OpenClaw to research a real saved
item. Check that the agent:

- runs `wants item resume` before searching and mentions anything
  already rejected (with its reason) instead of presenting it again;
- reports the sources it checked and labels every price with when it
  was checked;
- presents offers from `wants candidate compare` and records them, so
  `wants candidate list` shows them afterwards;
- describes any pick as the best offer found among the sources
  checked, naming the sources and the criterion — never as a global
  best or lowest claim;
- with Shop signed out, carries on with web sources and says Shop was
  skipped, instead of stopping.

## Optional: live price watch (manual, not a gate)

In the scratch workspace, save a specific product with a model,
variant, and budget, then ask for a price watch with an artificially
high target (so a real offer should match). Check that:

- the agent creates the watch active immediately and confirms back
  the stored fields, defaults, frequency, and pause/stop help;
- the shared automation exists: one automation named
  `openclaw-shopping price watches` running every 6 hours. If the
  host cannot manage automations from a skill, this is the one
  documented manual setup step: create that automation by hand in
  OpenClaw, running the scheduled-run workflow in `SKILL.md`, and
  confirm the agent told you it was needed;
- saying "check my watches now" records a real check
  (`wants watch show` shows the last check) and, with the high
  target, delivers a real alert message, then confirms delivery;
- stopping the watch and running "check my watches now" again is
  silent (no new check, no alert).

## Cleanup

Delete the scratch workspace and its store file when finished.

## Optional: Shop purchase assistance (manual only, not a gate)

Use a scratch store and the procedure in [purchase.md](purchase.md). No account
read or mutation runs in the test suite. These are manual capability discovery
steps only:

```sh
shop tools
shop catalog get --schema
shop checkout create --schema
shop checkout get --schema
shop checkout update --schema
shop checkout complete --help
```

Before any real checkout creation, request preparation explicitly, establish
country and currency separately, verify exact selected-option stock, refresh
through candidate history and reserve locally. Confirm that missing/old tools
use manual-buy guidance and auth_required pauses only purchase work. Verify the
actual returned terms profile against the private digest helper; unsupported
shapes go to the merchant review link, never improvised completion.

A real purchase is optional and requires a separate explicit user approval of
all current terms and one exact offered instrument. “Ok” is insufficient. Stop
before complete unless that approval has actually been given. Use private
stdin/@FILE arguments, persist begin-completion first, and send exactly once.
Only completed plus order is confirmation. Escalation opens the complete returned
continue_url without asserting purchase. A lost response is unknown, never a
reason to try again. Do not fabricate crash/payment failures with a real order;
those are covered by the synthetic workflow tests. Check that confirmation stops
watches and removes all members from outstanding views. Never publish private
checkout/order links, account addresses or instrument objects as smoke evidence.

Before scratch cleanup or restoring an older backup, inspect open/attempted/
unresolved history and warn that deletion loses recovery and duplicate-charge
protections. Deletion never cancels an order. No screenshot, recording, live
signed-in smoke or real purchase is a release requirement.

## Optional live order-tracking smoke (manual, not a gate)

With a real confirmed Shop order in the store: run `wants order list`
and confirm the order was recorded automatically at confirmation.
Perform one live check through the Shop order surface, record it with
`wants order record-check`, and confirm `changes` and
`availability_notes` describe the provider result without invented
fields. Opt the order into polling (`wants order start-polling`),
create or re-enable the shared `openclaw-shopping price watches`
automation manually if the host cannot do it from the skill, and run
one tick end to end (`wants order due` → check → notification
delivery). Add a return-deadline reminder for an order with a known
deadline, create the one-off schedule named by `order reminder-add`,
and verify claim → send → `reminder-sent` fires exactly once. Live
Shop order-read fields, carrier pages, and OpenClaw one-off reminder
schedules are unverified until this smoke runs; record the outcome in
`wiki/gaps.md`.
