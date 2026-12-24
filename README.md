# pi-session-rehome

Offline CLI that migrates **pi session ownership** after a directory rename or move: it reads an
`old cwd -> new cwd` mapping and rewrites only the session JSONL header metadata fields
(`cwd` / `parentSession`), relocates the session bucket and its paired companion directory.
It is **not** a pi plugin: it never starts pi, never loads extensions, never touches the network,
and never writes `~/.pi/agent` except the migration targets during an explicit `apply` run.

Current release: **MVP-1**. `scan` and `plan` are read-only; `apply` executes a transactional
migration (default dry-run; real writes require `--yes` or `--plan <file> --yes`), and `verify` /
`rollback` complete the loop. The hidden dev/CI `selftest` works only in temp dirs.

> **rollback-window:** 目标文件被 pi 打开后只能 append 或拒绝；需要长期回滚请用 --keep-source 或 --backup copy
>
> Default `apply` is `--mode move --backup header`; clean rollback is only possible while the
> target file has not been opened by pi. See "Rollback window warning" below before running a real
> migration.

## Install

Requires Node.js **>= 22.19** on Linux or macOS. Zero runtime dependencies, no build step.

```bash
# install globally (provides the `pi-session-rehome` command)
npm install -g pi-session-rehome
pi-session-rehome --version
pi-session-rehome --help

# or run once without installing
npx pi-session-rehome --help
```

The examples below assume `pi-session-rehome` is on `PATH`. When running from a checkout without
installing, use `node bin/pi-session-rehome.mjs` in place of `pi-session-rehome`.

Default locations follow pi itself: `--agent-dir` defaults to `$PI_CODING_AGENT_DIR` or
`~/.pi/agent`, so the common case needs no path flags:

```bash
pi-session-rehome scan --by-claimed-cwd
pi-session-rehome scan --doctor
```

## Quick start (read-only, MVP-1)

```bash
# inventory only (no writes anywhere)
pi-session-rehome scan --json --sessions-dir /path/to/agent/sessions

# report mismatched buckets grouped by claimed cwd (never auto-claims)
pi-session-rehome scan --sessions-dir /path/to/agent/sessions --by-claimed-cwd

# doctor alias: paths/disk/lock/journal/liveness panel (read-only)
pi-session-rehome scan --doctor --json --agent-dir /path/to/agent

# plan a mapping (read-only; prints JSON summary + planChecksum)
pi-session-rehome plan --json \
  --agent-dir /path/to/agent \
  --from /old/app --to /new/app
pi-session-rehome plan --print-checksum-input \
  --agent-dir /path/to/agent --from-root /old/root --to-root /new/root

# mapping file (JSON or TSV)
pi-session-rehome plan --json --agent-dir /path/to/agent --map mappings.json
```

First-screen help lists exactly five commands: `scan`, `plan`, `apply`, `verify`, `rollback`.
`scan --doctor` is the doctor alias; `selftest` is dev/CI-only and appears only in `--help --all`.

## Apply / verify / rollback usage (MVP-1)

```bash
# 1) review a plan (read-only) and save it
pi-session-rehome plan --json --agent-dir /path/to/agent \
  --from /old/app --to /new/app > /tmp/plan.json

# 2) dry-run apply (default without --yes; writes nothing anywhere)
pi-session-rehome apply --agent-dir /path/to/agent \
  --from /old/app --to /new/app

# 3) real apply (lock -> recover unfinished tx -> drift check -> re-run liveness preflight ->
#    journaled writes -> source removal -> done); prints txid
pi-session-rehome apply --yes --ignore-fresh --json \
  --agent-dir /path/to/agent --state-dir /path/to/state \
  --from /old/app --to /new/app > /tmp/apply.json

# or execute a reviewed plan file (checksum verified; source drift still rechecked -> exit 5)
pi-session-rehome apply --plan /tmp/plan.json --yes --ignore-fresh

# 4) verify V1-V6 read-only (exit 0 pass / 7 fail)
pi-session-rehome verify --tx <txid> --agent-dir /path/to/agent --state-dir /path/to/state
pi-session-rehome verify --plan /tmp/plan.json --agent-dir /path/to/agent
pi-session-rehome verify --agent-dir /path/to/agent --from /old/app --to /new/app

# 5) rollback (three states: clean / append-only / refuse; default refuses append-only)
pi-session-rehome rollback --tx <txid> --agent-dir /path/to/agent --state-dir /path/to/state
pi-session-rehome rollback --tx <txid> --rollback-policy append \
  --agent-dir /path/to/agent --state-dir /path/to/state
```

