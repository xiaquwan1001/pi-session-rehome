# Design summary (MVP-0 + MVP-1 implementation notes)

For CLI usage, see the [README](../README.md).

Baseline checked against pi session format `@earendil-works/pi-coding-agent` 1.7.0. CLI runtime
imports zero pi packages.

## MVP-0 (read-only foundation)

Implemented:

- Bucket encoding golden matching upstream `getDefaultSessionDirPath` (lexical `resolvePath`,
  leading separator stripped, `/ \ :` -> `-`, wrapped in `--...--`).
- Separated normalization: lexical path for cwd/buckets/mappings; realpath (`canonPath`) for
  `parentSession` keys; `isPathWithin` separator-boundary prefix checks.
- Header discovery aligned with pi (`type==="session"` + string `id`; skip blank/malformed lines;
  1 MiB scan limit; `empty-file` vs `unparsable-header` vs `header-scan-limit`).
- D1 JSON token-level scanner for top-level `cwd`/`parentSession` value byte ranges; duplicate
  and escaped keys -> `header-key-ambiguous` skip; missing cwd -> `missing-header-cwd`; all other
  bytes preserved (20-digit integers, `\u` escapes, nested traps, value strings with `"cwd"`, CRLF,
  missing trailing newline, leading blank/malformed lines).
- `scan` inventory + `--by-claimed-cwd` mismatch groups + `scan --doctor` panel (paths, disk, lock
  scope hash, tx journals, integrity pointer counts, liveness, encoding baseline).
- Mapping sources: `--from/--to` (exact), `--from-root/--to-root` (subtree, boundary aware),
  `--map` JSON/TSV. Validation: absolute paths, no root target, `from != to`, self-containing
  subtree rejection, overlap and chain/cycle rejection (`overlapping-mappings`,
  `mapping-chain-ambiguous`, exit 3).
- `plan` (pure read-only): schema `pi-session-rehome.plan/v2`, items with
  `sourceSize/sourceMtimeMs/hashes/moveMapSource`, `liveness` panel, `parentRefs` four states,
  `mismatchGroups`, `conflicts`, `planChecksum` canonical input (`--print-checksum-input`,
  covering mode, write targets, companion/nested manifests, blocking conflicts, artifact
  manifests and target-bucket snapshots), `--fail-on-live` opt-in exit 5. `plan` never exits 5
  by default. Header cwd must be a non-empty absolute path (empty/relative -> missing-header-cwd).
- Liveness (read-only): `/proc/<pid>/{cwd,cmdline}` scan (fake-dir testable), session-integrity
  owners/claims (real layout below), mailbox presence (including `sessionFile: null`) under the
  registry root `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox` (F1; default does **not** follow
  `PI_CODING_AGENT_DIR`/`--agent-dir`), state/auto (`PI_AUTO_AGENT_STATE` > `<agentDir>/state/auto`,
  F2; scans `session-*.json` + `timers/` + `bg/` + `waiting/` incl. v2 envelope entries; `~` is
  not expanded on `PI_AUTO_AGENT_STATE`), pi-hub boot configs, pi-web
  sessiond owner, pan-sync lock, freshness window; declared blind spots. `doctor` prints the
  mailbox root/source and a read-only state/auto inventory. Rename follow-up Phase 1 extends
  matching to both mapping `from` (source) and `to` (target) roots plus planned target session
  paths; see the rename section below.
- `selftest` hidden dev/CI command (temp-dir fixtures only, no network, `--inject-bad` negative
  control), `scripts/check-hardcode.mjs`, `scripts/gate.sh`.

## MVP-1 (this release, transactional write path)

Implemented:

- Sessions-scoped lock derived from `sha256(canonical(sessionsDir)).slice(0,16)` under
  `<state-dir>/lock/<hash>/` plus host-local shared mirror so different `--state-dir` values still
  exclude on the same sessions tree; dead-holder reclamation with graveyard + audit log. Same-host
  live holders are never reclaimed by age; a fresh holder-missing lock dir has a grace window
  (mkdir/write race) and failed holder writes never recursively delete another owner's lock.
- `recoverUnfinished` filters transactions by their recorded `sessionsDir` (shared state dir across
  agent dirs) and quarantines empty-journal tx dirs under `<state-dir>/quarantine/` instead of
  blocking every future apply; `createTx` writes the `begin` event atomically with journal creation.
