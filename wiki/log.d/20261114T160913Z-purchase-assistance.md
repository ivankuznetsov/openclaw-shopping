# Purchase assistance (schema v4)

Added one forward migration over the shipped research/watch base. Attempts have
fixed item/candidate lines, one open membership per item, distinct create/update/
completion UUIDs, 15-minute term-bound approval history and append-only outcome
observations. Local commands never invoke Shop/network/browser tools. All live
operations remain an explicit, user-approved agent procedure through Shop.

A completion record allows one send in that invocation only. Restarted attempted
states never authorise another send. Uncertain outcomes remain unresolved until
an exact completed+order requested read or an explicitly warned user closure.
Only typed synchronous complete-call refusals release attempted failed/expired
states. Terminal attempts cannot transition. Manual purchase, reopen/removal,
archive visibility, multi-line grouping and confirmation preserve these guards.
Confirming all members atomically stops active/paused watches and supersedes
pending alert/failing notices. Candidate seller labels remain separate from the
exact provider domain, which the agent must verify.

Promoted exact order references; manual order references and all purchase
history round-trip. Import validates ownership, event transitions, approval
binding/expiry, synchronous refusal or unresolved closure evidence, order proof,
and every confirmed member. It reconstructs open flags. Existing reserved order
rows retain their references/date representation without invented proof. Late
constraint failures roll back the whole import. Export remains one read snapshot.
DB, live sidecars, backups and exclusive file exports are private even under
umask 000; failure to secure a sidecar refuses opening. Stdout export permissions
belong to the caller, and exports deliberately include private complete links.
Restoring pre-v4 backups/deleting data loses recovery guards; no lossless downgrade
is supplied and no data operation cancels an order.

The agent-side private-file digest helper includes full destination objects only
transiently and outputs a hash. Synthetic fixtures model capability/login/manual
handoff, refreshed exact selection, changed terms, completion/refusal/uncertainty,
read-only reconciliation and two crash windows. The test driver records intended
external actions but never runs Shop. The example harness discovers every
reference Markdown shell example and uses named deterministic prerequisites.

Validation evidence:

- Untouched baseline: 143 tests passed on Linux, Node v26.2.0.
- Storage: new validator tests first failed on the absent module; exact GBP/JPY
  arithmetic, unsupported KWD precision, PAN/credential screening, migration and
  rollback/private-backup tests passed with existing store/transfer/offline tests.
- Preparation: new real-CLI tests first failed as unknown commands, then passed
  for accepted/fixed/multi-line membership, stale and unsupported baselines,
  idempotency references, exact URLs, empty updates and terminal history.
- Approval/outcome: missing-command failures preceded implementation. Legal and
  refused transitions, exact 15-minute boundary/future clock, update/digest
  invalidation, attempted/unresolved guards, confirming evidence, synchronous
  refusal categories, warned closure, manual/handoff and grouped watches passed.
- Transfer: missing purchase arrays first failed; complete state round-trips,
  stale approvals, rebuilt locks, malformed ownership/children/digests/references,
  historical decisions, legacy order rows and injected late failures passed.
- Workflow/privacy: both crash windows, one simulated send after an actual send,
  zero after a pre-send crash, no duplicate send on fresh processes/reads,
  preserved successful merchant, explicit GB/GBP, selected-option stock,
  changed-price confirmation, no-order/transport uncertainty and handoff checks
  passed. Full instrument/address sentinels never reach wants rows/exports/output.
- Integration regressions: seller display/domain distinction, durable completion
  UUID, direct SQLite partial-index refusal, backward/future clocks, live sidecar
  permissions, credential-like reference refusal (with typed ULID exemption),
  and injected failure on the second grouped order row all passed.
- Final full suite: 181/181 passed with `node --test` on Linux, Node v26.2.0;
  181/181 passed with the installed Node v22.23.1 binary's `--test`.
  `git diff --check` passed. No separate lint/typecheck is configured.

macOS, exact Node 22.5–22.12 and a signed-in OpenClaw/real purchase smoke were
not exercised. Installed Shop tools/input schemas were inspected read-only;
returned response fixtures/private digest profile remain illustrative, not proof
of live merchant or UK delivery coverage. Local tests cannot certify arbitrary
future agent conduct. Stage 4 performs implementation/verification only; review,
publication and CI iteration belong to the following stage.