`apply` options: `--yes/-y`, `--plan <file>`, `--mode move`, `--backup header|none`,
`--prune-empty-buckets`, `--min-free-bytes <n>`, `--fresh-window <sec>`, `--ignore-fresh`,
`--allow-bucket-collision`, `--allow-mismatched-dirs`, `--json`, `--quiet`, `--verbose`.
`--mode copy` is preview-only in `plan`/`verify` (exempts V4 with `copy-mode-duplicate-id`);
`--keep-source`, `--backup copy`, `--prune-tx`, `--include-stray`, `--include-bad` are Phase 2.

Exit codes: `0` success/nothing-to-do; `2` usage/mapping error; `3` mapping/target conflict (no
writes); `4` lock held by a live process; `5` apply preflight hit live activity/freshness/drift
(no writes); `6` write transaction failed (auto-rolled-back or recoverable, tx id reported);
`7` verify/rollback precondition or rule failure.

Transaction layout: `<state-dir>/tx/<txid>/{meta.json,journal.jsonl,headers/*.orig}`.
The lock directory is `<state-dir>/lock/<sha256(canonical(sessionsDir)).slice(0,16)>/` and is also
mirrored in a host-local shared scope so two processes using different `--state-dir` values still
mutually exclude on the same `sessionsDir` (dead holders are reclaimed into a graveyard and
audited). Every journal record is appended + fsynced before the filesystem change it describes;
`recover` follows the six-branch decision table and never guesses on torn journals. `apply`
automatically recovers unfinished transactions before applying.

## Timestamp preservation (hub ordering)

`apply` preserves source file `mode` and `mtime` (and `atime`) for every migrated file: top-level
sessions, nested sessions, companion files and bucket-level `subagent-artifacts`. `pi-hub` derives
session `updatedAt` from the session file's `mtime` and sorts the list by it descending; resetting
`mtime` to migration time would make every old session look "edited now" and scramble ordering.
`header-backup` journal records `sourceMtimeMs`/`sourceAtimeMs` for rollback: clean rollback
restores the original mtime, while `--rollback-policy append` keeps the newer current target mtime
so appended conversation content is not made older. Directory mtimes are not part of this
ordering contract.

## Read-only honesty boundary

- `scan`, `plan`, `verify`, `scan --doctor` and `selftest` **never create, modify or delete any
  file**, and `selftest` works exclusively in `mkdtemp` temp directories (it never reads real
  `~/.pi/agent`). `apply --dry-run` (the default without `--yes`) also writes nothing anywhere.
- Real `apply` only writes under the chosen `--sessions-dir` targets and `--state-dir` tx/lock
  areas; `rollback` only writes under those plus the recorded source paths. Tests always use
  `mkdtemp` fixtures with explicit `--sessions-dir`/`--state-dir`/`--agent-dir` and liveness dirs.
- `plan` reads pointer files for its liveness panel (`session-integrity/owners|claims`,
  `mailbox/presence` under the registry root, `state/auto` top-level + `timers|bg|waiting`
  (v2 envelope entries included),
  pi-hub `boot-sessions.json`, `~/.pi-web/sessiond-owner.json`, pan-sync lock,
  `/proc/<pid>/{cwd,cmdline}`) but **only reads**. `plan` does **not** exit `5`
  because of live signals (it reports them); pass `--fail-on-live` to opt in to exit `5`.
- `scan --doctor` prints the resolved `mailbox` root and source (`PI_MAILBOX_DIR` = `env:PI_MAILBOX_DIR`,
  otherwise `~/.pi/agent/mailbox` = `default`), the `autoState` root (`PI_AUTO_AGENT_STATE` >
  `<agent-dir>/state/auto`, literal without `~` expansion), read-only state/auto inventory, and the session-integrity conservative
  blocking policy.