- `apply`: default dry-run (zero writes, no state/lock); real writes require `--yes` or
  `--plan <file> --yes`. Flow: lock -> recover unfinished tx -> plan/checksum -> target conflicts
  -> source hash/size/mtime drift -> path/symlink safety -> free-space -> mandatory full liveness
  re-scan (`/proc` + pointers + freshness) -> tx WAL journal -> top rewrite tmp+fsync+rename ->
  paired companion staging/rename (nested header rewrite, transcript verbatim, cross-FS copy,
  no symlink following) -> bucket-level artifacts staging/rename only when whole bucket migrates
  -> remove sources -> done. Every migrated file preserves source `mode`/`mtime`/`atime`
  (pi-hub derives session `updatedAt` and ordering from file `mtime`; D12). Write-phase failures
  attempt recovery and exit 6 with tx id; check both the original failure and the recovery result.
- Journal events: `begin`, `stage`, `header-backup` (target `headerByteStart`/`headerByteEnd`,
  `origHeaderBytes`, `sourceSize`/`sourceMtimeMs`/`sourceAtimeMs`/`writtenSize`/`writtenSha256`/
  `nonHeaderSha256`), `commit-file`,
  `stage-companion`, `companion-file-staged`, `commit-companion`, `stage-artifacts`,
  `artifact-file-staged`, `commit-artifacts`, `remove-source*`, `done`. Six-branch `recover`
  decision table with branch audit and torn-journal refusal.
- Before the first `remove-source*`, recovery plans the whole move without writing. It reconciles
  the v1 metadata and WAL paths, verifies the original or retired source, and checks the staging
  or renamed output. Top and rewritten nested bytes use `header-backup` write digests (also
  recorded with `--backup none`); verbatim children use the source manifest. Unlisted entries,
  even empty subdirectories not represented by manifest paths, cannot be discarded. A stage
  record alone does not authorize deleting an unknown partial file. Missing or conflicting
  evidence stops automatic recovery before cleanup. Once removal has started, the separate
  completion branch applies. `remove-refused` preserves both sides for manual reconciliation.
- `verify` (read-only): V1 target bucket location, V2 header cwd, V3 identity (basename + id),
  V4 no duplicate sessionId anywhere in sessions tree (copy mode exempt + advisory), V5 target
  basename <= 255 bytes, V6 companion/nested/artifacts fidelity + orphan not moved; advisories
  include symlink intermediate layer and parent-ref notes. Exit 0/7.
- `rollback --tx <id>`: takes the same sessions-scoped lock as apply, validates task/companion
  paths stay within sessionsDir, verifies `origHeaderBytesSha256` when present, refuses an
  unfinished earlier rollback (`rollback-begin` without `rollback-done`), and uses three-state per file (`clean` / `append-only` / `refuse`), default policy
  `refuse`; `--rollback-policy append` restores the recorded header byte range in place and
  preserves/shifts appended bytes (length = original + N, E1). Covers top-level + nested headers,
  in-place nested headers (scope `inplace`, `rollback-inplace`), paired companion dirs, and
  bucket-level artifacts; refuses without touching disk on any non-clean file; writes
  `partial-rollback`/`rollback-done` journal records. Clean rollback restores original `mtime` from
  `header-backup.sourceMtimeMs`; append-only rollback keeps the newer target `mtime` so appended
  content is not made older. Exit 0/7.

## Built-in optional residual repair (MVP, opt-in)

`lib/residual.mjs` is a pure read-only classifier over the scan inventory:
`classifyResiduals({inventory, mappings, artifactsByBucket})` builds a cross-bucket top-level stem
index and emits deterministic residual entries (`orphan-companion-dir`, `unparsable-header`,
`nested-parent-dangling`, `artifact-partial`) with stable `residualId` (`class` + `path` hash),
`reason`, `candidateTarget`, repairability/risk metadata. No new top-level command is added.

- CLI: `scan --residual` (read-only report), `plan --residual` (`residuals[]`), and repair
  selection flags `--repair <class>` / `--repair-id <id>` / `--repair-all`. Default flags off keep
  output and `planChecksum` byte-for-byte compatible; `planChecksumInput` includes
  `residualSelection`/`residualRepairs` only when present.
- MVP repair: `orphan-companion-adopt` and `nested-inplace-rewrite` (MVP-b). Orphan adopt is
  eligible when the orphan companion dir's stem is unique across the whole tree, its parent
  top-level session is `already-migrated` in the mapped target bucket, and the target dir does not
  exist. The whole dir moves in apply Phase 1.5 using existing companion journal events
  (`stage-companion`/`companion-file-staged`/`commit-companion`/`remove-source-companion`); no new
  journal event type and no synthetic `move` item. Meta stores `residualRepairs`; repaired orphan
  conflicts get `resolvedBy` and are excluded from `orphanCompanions`, so verify V6 does not treat
  the moved dir as a must-stay orphan.
