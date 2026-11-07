---
name: openclaw-shopping
description: Save and manage shopping wants locally (lists, items, budgets, shortlists, purchases made elsewhere, export and deletion). Use when the user wants to remember something to buy later, review outstanding wants, or record a purchase. This skill does not research products, compare offers, watch prices, place orders, or check out.
metadata: {"openclaw":{"requires":{"bins":["wants"]},"install":[{"kind":"node","package":"openclaw-shopping","bins":["wants"]}]}}
---

# OpenClaw Shopping: local wants

This skill keeps a local list of things the user wants to buy. It is
backed by the `wants` command, which stores everything in a local
SQLite file and speaks only JSON. Read `references/cli.md` for the full
command reference and `references/examples.md` for worked examples.

If the `wants` binary is not installed globally, run it from a checkout
of this repository as `node <skill-dir>/bin/wants.mjs ...` with the same
arguments. Running it from a checkout requires Node >=22.5 (the same
floor as `engines` in `package.json`).

## When to use this skill

Use it when the user asks to save something they want, review what they
still want, organise wants into lists or a shortlist, record a purchase
they made elsewhere, export their shopping data, or delete it.

Do not use it to research or compare products, watch prices, or buy
anything: those capabilities do not exist in this version. If the user
asks for a price watch, say watches are not available yet and offer to
note the target price in the item's notes or budget instead.

## Capture workflow

Save first, with whatever is already known. A title alone is enough.
Ask only for what the next action genuinely needs; never make the user
fill in a form before saving.

```sh
wants item add "noise-cancelling headphones"
wants item list
```

Set the item kind from what the user said: a named model, variant, or
link is a specific product; a problem, category, or gift request is an
open-ended need (the default when it is unclear).

Saving an item never starts a price watch or any other background
activity.

Never prompt the user to connect another service or account. The local
store works entirely on its own.

## After saving

Confirm back briefly: the list, the title, and any budget. Then offer
at most one next step (for example, adding a budget or a must-have).
Do not dump raw JSON at the user.

If saving reports a `possible_duplicate` warning, mention the existing
item and ask whether to keep both.

## Review workflow

When the user asks what they still want, list the outstanding items
with `wants item list` and summarise them by priority. The store is
the source of truth: check it instead of relying on conversation
memory. Memory may hold preferences only, never the shopping records
themselves.

## Ambiguity

If a command fails with `ambiguous`, do not guess. Ask a clarifying
question naming the candidates, then retry with the exact title (or
the identifier from the candidates) once the user chooses.

## Purchases made elsewhere

When the user says they bought something, record it with
`wants item purchase`, including the price and where they bought it
when they mention them. This removes it from outstanding wants.

## Export and deletion

Export with `wants export` when the user asks for their data. Only
delete everything when the user explicitly asks to delete all shopping
data: restate that it is irreversible before running `wants delete-all
--confirm-delete-all`. Deleting one item (`wants item remove`) is a
different, smaller action; never escalate it to delete-all on your own.

## Hard rules

- Never store payment credentials anywhere, including item notes. If
  the user offers card details, decline to save them and offer to save
  the item without them.
- Never invent items, prices, or purchase records. If a command fails,
  report the failure; do not make up store contents.
- If a command returns `busy`, simply retry it shortly. Never delete
  store or lock files by hand.
