# pi-session-rehome

Offline CLI for **batch migration of Pi sessions** after a project directory is renamed or moved.
For a single conversation, start with the [Pi 1.12.0 CLI](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/cli.md#sessions):

- **Resume the original:** `pi --continue` opens the latest session for the current directory.
  Use `pi --resume` (Tab for all directories) or `pi --session <path>` to open a specific session
  in its recorded working directory. If that directory is gone, choose **Continue** to use the
  current directory just this once.
- **Fork into another directory:** run `pi --fork <path|id>` from the destination. Pi creates a
  new session ID and keeps the original as `parentSession`. `pi --session <id>` offers to fork
  if the ID matches only in another project.
- **Move one session and keep its ID:** the community extension
  [@clementprevot/pi-session-relocate 0.2.2](https://github.com/clementprevot/pi-session-relocate/blob/3fd078867c3192882438943522e81b12c10d6b13/README.md#bring-a-session-here-with-migrate)
  documents `/migrate` → **Move here** in the destination, or `/move <path>` in the session.

**For a batch move that preserves IDs**, `pi-session-rehome` maps old working directories to new
ones and moves matching sessions and paired companion directories in a journaled transaction.
It never starts Pi, loads extensions or uses the network.

In **MVP-1**, `scan` and `plan` are read-only. `apply` defaults to a dry run; writes require
`--yes`. Use `verify` to check the transaction and `rollback` to undo it.

> Default `apply` behavior is `--mode move --backup header`. Stop writers before migrating and
> run `verify --tx <txid>` before reopening sessions. For a full backup, snapshot the sessions
> tree and state dir before `apply --yes`. See the [rollback window](#rollback-window-warning-r13).

## Why this tool exists (storage background)

pi stores sessions under its **agent dir**, by default `~/.pi/agent` (override with
`PI_CODING_AGENT_DIR` or `--agent-dir`):

```
<agent-dir>/sessions/
  --home-me-old-app--/                         # bucket encoded from the session cwd
    2026-01-01T00-00-00-000Z_<session-id>.jsonl  # one JSONL file per session
    2026-01-01T00-00-00-000Z_<session-id>/       # optional companion dir (nested artifacts)
  --home-me-other--/
```

- The first line of every session `.jsonl` is a header such as
  `{"type":"session","version":3,"id":"...","timestamp":"...","cwd":"/home/me/old-app",...}`.
  `cwd` is the project directory the session belongs to; an optional `parentSession` points at
  the parent session file (used by forks and subagent sessions).
- The bucket directory name is a deterministic encoding of `cwd`: `--` + the cwd with its leading
  path separator removed, `/`, `\` and `:` replaced by `-`, then `--` appended. Example:
  `/home/me/old-app` becomes `--home-me-old-app--`.
- A companion directory has the same stem as a top-level session file (without `.jsonl`) and can
  contain nested `session.jsonl` files, transcripts, and other artifacts. A bucket can also hold
  a bucket-level `subagent-artifacts` directory.

Renaming a project leaves its sessions in the old bucket, outside the new directory's default
`/resume` view. The rename alone does not break `parentSession` links: they point to session
files, not the project. Moving those files can break links, so review `plan` for children that
will stay behind (`parentRefs.childrenLosingParent`).

## Install

Requires Node.js **>= 22.19** on Linux or macOS. The only runtime dependency is `pi-session-jsonl`; no build step is needed.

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

### Mapping file format

`--map` accepts JSON or TSV. JSON can be an array or an object with `mappings`:

```json
{
  "mappings": [
    { "from": "/home/me/old-app", "to": "/home/me/new-app", "mode": "subtree" },
    { "from": "/home/me/proto", "to": "/srv/projects/proto", "mode": "exact" }
  ]
}
```

TSV rows are exactly `from<TAB>to[<TAB>mode]`, with `#` comments and blank lines ignored.
An empty source or target, or an extra column, is a usage error (exit 2). Modes:

- `exact` (default for `--from/--to` and map files without a mode): only that exact cwd matches.
- `subtree` (default for `--from-root/--to-root`): the cwd and everything under it match,
  respecting path separator boundaries (`/home/me/app` does not match `/home/me/app2`).

Mappings are validated up front: paths must be absolute, target cannot be `/`, `from` and `to`
must differ, and overlapping mappings / ambiguous chains are rejected with exit code 3.
For example, a subtree move from `/a` to `/b` also maps `/a/x` to `/b/x`, so a second mapping
from `/b/x` would form a chain. An exact move from `/a` to `/b` does not have that ambiguity.
A subtree move between an ancestor and a descendant is rejected in either direction: its output
could match the same mapping again on a second run.

### Rename follow-up decisions (Phase 1)

Directory renames use the same mapping/plan/apply pipeline as moves; the rename-specific rules are:

- **Liveness covers both roots.** The liveness panel matches both mapping `from` roots (source) and
  `to` roots (target): `/proc` process cwd, mailbox presence, state/auto, session-integrity
  pointers and pi-hub boot configs. Each live hit carries `scope: "source" | "target" | "both"`
  (plus `matchedRoot` and scope tags in `detail`) so evidence distinguishes a stale process in the
  old cwd from a live pi already running in the new cwd. Policy is unchanged: `plan` reports live
  signals and exits 5 only with `--fail-on-live`; `apply` exits 5 before writing.
- **Target-bucket merge is allowed with an advisory.** If the target bucket already contains
  sessions whose header cwd is the new cwd, `plan` emits a non-blocking advisory conflict
  `target-bucket-has-new-cwd-sessions` (`advisory: true`, `count`, `examples[]`) and `apply` may
  merge into the bucket. A duplicate `sessionId` is still blocking
  (`target-bucket-duplicate-session-id` in plan/apply, verify V4) and `--allow-bucket-collision`
  remains the explicit opt-in for buckets that host *other* cwds.
- **Same-bucket in-place rename stays blocked.** Renames whose old and new cwd encode to the same
  bucket (for example `/x/a-b` -> `/x/a:b`, where `-` and `:` both encode to `-`) yield
  `targetPath == sourcePath` and are reported as blocking `target-equals-source` (plan/apply exit
  3, zero writes). Top-level in-place header rewrite is not supported; the opt-in nested in-place
  rewrite (MVP-b, `nested-inplace-rewrite`) only rewrites nested session headers whose file
  location is already stable, never top-level session files. Case-only/Unicode-normalization
  renames behave the same way on case-insensitive filesystems.
- **Swaps and chained mappings stay rejected.** `a -> b` plus `b -> a` (or `a -> b`, `b -> c`) is
  `mapping-chain-ambiguous` (exit 3). Break a swap with a temporary intermediate path and two
  single-hop runs, e.g. for `/x/a` <-> `/x/b`: rename `/x/a` to `/x/tmp-a`, run a mapping
  `/x/a -> /x/tmp-a`; rename `/x/b` to `/x/a`, run `/x/b -> /x/a`; rename `/x/tmp-a` to `/x/b`,
  run `/x/tmp-a -> /x/b`. Every run is single-hop and verifiable on its own.
- **Custom session dirs remain report-only.** `--session-dir` / `PI_CODING_AGENT_SESSION_DIR` /
  project `.pi/settings.json` `sessionDir` files are still `skip-custom-session-dir` with a
  `custom-session-dir` report conflict and are never rewritten or moved. Header rewrite for custom
  session dirs is a Phase 3 opt-in (`--rewrite-custom-session-dir-headers`), not part of Phase 1.

## Commands

| Command | Writes? | Purpose |
|---|---|---|
| `scan` | No | Inventory buckets/sessions/companions/artifacts, unparsable files, mismatched buckets, optional `--by-claimed-cwd` grouping, `--doctor` panel, optional `--residual` read-only residual report. |
| `plan` | No | Compute a migration plan from mappings: per-item statuses, hashes, parent references, liveness panel, conflicts, `planChecksum`; optional `--residual` adds `residuals[]`, opt-in `--repair*` adds `residualRepairs[]`. |
| `apply` | Dry-run by default; writes only with `--yes` | Execute a plan transactionally with locking, drift checks, journaled writes, and automatic rollback on write failure. |
| `verify` | No | Verify a transaction (`--tx <id>`), a saved plan (`--plan <file>`), or mappings (`--from/--to`, etc.) with rules V1-V6. |
| `rollback` | Writes only to reverse a tx | Roll back a transaction: clean / append-only / refuse based on current target state. |

Use `--json` for machine-readable output (logs go to stderr) and `--quiet`/`--verbose` to adjust
human output. `--dry-run`/`-n` is the default for `apply`; read-only commands ignore it.

## Optional residual repair (opt-in, off by default)

Residuals are read-only findings that the normal top-level session move path deliberately skips:
`orphan-companion-dir`, `unparsable-header`, `nested-parent-dangling`, and `artifact-partial`.
Nothing is written unless you explicitly select a repair and run `apply --yes`.

```bash
# read-only residual report (scan has no mapping context; pass mapping flags to classify adopt targets)
pi-session-rehome scan --residual --json --sessions-dir /path/to/agent/sessions

# plan report + opt-in selection (plan still never writes)
pi-session-rehome plan --json --agent-dir /path/to/agent \
  --from /old/app --to /new/app --residual
pi-session-rehome plan --json --agent-dir /path/to/agent \
  --from /old/app --to /new/app --repair orphan-companion-adopt
pi-session-rehome plan --json --agent-dir /path/to/agent \
  --from /old/app --to /new/app --repair-id <residualId>
pi-session-rehome plan --json --agent-dir /path/to/agent \
  --from /old/app --to /new/app --repair-all

# real writes still require apply --yes (or a reviewed --plan file --yes)
pi-session-rehome apply --yes --ignore-fresh --agent-dir /path/to/agent --state-dir /path/to/state \
  --from /old/app --to /new/app --repair-all
```

MVP repair classes are `orphan-companion-adopt` and `nested-inplace-rewrite`:

- **`orphan-companion-adopt`**: an orphan companion dir is adoptable only when its stem is unique
  across the whole sessions tree, its parent top-level session is already migrated into the target
  bucket derived from the mappings, and the target companion dir does not exist. The whole
  directory is adopted into the target bucket (`mode`/`mtime` preserved) reusing the existing
  companion staging/journal events, so `verify --tx` (V6) and clean/append `rollback` work
  unchanged. In addition, **nested session headers inside the adopted dir** are rewritten
  token-level (`cwd` and `parentSession`, all other bytes preserved) when they are deterministic:
  header status `header`, no `keyAmbiguous`/`missingHeaderCwd`, nested cwd mapped (or already at
  target cwd), dangling parent resolved to an existing already-migrated parent header in its
  target bucket (`basename` unique tree-wide, source dir matching the mapped old bucket), no
  target-bucket encoding collision, and nested->nested parents inside the same dir retargeted to
  the adopted path. Any ambiguity (multi-candidate stem, target parent missing, ambiguous header,
  unmapped cwd, encoding collision) keeps that nested file verbatim and report-only
  (`rewriteEligible: false` + `reportOnlyReason`). A dangling nested parent inside an adoptable
  orphan dir is reported as `nested-parent-dangling` with `repairable: true`,
  `repairClass: orphan-companion-adopt` and `ownerResidualId` pointing at the owning orphan
  residual; selecting either residualId (or `--repair nested-parent-dangling`) repairs the owning
  orphan dir once. Nested->nested and nested headers are backed up in the journal before
  `commit-companion` (`header-backup` `scope=nested` with `residualId`), and `verify` V6 checks the
  rewritten nested `cwd`/`parentSession` and `nonHeaderSha256`.
- **`nested-inplace-rewrite` (MVP-b)**: a `nested-parent-dangling` residual whose nested file
  location is already stable (paired companion dir of an already-migrated top-level session, or
  an orphan dir already in the mapped target bucket) is rewritten **in place** (`target == source`)
  when its header is deterministic: clean `header`, mapped (or already-at-target) cwd, dangling
  parent resolved to an existing already-migrated parent header in its target bucket (unique
  basename tree-wide, source dir matching the mapped old bucket), no bucket encoding collision.
  `plan` reports the residual with `repairable: true`, `repairClass: nested-inplace-rewrite`,
  `candidateTarget == path` and a repair with `class: nested-inplace-rewrite`, `sourcePath ==
  targetPath`, `inplace: true`, `header{cwd,parentSession}`, `nestedSessions[]` (with
  `sourceSha256`/`nonHeaderSha256`) and `sourceSize`/`sourceMtimeMs`. `apply` verifies
  `sourceSha256` before writing (drift exits 5), writes the original header into the tx
  `headers/*.orig` and `header-backup` journal (`inplace: true`, `scope: nested`, always with
  header bytes even under `--backup none`), writes a same-directory tmp + fsync, records
  `inplace-stage`/`header-backup`/`inplace-commit`, then renames over the source (token-level
  `cwd`/`parentSession` rewrite; every other byte, `mode` and `mtime` preserved). `recover`
  follows the decision table: staged tmp without commit -> delete tmp; committed with target
  `sha256 == writtenSha256` -> restore the original header byte range (and mtime) from
  `header-backup`; committed but target still equals the original `sourceSha256` -> delete tmp
  (rename never happened); any other state -> refuse (`RecoverDecisionError`, exit 6, zero
  writes). `verify` V6 checks the rewritten header and does not treat the in-place source as a
  leftover migration dir. `rollback` uses scope `inplace` and the same clean/append/refuse
  three-state rule: clean restores original header bytes and mtime, `--rollback-policy append`
  preserves appended bytes (length = original + N) and the newer mtime, any other state refuses
  with zero writes.

Target companion dir already present is a blocking `target-companion-exists` conflict (exit 3, no
overwrite); ambiguous stems, unparsable headers, ineligible nested parents/cwds, partial artifacts
and manifest/nested drift are report-only or blocked (`plan-drift`, exit 5). Risk/loss boundary:
after adopt the old bucket keeps no copy; nested rewrites are token-level only (other bytes,
`mode`, `mtime` preserved), original nested header bytes live in the tx journal/headers for
clean/append rollback and crash recovery. Default `plan`/`apply` behavior, output, and
`planChecksum` are unchanged when none of `--residual`/`--repair*` is used.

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
`--keep-source`, `--backup copy`, `--prune-tx`, `--include-stray`, `--include-bad` are Phase 2 and
currently rejected/unsupported (do not rely on them as a backup option in MVP-1).

Exit codes: `0` success/nothing-to-do; `2` usage/mapping error; `3` mapping/target conflict (no
writes); `4` lock held by a live process; `5` apply preflight hit live activity/freshness/drift
(no writes); `6` write or recovery failed (check the tx id and recovery result before retrying);
`7` verify/rollback precondition or rule failure.

Transaction layout: `<state-dir>/tx/<txid>/{meta.json,journal.jsonl,headers/*.orig}`.
The lock directory is `<state-dir>/lock/<sha256(canonical(sessionsDir)).slice(0,16)>/` and is also
mirrored in a host-local shared scope so two processes using different `--state-dir` values still
mutually exclude on the same `sessionsDir` (dead holders are reclaimed into a graveyard and
audited). Every journal record is appended + fsynced before the filesystem change it describes;
real `apply` attempts recovery of unfinished transactions before starting a new one.

**Interrupted move, no source removal logged:** recovery checks the entire transaction before
restoring quarantines or deleting outputs. A commit record precedes rename; it alone does not
prove which copy can be removed. Unexpected bytes, extra or missing files, conflicting paths or
insufficient evidence (including older journals) stop recovery with `recover-cannot-decide`
(exit 6). Keep writers stopped. Preserve both trees, hidden staging and quarantine entries,
the reviewed plan and the full transaction directory. Compare independent copies offline before
reconciling any unique changes. Do not edit the journal, retry by mapping to force a move, or
use a header backup as a substitute for the whole tree. This check is separate from rollback
of a completed transaction and is not atomic against external writers or I/O failure.

## What `plan` considers (semantics)

- **Bucket encoding** copies pi's `getDefaultSessionDirPath` formula exactly:
  `--` + lexically resolved cwd with a single leading separator removed and `/`, `\`, `:` mapped
  to `-` + `--`. No new encoding is invented; collisions (`/a/b-c` vs `/a-b/c`) are detectable and
  same-bucket renames are blocked (`target-equals-source`). A target bucket that already holds
  sessions for the new cwd is merged with a non-blocking `target-bucket-has-new-cwd-sessions`
  advisory (`count`/`examples`), while duplicate `sessionId` stays blocking
  (`target-bucket-duplicate-session-id`, verify V4).
- **Two normalization families stay separate**: lexical `resolvePath` for cwd/buckets/mappings, and
  realpath (`canonPath`) for `parentSession` tree keys. `plan` warns when a mapped cwd's realpath
  differs from its lexical path (symlinked cwd), without introducing realpath into prefix-boundary
  or bucket-encoding decisions.
- **Platform scope**: MVP-0/MVP-1 target Linux/macOS. Upstream's win32 shell-path normalization
  (and other Windows-specific path forms) is intentionally omitted; Windows support is deferred to
  Phase 3. See `lib/paths.mjs` comments.
- **Custom session dirs** (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or a project
  `.pi/settings.json` `sessionDir`) are orthogonal and skipped by default
  (`skip-custom-session-dir`, report only); header rewrite for them is a Phase 3 opt-in
  (`--rewrite-custom-session-dir-headers`). `PI_CODING_AGENT_SESSION_DIR` does not replace the
  default `<agent-dir>/sessions` bucket root; only an explicit `--sessions-dir` override does. A
  target project's `.pi/settings.json` `sessionDir` is detected as an advisory warning
  (`target-has-project-sessiondir`, non-blocking in MVP-0; Phase 2 will block).
- **Header discovery** mirrors pi: skip blank/malformed lines, take the first parseable entry; a
  valid header is `type === "session"` with string `id`; scan limit is 1 MiB
  (`header-scan-limit`). Difference from upstream: past 1 MiB pi falls back to an unbounded full
  read, while this tool reports `header-scan-limit` and skips the file instead of reading
  unboundedly.
- **Header rewriting** is a JSON token-level scanner: only top-level `cwd`/`parentSession` value
  byte ranges are located. Duplicate keys or escaped key spellings (`\u0063wd`) are reported as
  `header-key-ambiguous` and skipped; missing `cwd` is `missing-header-cwd`. Nested same-name keys,
  strings containing `"cwd"`, 20-digit integers and `\u` escapes are preserved byte-for-byte.
- **`parentSession`** is looked up in `moveMap` by canonical source path. Four states are
  reported: `parent-moved`, `parent-stays`, `parent-dangling`, `parent-outside-root`; a child that
  stays while its parent moves is listed in `parentRefs.childrenLosingParent` and is **not**
  rewritten by default.
- **Nested sessions** inside a paired companion dir have their `cwd` mapped by **their own cwd**,
  not copied from the parent. Non-session `.jsonl` (`*_transcript.jsonl`) is counted as
  `transcriptsUntouched` and never parsed or rewritten.
- **Orphan companion dirs** (no paired top-level `.jsonl`) are **reported only**
  (`orphan-companion-dir`) and never moved by default. An explicit opt-in residual repair
  (`--repair orphan-companion-adopt`, `--repair-id <id>`, or `--repair-all`) can adopt one as a
  whole directory when its stem is unique across the tree, its parent session is already migrated
  into the mapped target bucket, and the target dir does not exist. Deterministic nested
  `parentSession`/`cwd` headers inside the adopted dir are rewritten token-level and backed up as
  `header-backup` `scope=nested` (see "Optional residual repair" above). Stable-location dangling
  nested headers can instead be rewritten in place via `--repair nested-inplace-rewrite`. Bucket-level
  `subagent-artifacts` is only counted when the whole bucket migrates; partial buckets report
  `artifact-partial`.
- **`plan` output** includes `schema: "pi-session-rehome.plan/v2"`, items with
  `sourceSize/sourceMtimeMs/hashes/moveMapSource`, `liveness{checked,coverage,blindSpots,live}`
  (live entries carry `scope: source|target|both` and `matchedRoot`; `roots.mapped` lists both
  root sets), `parentRefs`, `mismatchGroups`, `conflicts`, and `planChecksum`. `--residual`
  additionally adds `residuals[]` (read-only report); repair selection flags add
  `residualSelection` and `residualRepairs[]`.
- **`planChecksum` canonical input** covers every plan value apply writes or trusts:
  `{schema, mode, agentDir, sessionsDir, mappings, items, blockingConflicts, artifactsByBucket,
  targetBucketSnapshots}`. Each item includes identity/source size/mtime/hashes, write targets
  (`header{cwd,parentSession}`, `parentRef`), paired companion `{from,to,paired,manifest}` and
  `nestedSessions[]` rewrite targets/hashes; blocking conflicts, artifact manifests and
  target-bucket snapshots are folded in so tampering a reviewed plan fails verification.
  `generatedAt`, `warnings`, `summary`, `liveness`, advisory conflicts and residual report-only
  fields are excluded. Residual selection is folded in only when
  `residualSelection`/`residualRepairs` are present, including per-repair `companionManifest`,
  per-nested rewrite targets, and (for `inplace` repairs) `inplace`, `sourcePath`/`targetPath`,
  `sourceSize`/`sourceMtimeMs`, `header{cwd,parentSession}` and repair `hashes`. Use
  `--print-checksum-input` to inspect it.
- Exit codes: `0` success; `2` usage/mapping errors; `3` mapping conflicts
  (`overlapping-mappings`, `mapping-chain-ambiguous`); `5` only with `--fail-on-live` (or in MVP-1
  apply). Per-item header conflicts are reported and skipped, not exit 3.

## Timestamp preservation (history ordering)

`apply` preserves source file `mode` and `mtime` (and `atime`) for every migrated file: top-level
sessions, nested sessions, companion files and bucket-level `subagent-artifacts`. Some tools derive
session `updatedAt` and list ordering from the session file's `mtime`; resetting `mtime` to
migration time would make every old session look "edited now" and scramble ordering.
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
- `plan` reads optional runtime pointers for its liveness panel (see next section), but **only
  reads**. `plan` does **not** exit `5` because of live signals (it reports them); pass
  `--fail-on-live` to opt in to exit `5`.
- `scan --doctor` prints the resolved `mailbox` root and source (`PI_MAILBOX_DIR` =
  `env:PI_MAILBOX_DIR`, otherwise `~/.pi/agent/mailbox` = `default`), the `autoState` root
  (`PI_AUTO_AGENT_STATE` > `<agent-dir>/state/auto`, literal without `~` expansion), read-only
  state/auto inventory, and the session-integrity writer and reader roles.
- Liveness has declared blind spots: `--no-extensions` sessions (no presence/owner/claim
  pointers), non-local/NFS clients, new pi processes started between plan and apply, and missing
  `/proc` on macOS/other platforms (reported as `process-scan-unavailable`).
- `plan` does not replace apply-time drift checks (item `sourceSize`/`sourceMtimeMs`/hashes are the
  drift basis for MVP-1).

## Optional runtime liveness sources

A standard pi install only needs the sessions tree. If the optional pi runtime/plugin layouts
below are present on the machine, `plan`/`apply` inspect their runtime pointers read-only to avoid
migrating a session that is still live; when they are absent they are simply skipped and reported
in `coverage`/`blindSpots`. This tool does not import any plugin code or rewrite any of these
files. Liveness matching covers both mapping roots (from/source and to/target) plus source and
planned-target session paths. Root matches include `scope` and `matchedRoot`.

- **Process scan:** on Linux, `/proc/<pid>/{cwd,cmdline}` identifies Pi processes under either
  mapped root and processes with a matching `--session` ID or path. A shell in the project or
  `pi --resume` elsewhere is not a match by itself. Use `--proc-dir` to override `/proc`.
- **Freshness:** session files modified within `--fresh-window <sec>` (default 120) are reported
  and block real `apply` unless `--ignore-fresh`.
- **Mailbox presence (F1):** root is `PI_MAILBOX_DIR` (non-empty) over
  `~/.pi/agent/mailbox`. It deliberately does **not** follow `PI_CODING_AGENT_DIR` or
  `--agent-dir`; a custom agent dir still checks the default mailbox root. `doctor` prints the
  resolved root and its source (`env:PI_MAILBOX_DIR` or `default`). `presence/` records can carry
  `sessionFile` (possibly `null`, then matched by `cwd`/`sessionId`).
- **state/auto (F2):** root is `PI_AUTO_AGENT_STATE` (non-empty) > `<agent-dir>/state/auto`.
  `PI_AUTO_AGENT_STATE` is used literally with **no `~` expansion** (a relative value resolves
  against the current process cwd); only the mailbox side expands `~`. Preflight scans top-level
  `session-<pid>.json` plus `timers/*.json`, `bg/*.json` and `waiting/*.json`. Real
  `timers/<pid>.json` and `bg/<pid>.json` are v2 envelopes
  `{v,pid,procStart,entries:[{...cwd,sessionId,sessionFile}]}` (and `waiting/<pid>.json` is
  `{contractVersion:3,pid,procStart,sessionId,entries}`): pid comes from the envelope `record.pid`
  (procStart checked as before), and matching checks both the envelope itself and every
  `entries[]` candidate for sessionId/sessionFile/cwd. Legacy flat records still match. A live pid
  matching a planned session is a blocking `live-auto` signal.
  The complete state/auto surface also contains `next/sha256(cwd).slice(0,8).json`, `takeover/`,
  `audit.log`, `boot-consumed/`, `boot-done/`, `heartbeat/`, `timers/*.json.bad`, and
  `waiting/by-session/<sessionId>.json`. `waiting/by-session/` is the offline cross-process waiting
  source and is **not scanned by preflight** (it has no pid; only the online `waiting/<pid>.json`
  projection can indicate a live holder). `audit.log`, `boot-consumed/`, `boot-done/`,
  `heartbeat/`, `timers/*.json.bad` and `waiting/by-session/` are **inventory-only in doctor**
  (contents are never scanned; `boot-done` is counted by files, `boot-consumed` by directories,
  both `files`/`dirs` are reported). `next/` markers are cwd-hash keyed and are **not rewritten**
  by rehome, so after a cwd move they become orphans. They are reported as a non-blocking
  advisory (`auto-next-marker-orphan`) in `plan` and `doctor`, never a blocking signal.
- **session-integrity pointers (F4):** `owners/<key>.owner.json`, `owners/<key>.lock/`
  (critical-section directory), `owners/lock-steals.log` and claims named
  `<key>-<pid>[-instance].json`. Preflight skips lock directories and the log. A live `owner`,
  `session` or `follower-writing` blocks migration. A `viewer` pointer or `follower` claim appears
  in `liveness.advisories` as `integrity-reader`. Other evidence, such as a matching Pi process,
  is evaluated independently.
- **Other optional services:** pi-hub boot configs (`--hub-dir`, default `~/.config/pi-hub`),
  pi-web sessiond owner (`--pi-web-dir`, default `~/.pi-web`), and pan-sync lock
  (`--pan-sync-dir`, default `~/.local/state/pan-sync`) are scanned read-only and only reported as
  advisory/liveness signals; they are never rewritten (`--ignore-hub-boot` is Phase 2). pi-hub
  boot entries referencing either the source or target mapped cwd are reported with their
  `scope` (`source`/`target`/`both`). Missing directories are advisory.
- **Other data-plane references (F3):** `state/session-spawn/spawns/<id>.json` (written/consumed
  by `pi-peer-agent/src/state.mjs`) and `state/taskboard` (`tasks` is the live source;
  `task_members` remains a historical legacy with no active callers) are only reported, never
  rewritten.

## Honest deviation from upstream semantics

[Pi 1.12.0](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/sessions.md#continue-or-switch-sessions)
keeps the recorded `cwd` fixed. If that directory is missing, interactive Pi offers **Continue**
(temporary), **Fork** (new session), or **Cancel**. Non-interactive modes fail to resume the
original. `--session-dir` changes storage and lookup, not the recorded `cwd`.

Unlike resume or fork, `pi-session-rehome` changes the originals. It rewrites only the header
`cwd` and mapped `parentSession` paths, preserving every other byte. Custom session directories
are reported, not migrated.

## Rollback window warning (R13)

> `rollback-window: 目标文件被 pi 打开后只能 append 或拒绝；MVP-1 仅保留 tx journal/header 备份，--keep-source 与 --backup copy 尚未实现（CLI 会拒绝）`

By default, `rollback --tx <txid>` requires unchanged target bytes. Opening a session in Pi
can append entries or rewrite an older file. For append-only changes,
`--rollback-policy append` preserves the added bytes. Rewrites or truncation block rollback.
`--keep-source` and `--backup copy` are unavailable in MVP-1. `plan` prints the warning above.

## Post-commit source drift

Targets are committed before sources are removed. To avoid losing appends or newly created files in
that window, `apply` does not unlink source paths directly: before any destructive delete it
atomically renames each source file/dir to a hidden same-directory quarantine, verifies the isolated
inode against the plan's full source hash / directory manifest (bounded by the journal
`retire-source*` events, not just `stat`), and only deletes the quarantines after every source
passes. If any drift is found (appended bytes, new/changed file, new directory, or a path that
reappears after isolation), apply refuses destructive removal, restores the quarantines where
possible, keeps **both** the source with its new bytes and the committed target, writes a
`remove-refused` journal event, leaves the tx as `removal-refused`, and exits `6` with the txid.
`rollback --tx <id>` reports `removal-refused-preserved-both` (exit 7) instead of discarding
anything; reconcile the two copies and re-run `plan`/`apply`. Crash recovery restores retired
sources before rolling back committed targets, or finishes deleting only the verified quarantines
once a remove event was journaled; new files created at the original source paths are never
deleted.

Stop all writers before migrating and keep them stopped until verification finishes. Renaming a
source does not revoke an open file descriptor: a writer can still modify the old inode after the
last check. Neither the quarantine nor a header backup protects those late writes.

## Environment overrides

All defaults work with a standard pi install. These variables override non-default layouts:
`PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `PI_MAILBOX_DIR`, `PI_AUTO_AGENT_STATE`,
`XDG_STATE_HOME`, plus `PI_SESSION_REHOME_PROC_DIR`, `PI_SESSION_REHOME_HUB_DIR`,
`PI_SESSION_REHOME_PI_WEB_DIR`, `PI_SESSION_REHOME_PAN_SYNC_DIR`. Matching CLI flags
(`--agent-dir`, `--sessions-dir`, `--state-dir`, `--proc-dir`, `--hub-dir`, `--pi-web-dir`,
`--pan-sync-dir`) take precedence over environment variables.

## Layout and development

```
bin/pi-session-rehome.mjs
lib/         paths, header, mapping, scan, preflight, plan, residual, doctor, apply, verify,
             rollback, lock, tx, recovery, fsutil, selftest, fixtures, snapshot
test/        node:test suites using mkdtemp fixtures (never real ~/.pi/agent)
scripts/     check-hardcode.mjs, check-pack.mjs, gate.sh
docs/        design.md (implementation summary), development.md (contributor workflow)
```

ESM, Node >= 22.19. Run `npm install --no-package-lock` before testing a checkout. The published npm
package contains `bin/`, `lib/`, `LICENSE`, `README.md`, `docs/design.md` and
`docs/development.md`; local design archives and session transcripts are not published.

```bash
bash scripts/gate.sh        # check-hardcode + check-pack + node --test + selftest + controls
npm test
pi-session-rehome selftest
```

Gate treats any non-zero exit, `FAIL`, `SKIP`, skipped/cancelled/todo tests as red. The negative
control step runs `selftest --inject-bad`, which must fail; if it ever passes, the gate is red.
The SKIP self-proof step runs `selftest --inject-skip`, which must emit a real `SKIP` line and
exit non-zero (SKIP never counts as green). See [contributor workflow and fixtures](docs/development.md).