- Nested rewrite inside adopted companion dirs (MVP-a): `classifyResiduals` annotates every nested
  header in an adoptable orphan dir with `cwd{from,to}`, `parentSession{from,to}`, `parentRef`,
  `rewriteEligible`, `reportOnlyReason` and `candidateTarget`. Eligibility requires: header status
  `header` with no `keyAmbiguous`/`missingHeaderCwd`; nested cwd mapped (or reverse-mapped/already at
  target cwd); dangling parent resolved to an existing clean already-migrated parent header in its
  target bucket (parent basename unique tree-wide, parent source dir equal to the mapped old bucket);
  no target-bucket encoding collision; nested->nested parents inside the same dir are retargeted to
  the adopted path. Any ambiguity keeps the nested file verbatim and report-only. A repairable
  `nested-parent-dangling` residual carries `candidateTarget`, `repairable: true`,
  `repairClass: orphan-companion-adopt` and `ownerResidualId`; selecting it (by id, class, or
  `--repair-all`) selects the owning orphan adopt once. `planChecksum` folds each repaired nested
  entry's `cwd`/`parentSession`/`parentRef`/`rewriteEligible`/hashes into the canonical input (only
  when `residualRepairs` exist; default plans are byte-identical). `plan`/`apply` liveness
  `sessionPaths` include to-be-rewritten nested source/target paths; `apply` drift checks nested
  source hashes and top-level migrated parent targets (nested->nested targets are created by the
  same transaction). `apply` Phase 1.5 stages the dir, rewrites only eligible nested headers via
  `rewriteHeaderLine` (token-level, `nonHeaderSha256` enforced, `mode`/`mtime` preserved), writes
  `header-backup` with `scope=nested` + `residualId` before `commit-companion`, then renames. `verify`
  V6 reuses `verifyCompanionDir`/`verifyNestedFile` against the rewritten `cwd`/`parentSession` and
  `nonHeaderSha256`; clean rollback restores original nested bytes/mtime/mode, and
  `--rollback-policy append` restores the header range while preserving appended bytes.
- In-place nested header rewrite (MVP-b, `nested-inplace-rewrite`): a `nested-parent-dangling`
  residual whose nested file location is stable (paired companion dir of an `already-migrated`
  top-level session, or orphan dir already in the mapped target bucket) is eligible when the same
  determinism checks hold: clean `header`, no `keyAmbiguous`/`missingHeaderCwd`, mapped/reverse-
  mapped cwd, dangling parent resolved to an existing clean already-migrated parent target (unique
  basename tree-wide, source dir matching mapped old bucket), no bucket encoding collision. The
  repair targets `target == source`: `class: "nested-inplace-rewrite"`, `sourcePath == targetPath`,
  `inplace: true`, `header{cwd,parentSession}`, `nestedSessions[]` with
  `sourceSha256`/`nonHeaderSha256`, `sourceSize`/`sourceMtimeMs`. `planChecksumInput` folds the
  in-place fields (`inplace`, `sourcePath`/`targetPath`, `sourceSize`/`sourceMtimeMs`,
  `header{cwd,parentSession}`, repair `hashes`) only when present; default inputs stay
  byte-identical. `plan`/`apply` liveness includes the nested path. `apply` Phase 1.6 re-checks
  `sourceSha256` before writing (drift exits 5), stages a same-directory tmp with
  `writeRewrittenFileRaw` (`nonHeaderSha256` enforced, `mode`/`mtime` preserved), always stores the
  original header in tx `headers/*.orig` + `header-backup` (`inplace: true`, `scope: "nested"`,
  `sourceSha256`/`sourceSize`/`sourceMtimeMs`/`sourceAtimeMs`/`sourceMode`, even with
  `--backup none`), journals `inplace-stage` -> `header-backup` -> `inplace-commit`, then renames
  over the source (no move/remove events). `recover` decision table: staged tmp without commit ->
  delete tmp; committed with target `sha256 == writtenSha256` -> restore original header byte range
  and mtime via `writeReplacedRange`; committed but target still equals original `sourceSha256` ->
  delete tmp (rename never happened); any other state -> `RecoverDecisionError` without writes.
  Rollback adds scope `inplace` and `rollback-inplace` journal events, reusing the clean/append/
  refuse three-state logic (`writeReplacedRange`); verify V6 checks the rewritten header and does
  not treat the in-place source as a leftover migration dir.
