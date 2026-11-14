# Product research and comparison with persistent decisions

- Schema v2 (`src/schema.mjs`): candidates gain points, multi-entry
  evidence, delivery currency, condition/availability enums, archive
  flag, and append-only price observations; decisions gain
  offer/product scope; items gain `chosen_candidate_id`. Migration
  preflight aborts unrestorable v1 rows with a typed error.
- New CLI commands: `candidate add|list|show|edit|archive|unarchive|
  compare`, `decision add|list`, `item resume`. The CLI stays
  network-free; research happens in the agent workflow
  (`references/research.md`) via the Shop skill and web tools.
- Compare/resume are deterministic snapshot reads: firm-max
  exclusion, currency groups keyed by price currency, integer
  minor-unit money (`src/money.mjs`), effective-rejection filtering,
  mandatory `sources_checked`, 7-day staleness.
- Export/import round-trip candidates and decisions in storage form
  (decisions in insertion order); export is refused when the store is
  not importably restorable; v1 documents still import.
- Wording scan (`test/wording.test.mjs`) bans global-superlative
  phrases in docs and CLI strings. Full suite: 100 tests green.
