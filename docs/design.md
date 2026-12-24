# Design summary (MVP-0 + MVP-1 implementation notes)

Full design archive lives in `docs/design/` (`v3.md` 1015 lines, `v3-report.md`, `v2.md`,
`v1-draft.md`, `upstream-research.md`, `audit-cross-review.md`, `review.md`; see
`docs/design/README.md` for original sources and hashes). This file is a short pointer summary,
not a copy.

Baseline checked against: local pi source `pi-upstream@3c8a2cc`
(`@earendil-works/pi-coding-agent` 1.7.0). CLI runtime imports zero pi packages.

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
  `--map` JSON/TSV. Validation: absolute paths, no root target, `from != to`, overlap and
  chain/cycle rejection (`overlapping-mappings`, `mapping-chain-ambiguous`, exit 3).
- `plan` (pure read-only): schema `pi-session-rehome.plan/v2`, items with
  `sourceSize/sourceMtimeMs/hashes/moveMapSource`, `liveness` panel, `parentRefs` four states,
  `mismatchGroups`, `conflicts`, `planChecksum` canonical input (`--print-checksum-input`),
  `--fail-on-live` opt-in exit 5. `plan` never exits 5 by default.
- Liveness (read-only): `/proc/<pid>/{cwd,cmdline}` scan (fake-dir testable), session-integrity
  owners/claims (real layout below), mailbox presence (including `sessionFile: null`) under the
  registry root `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox` (F1; default does **not** follow
  `PI_CODING_AGENT_DIR`/`--agent-dir`), state/auto (`PI_AUTO_AGENT_STATE` > `<agentDir>/state/auto`,
  F2; scans `session-*.json` + `timers/` + `bg/` + `waiting/` incl. v2 envelope entries; `~` is
  not expanded on `PI_AUTO_AGENT_STATE`), pi-hub boot configs, pi-web
  sessiond owner, pan-sync lock, freshness window; declared blind spots. `doctor` prints the
  mailbox root/source and a read-only state/auto inventory.
- `selftest` hidden dev/CI command (temp-dir fixtures only, no network, `--inject-bad` negative
  control), `scripts/check-hardcode.mjs`, `scripts/gate.sh`.

## MVP-1 (this release, transactional write path)

Implemented:

- Sessions-scoped lock derived from `sha256(canonical(sessionsDir)).slice(0,16)` under
  `<state-dir>/lock/<hash>/` plus host-local shared mirror so different `--state-dir` values still
  exclude on the same sessions tree; dead-holder reclamation with graveyard + audit log.
- `apply`: default dry-run (zero writes, no state/lock); real writes require `--yes` or
  `--plan <file> --yes`. Flow: lock -> recover unfinished tx -> plan/checksum -> target conflicts
  -> source hash/size/mtime drift -> path/symlink safety -> free-space -> mandatory full liveness
  re-scan (`/proc` + pointers + freshness) -> tx WAL journal -> top rewrite tmp+fsync+rename ->
  paired companion staging/rename (nested header rewrite, transcript verbatim, cross-FS copy,
  no symlink following) -> bucket-level artifacts staging/rename only when whole bucket migrates
  -> remove sources -> done. Every migrated file preserves source `mode`/`mtime`/`atime`
  (pi-hub derives session `updatedAt` and ordering from file `mtime`; D12). Write-phase failures
  auto-roll back and exit 6 with tx id.
- Journal events: `begin`, `stage`, `header-backup` (target `headerByteStart`/`headerByteEnd`,
  `origHeaderBytes`, `sourceSize`/`sourceMtimeMs`/`sourceAtimeMs`/`writtenSize`/`writtenSha256`/
  `nonHeaderSha256`), `commit-file`,
  `stage-companion`, `companion-file-staged`, `commit-companion`, `stage-artifacts`,
  `artifact-file-staged`, `commit-artifacts`, `remove-source*`, `done`. Six-branch `recover`
  decision table with branch audit and torn-journal refusal.
- `verify` (read-only): V1 target bucket location, V2 header cwd, V3 identity (basename + id),
  V4 no duplicate sessionId anywhere in sessions tree (copy mode exempt + advisory), V5 target
  basename <= 255 bytes, V6 companion/nested/artifacts fidelity + orphan not moved; advisories
  include symlink intermediate layer and parent-ref notes. Exit 0/7.
- `rollback --tx <id>`: three-state per file (`clean` / `append-only` / `refuse`), default policy
  `refuse`; `--rollback-policy append` restores the recorded header byte range in place and
  preserves/shifts appended bytes (length = original + N, E1). Covers top-level + nested headers,
  paired companion dirs, and bucket-level artifacts; refuses without touching disk on any
  non-clean file; writes `partial-rollback`/`rollback-done` journal records. Clean rollback
  restores original `mtime` from `header-backup.sourceMtimeMs`; append-only rollback keeps the
  newer target `mtime` so appended content is not made older. Exit 0/7.

Deferred:
- **Phase 2**: `--backup copy`, `--keep-source`, `--prune-tx`/`--prune-sources`, `recover`
  command surface, `--concurrency`, `subagent-artifacts` by `parentSessionId`, `--dangling`,
  `--include-stray`, `--include-bad`, full `/proc` completeness, `target-has-project-sessiondir`,
  `--rollback-policy append` opt-in, Windows.
- **Phase 3**: optional `/find-old-sessions` extension command, external TUI, custom sessionDir
  header-only opt-in (`--rewrite-custom-session-dir-headers`), docs cross-link with pi-relay.

## Audit cross-inclusion F1-F4 (2026-12-24)

Derived from the independent plugin audit (`plugin-audit-20261224`); no plugin dependency is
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
- **F4 session-integrity real layout:** `owners/<key>.owner.json`, `owners/<key>.lock/`,
  `owners/lock-steals.log`, claims `<key>-<pid>[-instance].json`. Preflight skips `.lock/`
  directories and `lock-steals.log`, supports real claim names, and intentionally keeps
  conservative blocking for live matches: owner `mode: owner|viewer` and claim roles
  `session|follower-writing|follower|viewer` all block. `viewer`/`follower` are non-writers in the
  plugin but are not relaxed here (false negative cost > false positive cost); README and doctor
  state this policy.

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