- Blocked/report-only in MVP: `target-companion-exists` blocks selection/apply (exit 3, no
  overwrite); stem ambiguity, unparsable headers, ineligible nested rewrites (multi-candidate
  parent stem, missing target parent, ambiguous header, unmapped cwd, encoding collision) and
  non-stable nested locations are report-only; manifest/nested/parent drift blocks apply (exit 5);
  `artifact-partial` is report-only.

Deferred:
- **Phase 2**: `--backup copy`, `--keep-source`, `--prune-tx`/`--prune-sources`, `recover`
  command surface, `--concurrency`, `subagent-artifacts` by `parentSessionId`, `--dangling`,
  `--include-stray`, `--include-bad`, full `/proc` completeness, `target-has-project-sessiondir`,
  `--rollback-policy append` opt-in, Windows.
- **Residual follow-ups**: `artifact-partial` splitting by `parentSessionId` is deferred; top-level
  in-place header rewrite remains out of scope (same-bucket top-level rename stays blocking).
- **Phase 3**: optional `/find-old-sessions` extension command, external TUI, custom sessionDir
  header-only opt-in (`--rewrite-custom-session-dir-headers`), docs cross-link with pi-relay.

## Audit cross-inclusion F1-F4 (2026-12-24)

Derived from an independent read-only plugin audit; no plugin dependency is
imported and no plugin was changed.

- **F1 mailbox root:** `resolveMailboxDir({env,homeDir})` = `PI_MAILBOX_DIR` (non-empty) >
  `join(homeDir, ".pi", "agent", "mailbox")`; default deliberately ignores
  `PI_CODING_AGENT_DIR` / `--agent-dir`. Preflight scans `<mailbox>/presence`; doctor reports the
  root and source (`env:PI_MAILBOX_DIR` / `default`). Fixtures use a fake `HOME` or
  `PI_MAILBOX_DIR`; old `<agent-dir>/mailbox` is not the root.
- **F2 state/auto:** root `PI_AUTO_AGENT_STATE` (non-empty) > `<agentDir>/state/auto`.
  `PI_AUTO_AGENT_STATE` is literal, matching `pi-auto-core` `autoRoot()`: no `~` expansion (a
  relative value resolves against process cwd); only `PI_MAILBOX_DIR` expands `~`. Scanned:
  top-level `session-<pid>.json`, `timers/*.json`, `bg/*.json`, `waiting/*.json`. Real v2
  envelopes `{v,pid,procStart,entries:[{...cwd,sessionId,sessionFile}]}` (timers/bg) and
  `{contractVersion:3,pid,procStart,sessionId,entries}` (waiting/<pid>.json) are matched on the
  envelope plus every `entries[]` candidate; pid comes from `record.pid`, procStart check
  unchanged, legacy flat records still work. Live pid with matching sessionId/cwd/sessionFile
  blocks. Full surface: `next/sha256(cwd).slice(0,8).json`, `takeover/`, `audit.log`,
  `boot-consumed/`, `boot-done/`, `heartbeat/`, `timers/*.json.bad`,
  `waiting/by-session/<sessionId>.json`. `waiting/by-session/` is the offline waiting source and
  is not scanned by preflight (no pid; only the online `waiting/<pid>.json` projection can
  signal a live holder). `audit.log`/`boot-consumed/`/`boot-done/`/`heartbeat/`/
  `timers/*.json.bad`/`waiting/by-session/` are inventory-only in doctor (contents never
  scanned; `boot-done` counts files, `boot-consumed` counts directories, both `files` and `dirs`
  are reported). `next/` markers are cwd-hash keyed and are not rewritten by rehome, so
  migration leaves them orphaned. They are reported as non-blocking advisory
  `auto-next-marker-orphan` in plan/doctor, never blocking.
- **F3 corrected references:** session-spawn state is written/consumed by
  `pi-peer-agent/src/state.mjs` (old `pi-taskboard/pump.mjs` reference is obsolete/historical);
  taskboard uses `tasks` as primary, while `task_members` remains a historical schema legacy with
  no callers. `state/auto` inventory is complete as above. Rehome only reports these surfaces.
- **F4 session-integrity:** skip `owners/<key>.lock/` and `owners/lock-steals.log`. A live
  `viewer` pointer or `follower` claim is an `integrity-reader` advisory, not writer evidence.
  Matching `owner`, `session`, `follower-writing` and unrecognized modes still block.