- Liveness has declared blind spots: `--no-extensions` sessions (no presence/owner/claim
  pointers), non-local/NFS clients, new pi processes started between plan and apply, and missing
  `/proc` on macOS/other platforms (reported as `process-scan-unavailable`).
- `plan` does not replace apply-time drift checks (item `sourceSize`/`sourceMtimeMs`/hashes are the
  drift basis for MVP-1).

## Liveness path rules and audit cross-inclusion (F1-F4)

These rules mirror the real plugin layouts without importing any plugin code (audit
cross-inclusion F1-F4, 2026-12-24):

- **Mailbox root (F1):** `PI_MAILBOX_DIR` (non-empty) wins, otherwise
  `~/.pi/agent/mailbox`. It deliberately does **not** follow `PI_CODING_AGENT_DIR` or
  `--agent-dir`; a custom agent dir still checks the registry mailbox root. `doctor` prints the
  resolved root and its source (`env:PI_MAILBOX_DIR` or `default`). Tests use a fake `HOME` or
  `PI_MAILBOX_DIR` so they never read the real `~/.pi/agent`.
- **state/auto (F2):** root is `PI_AUTO_AGENT_STATE` (non-empty) > `<agent-dir>/state/auto`.
  Matching `pi-auto-core`'s `autoRoot()`, `PI_AUTO_AGENT_STATE` is used literally with **no `~`
  expansion** (and a relative value resolves against the current process cwd); only the mailbox
  side (`PI_MAILBOX_DIR`) expands `~`. Preflight scans top-level `session-<pid>.json` plus
  `timers/*.json`, `bg/*.json` and `waiting/*.json`. Real `timers/<pid>.json` and
  `bg/<pid>.json` are v2 envelopes `{v,pid,procStart,entries:[{...cwd,sessionId,sessionFile}]}`
  (and `waiting/<pid>.json` is `{contractVersion:3,pid,procStart,sessionId,entries}`): pid comes
  from the envelope `record.pid` (procStart checked as before), and matching checks both the
  envelope itself and every `entries[]` candidate for sessionId/sessionFile/cwd. Legacy flat
  records still match. A live pid matching a planned session is a blocking `live-auto` signal.
  The complete state/auto surface also contains `next/sha256(cwd).slice(0,8).json`,
  `takeover/`, `audit.log`, `boot-consumed/`, `boot-done/`, `heartbeat/`,
  `timers/*.json.bad`, and `waiting/by-session/<sessionId>.json`. `waiting/by-session/` is the
  offline cross-process waiting source and is **not scanned by preflight** (it has no pid;
  only the online `waiting/<pid>.json` projection can indicate a live holder). `audit.log`,
  `boot-consumed/`, `boot-done/`, `heartbeat/`, `timers/*.json.bad` and `waiting/by-session/`
  are **inventory-only in doctor** (contents are never scanned; `boot-done` is counted by files,
  `boot-consumed` by directories, both `files`/`dirs` are reported). `next/` markers are
  cwd-hash keyed and are **not rewritten** by rehome, so after a cwd move they become orphans.
  They are reported as a non-blocking advisory (`auto-next-marker-orphan`) in `plan` and
  `doctor`, never a blocking signal.
- **session-integrity real layout (F4):** `owners/<key>.owner.json`,
  `owners/<key>.lock/` (critical-section directory), `owners/lock-steals.log`, and claims named
  `<key>-<pid>[-instance].json`. Preflight skips `owners/<key>.lock/` directories and
  `owners/lock-steals.log` (they are not pointers), supports the real claim filename shape, and
  keeps **deliberate conservative blocking** for live matches: owner pointer `mode: owner|viewer`
  and claim roles `session|follower-writing|follower|viewer` all block. `viewer`/`follower` are
  non-writers in the plugin, but rehome does not relax them because the cost of a false negative
  (migrating a session another live process may still touch) is higher than a false positive;
  `doctor` and `plan` state this policy explicitly.
