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
