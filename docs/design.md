# Design summary (MVP-0 implementation notes)

Full design draft v3 lives outside the repo at `/tmp/pi-session-rehome-design-v3.md` (1003 lines).
Review/closure report: `/tmp/pi-session-rehome-design-v3-report.md`. This file is a short pointer
summary, not a copy.

Baseline checked against: local pi source `pi-upstream@3c8a2cc`
(`@earendil-works/pi-coding-agent` 1.7.0). CLI runtime imports zero pi packages.

## MVP-0 (this release, read-only)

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
  owners/claims, mailbox presence (including `sessionFile: null`), state/auto, pi-hub boot
  configs, pi-web sessiond owner, pan-sync lock, freshness window; declared blind spots.
- `selftest` hidden dev/CI command (temp-dir fixtures only, no network, `--inject-bad` negative
  control), `scripts/check-hardcode.mjs`, `scripts/gate.sh`.
- `apply` / `verify` / `rollback` placeholders: exit 2, write nothing.

Deferred:

- **MVP-1**: transactional `apply` (sessionsDir-derived lock, journal/fsync ordering, companion/
  artifacts staging + recover table), `verify` V1–V6, `rollback` three-state + byte-range/append
  shift semantics, paired companion/nested migration execution.
- **Phase 2**: `--backup copy`, `--keep-source`, `--prune-tx`/`--prune-sources`, `recover`
  command surface, `--concurrency`, `subagent-artifacts` by `parentSessionId`, `--dangling`,
  `--include-stray`, `--include-bad`, full `/proc` completeness, `target-has-project-sessiondir`,
  `--rollback-policy append` opt-in, Windows.
- **Phase 3**: optional `/find-old-sessions` extension command, external TUI, custom sessionDir
  header-only opt-in (`--rewrite-custom-session-dir-headers`), docs cross-link with pi-relay.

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