- **Other data-plane references (F3, corrected):** `state/session-spawn/spawns/<id>.json` is
  written/consumed by `pi-peer-agent/src/state.mjs` (the old `pi-taskboard/pump.mjs` reference is
  obsolete/historical). In `state/taskboard`, `tasks` is the live source; `task_members` remains in
  the schema as historical legacy with no active callers. Rehome only reports these surfaces
  (never rewrites them).

## What plan does (MVP-0 semantics)

- Bucket encoding copies pi's `getDefaultSessionDirPath` formula exactly:
  `--` + lexically resolved cwd with a single leading separator removed and `/`, `\`, `:` mapped
  to `-` + `--`. No new encoding is invented; collisions (`/a/b-c` vs `/a-b/c`) are detectable.
- Two normalization families stay separate: lexical `resolvePath` for cwd/buckets/mappings, and
  realpath (`canonPath`) for `parentSession` tree keys. `plan` warns when a mapped cwd's realpath
  differs from its lexical path (symlinked cwd), without introducing realpath into prefix-boundary
  or bucket-encoding decisions.
- Platform scope: **MVP-0 targets Linux/macOS**. Upstream's win32 shell-path normalization (and
  other Windows-specific path forms) is intentionally omitted; Windows support is deferred to
  Phase 3. See `lib/paths.mjs` comments.
- Custom session dirs (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or a project `.pi/settings.json`
  `sessionDir`) are orthogonal and skipped by default (`skip-custom-session-dir`, report only).
  `PI_CODING_AGENT_SESSION_DIR` does not replace the default `<agent-dir>/sessions` bucket root;
  only an explicit `--sessions-dir` override does. A target project's `.pi/settings.json`
  `sessionDir` is detected as an advisory warning (`target-has-project-sessiondir`, non-blocking
  in MVP-0; Phase 2 will block).
- Header discovery mirrors pi: skip blank/malformed lines, take the first parseable entry; a valid
  header is `type === "session"` with string `id`; scan limit is 1 MiB (`header-scan-limit`).
  Difference from upstream: past 1 MiB pi falls back to an unbounded full read, while this tool
  reports `header-scan-limit` and skips the file instead of reading unboundedly (design §5.2 item 7).
- Header rewriting (D1) is a JSON token-level scanner: only top-level `cwd`/`parentSession` value
  byte ranges are located. Duplicate keys or escaped key spellings (`\u0063wd`) are reported as
  `header-key-ambiguous` and skipped; missing `cwd` is `missing-header-cwd`. Nested same-name keys,
  strings containing `"cwd"`, 20-digit integers and `\u` escapes are preserved byte-for-byte.
- `parentSession` is looked up in `moveMap` by canonical source path (R1). Four states are
  reported: `parent-moved`, `parent-stays`, `parent-dangling`, `parent-outside-root`; a child that
  stays while its parent moves is listed in `parentRefs.childrenLosingParent` and is **not**
  rewritten by default.
- Nested sessions inside a paired companion dir have their `cwd` mapped by **their own cwd** (R3),
  not copied from the parent. Non-session `.jsonl` (`*_transcript.jsonl`) is counted as
  `transcriptsUntouched` and never parsed or rewritten.
- Orphan companion dirs (no paired top-level `.jsonl`) are **reported only** (`orphan-companion-dir`),
  never moved. Bucket-level `subagent-artifacts` is only counted when the whole bucket migrates;
  partial buckets report `artifact-partial`.
- `plan` includes `schema: "pi-session-rehome.plan/v2"`, items with
  `sourceSize/sourceMtimeMs/hashes/moveMapSource`, `liveness{checked,coverage,blindSpots,live}`,
  `parentRefs`, `mismatchGroups`, `conflicts`, and `planChecksum`.
- `planChecksum` canonical input is fixed: `{schema, agentDir, sessionsDir, mappings, items}` with
  `{sessionId, sourcePath, targetPath, status, sourceSize, sourceMtimeMs, hashes:{sourceSha256,
  nonHeaderSha256}}`; keys sorted lexically, items sorted by `sourcePath`; `generatedAt`, `warnings`,
  `summary`, `liveness`, `conflicts` are excluded.
- Exit codes: `0` success; `2` usage/mapping errors; `3` mapping conflicts
  (`overlapping-mappings`, `mapping-chain-ambiguous`); `5` only with `--fail-on-live` (or in MVP-1
  apply). Per-item header conflicts are reported and skipped, not exit 3.

## Honest deviation from upstream semantics (R9)

Upstream pi documents: *"Each session records the working directory it was created in and never
changes it"* (`docs/sessions.md:16`), and PR #11975 states *"The session file is never rewritten"*.
This tool **deliberately deviates** from that explicit rule: it rewrites the session header
`cwd`/`parentSession` and moves bucket files. Reason: the official UI path (Continue / Fork /
Cancel) is not practical for batch migration of many sessions after a directory rename. The
deviation is bounded: only header metadata fields change, all non-header bytes are preserved
verbatim, and the design includes header-level rollback. This tool is not an officially endorsed
pi feature. It is also orthogonal to project-level `sessionDir`: files in a custom session dir are
skipped and only reported in MVP-0.

## Rollback window warning (R13)

> `rollback-window: 目标文件被 pi 打开后只能 append 或拒绝；需要长期回滚请用 --keep-source 或 --backup copy`

Default `apply` behavior is `--mode move` + `--backup header`. Rollback is only clean while
the target file has not been opened by pi. Opening a session in pi may append a trailing newline,
append a `thinking_level_change`, or rewrite the file (header `version < 3`), after which rollback
can only be append-only (`--rollback-policy append`) or refuse. For long-term/unconditional
rollback use `--keep-source` (pristine copies under `state/tx/<txid>/sources/`) or `--backup copy`;
both consume disk space (~2x the migrated set). `plan` prints this line on every run.

## Layout

```
bin/pi-session-rehome.mjs
lib/         paths, header, mapping, scan, preflight, plan, doctor, apply, verify, rollback,
             lock, tx, fsutil, selftest, fixtures, snapshot
