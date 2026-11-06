# Project Wiki

This wiki is maintained for coding agents. Read it before planning,
implementation, review, or debugging work, and update it when project facts
change.

## Core Pages

- [[architecture]] - system shape, runtime flows, and important modules.
- [[decisions]] - durable design decisions and tradeoffs.
- [[dependencies]] - runtime, development, and service dependencies.
- [[skill]] - OpenClaw skill workflow, reference documents and manual smoke procedure.
- [[commands]] - wants CLI, flags, references, output and exit codes.
- [[data-model]] - SQLite schema, item views and reserved entities.
- [[transfer]] - export, empty-store import and confirmed deletion.
- [[gaps]] - missing, uncertain, or stale wiki coverage.

## Update Protocol

- Update affected pages when code behavior, architecture, commands, or
  dependencies change.
- Add a new `wiki/log.d/<timestamp>-<slug>.md` fragment after every wiki update,
  but do not edit the compiled `wiki/log.md` in feature PRs.
- Record uncertainty in [[gaps]] instead of inventing facts.