## Rename follow-up Phase 1 (2026-12-25)

The rename-specific decisions below build on the existing move pipeline (no new top-level
command, default plan/apply output and `planChecksum` unchanged):

- **Target-root liveness.** `collectLiveness` builds `sourceRoots` from `mappings[].from` and
  `targetRoots` from `mappings[].to`; `/proc` cwd, mailbox presence, state/auto, session-integrity
  and pi-hub boot refs match either root, and process/session paths also match planned target
  session paths (`targetSessionPaths`). Live entries carry `scope` (`source`/`target`/`both`, or
  `session-id`/`process`) and `matchedRoot`, and `detail` tags source/target roots; `liveness.roots.mapped`
  exposes both root arrays. `plan` still exits 5 only with `--fail-on-live`; `apply` still re-runs
  preflight and exits 5 on a blocking match. Process cwd matches require Pi; a matching
  `--session` ID or path also counts outside the mapped roots. `--resume` alone does not
  identify a session. Boot entries with a missing cwd are advisory.
- **Target-bucket merge advisory.** When the target bucket already contains sessions whose header
  `cwd` equals the mapped new cwd, `plan` adds a non-blocking advisory conflict
  `target-bucket-has-new-cwd-sessions` (`advisory: true`, `count`, `examples[]`, deduped per bucket)
  and apply merges normally. Duplicate `sessionId` in that bucket remains blocking:
  `target-bucket-duplicate-session-id` is a blocking plan/apply conflict (in
  `BLOCKING_APPLY_CONFLICTS`), and verify V4 is unchanged. `--allow-bucket-collision` remains only
  for buckets hosting other cwds (`target-bucket-other-cwd`).
- **Same-bucket in-place rename stays blocking.** Renames whose old/new cwd encode to the same
  bucket (e.g. `a-b -> a:b`, where both `-` and `:` encode to `-`, or case-only renames on
  case-insensitive filesystems) produce `targetPath == sourcePath` and remain blocking
  `target-equals-source` (plan/apply exit 3, zero writes). Top-level in-place header rewrite is
  explicitly not implemented; the opt-in MVP-b `nested-inplace-rewrite` repair only rewrites nested
  session headers whose file location is already stable, never top-level session files.
- **Swaps/chains stay exit 3.** `a -> b` with `b -> a` (or `a -> b`, `b -> c`) remains
  `mapping-chain-ambiguous` (exit 3). Docs give a two-step temporary-path procedure (each run
  single-hop) instead of adding a one-shot swap operation.
- **Custom sessionDir remains skip/report-only.** `skip-custom-session-dir` + `custom-session-dir`
  report conflict are unchanged; header rewrite for custom session dirs remains a Phase 3 opt-in
  (`--rewrite-custom-session-dir-headers`).

Tests in `test/rename-decisions.test.mjs` use `mkdtemp` fixtures only and cover: forged `/proc`
plus presence/state-auto/hub-boot pointing at the target cwd (blocking, `scope` source vs target),
target-bucket merge advisory (non-blocking) and duplicate-id blocking, same-bucket blocking with
zero writes, swap/chained mapping exit 3, custom sessionDir report-only, and README/design docs.

## Test classification (E4)

Fixture-verifiable in MVP-0: D1 header token/ambiguity/missing cwd/CRLF, D5 mapping chain/cycle,
D7 planChecksum drift basis, D11 negative control/empty-fixture SKIP, E2 moveMapSource, R1–R4,
R14 mismatch reporting, R16 orphan report, dry-run zero-write snapshot.

Real-machine gray-observation only (not claimed covered by selftest): D2 recover breakpoints,
D3 multi-state lock reality, D4 sources/ disk usage, D12 real directory permissions/symlink
behavior. These land with MVP-1/Phase 2 and are observed during gray rollout.

## Known internal choices (documented for MVP-1 continuity)

- `--from/--to` defaults to `exact`; `--from-root/--to-root` is `subtree`; map files default mode
  is `exact` unless specified.
- `--mode copy` in MVP-0 only previews `copy-mode-duplicate-id` warnings (no writes).
- `nonHeaderSha256` hashes bytes after the header line terminator; `plannedTargetSha256` hashes
  prefix + rewritten header line + tail.
- `plan` exits 0 for per-item header conflicts (skipped + reported in `conflicts`); exit 3 is
  reserved for mapping-level conflicts; `--fail-on-live` opts into exit 5.