test/        node:test suites using mkdtemp fixtures (never real ~/.pi/agent)
scripts/     check-hardcode.mjs, check-pack.mjs, gate.sh
docs/design.md, docs/development.md
docs/design/ design archive (sources/hashes in docs/design/README.md)
```

Zero runtime npm dependencies (Node built-ins only), ESM, Node >= 22.19. The published npm
package contains `bin/`, `lib/`, `LICENSE`, `README.md`, `docs/design.md` and
`docs/development.md`; local design archives and session transcripts are not published.

## Environment overrides

All defaults work with a standard pi install. These variables override non-default layouts:
`PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `PI_MAILBOX_DIR`, `PI_AUTO_AGENT_STATE`,
`XDG_STATE_HOME`, plus `PI_SESSION_REHOME_PROC_DIR`, `PI_SESSION_REHOME_HUB_DIR`,
`PI_SESSION_REHOME_PI_WEB_DIR`, `PI_SESSION_REHOME_PAN_SYNC_DIR`. Matching CLI flags
(`--agent-dir`, `--sessions-dir`, `--state-dir`, `--proc-dir`, `--hub-dir`, `--pi-web-dir`,
`--pan-sync-dir`) take precedence over environment variables.

## Gate

```bash
bash scripts/gate.sh        # check-hardcode + check-pack + node --test + selftest + controls
npm test
pi-session-rehome selftest
```

Gate treats any non-zero exit, `FAIL`, `SKIP`, skipped/cancelled/todo tests as red. The negative
control step runs `selftest --inject-bad`, which must fail; if it ever passes, the gate is red.
The SKIP self-proof step runs `selftest --inject-skip`, which must emit a real `SKIP` line and
exit non-zero (SKIP never counts as green). Contributor workflow, fixture conventions and review
handoff are documented in `docs/development.md`.

## Design references

- Design archive (`docs/design/README.md`): `v1-draft.md`, `v2.md`, `v3.md`, `v3-report.md`,
  `review.md`, `upstream-research.md`, `audit-cross-review.md`
- Local summary and MVP-0 vs MVP-1 scope: `docs/design.md`
- Development workflow: `docs/development.md`
