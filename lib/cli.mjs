/**
 * CLI entry: argument parsing, help/version, and command dispatch for
 * scan/plan (read-only), apply/verify/rollback (MVP-1), plus hidden
 * dev/CI selftest and doctor alias.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  customSessionDirFromOptions,
  resolveAgentDir,
  resolveSessionsDir,
  resolveStateDir,
  resolvePath,
  resolveMailboxDir,
  resolveAutoStateDir,
} from "./paths.mjs";
import { scanSessions, scanToJson } from "./scan.mjs";
import { MappingError, parseCliMappings, parseMappingFile, validateMappings } from "./mapping.mjs";
import { buildPlan, canonicalJson, planChecksumInput, ROLLBACK_WINDOW_LINE } from "./plan.mjs";
import { buildDoctorReport } from "./doctor.mjs";
import { findBlockingApplyConflicts, runApply } from "./apply.mjs";
import { runVerify } from "./verify.mjs";
import { runRollback } from "./rollback.mjs";
import { runSelftest } from "./selftest.mjs";
import {
  classifyResiduals,
  normalizeResidualSelection,
  REPAIR_CLASSES,
  RESIDUAL_CLASSES,
  toPublicResidual,
} from "./residual.mjs";

let VERSION = "0.0.0";
try {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (pkg.version) VERSION = pkg.version;
} catch {
  // keep fallback（正常安装/检出总能读到 package.json；不在代码里写死具体版本号避免漂移）
}

const BOOLEAN_FLAGS = new Map([
  ["--json", "json"],
  ["--quiet", "quiet"],
  ["--verbose", "verbose"],
  ["--dry-run", "dryRun"],
  ["-n", "dryRun"],
  ["--help", "help"],
  ["-h", "help"],
  ["--all", "all"],
  ["--version", "version"],
  ["-V", "version"],
  ["--by-claimed-cwd", "byClaimedCwd"],
  ["--doctor", "doctor"],
  ["--print-checksum-input", "printChecksumInput"],
  ["--fail-on-live", "failOnLive"],
  ["--allow-bucket-collision", "allowBucketCollision"],
  ["--allow-mismatched-dirs", "allowMismatchedDirs"],
  ["--yes", "yes"],
  ["-y", "yes"],
  ["--prune-empty-buckets", "pruneEmptyBuckets"],
  ["--inject-bad", "injectBad"],
  ["--inject-skip", "injectSkip"],
  ["--ignore-fresh", "ignoreFresh"],
  ["--ignore-hub-boot", "ignoreHubBoot"],
  ["--include-stray", "includeStray"],
  ["--include-bad", "includeBad"],
  ["--residual", "residual"],
  ["--repair-all", "repairAll"],
]);

const VALUE_FLAGS = new Set([
  "--agent-dir",
  "--sessions-dir",
  "--state-dir",
  "--session-dir",
  "--custom-session-dir",
  "--proc-dir",
  "--hub-dir",
  "--pi-web-dir",
  "--pan-sync-dir",
  "--fresh-window",
  "--from",
  "--to",
  "--from-root",
  "--to-root",
  "--map",
  "--mode",
  "--backup",
  "--min-free-bytes",
  "--plan",
  "--tx",
  "--rollback-policy",
  "--repair",
  "--repair-id",
]);

const REPEATABLE = new Set(["--from", "--to", "--from-root", "--to-root", "--map", "--repair", "--repair-id"]);

function parseNumericFlag(flag, raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new MappingError(`invalid numeric value for ${flag}: "${raw}"`, { exitCode: 2 });
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) {
    throw new MappingError(`invalid numeric value for ${flag}: "${raw}" (must be a finite non-negative number)`, {
      exitCode: 2,
    });
  }
  return value;
}

export function parseArgs(argv) {
  const options = { _: [], json: false };
  const repeat = { from: [], to: [], fromRoot: [], toRoot: [], map: [], repair: [], repairId: [] };
  let i = 0;
  let stopOptions = false;
  while (i < argv.length) {
    const token = argv[i];
    if (stopOptions) {
      options._.push(token);
      i++;
      continue;
    }
    if (token === "--") {
      stopOptions = true;
      i++;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      let flag = token;
      let inlineValue;
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flag = token.slice(0, eq);
        inlineValue = token.slice(eq + 1);
      }
      if (BOOLEAN_FLAGS.has(flag)) {
        if (inlineValue !== undefined) {
          throw new MappingError(`boolean flag ${flag} does not take a value: ${token}`, { exitCode: 2 });
        }
        options[BOOLEAN_FLAGS.get(flag)] = true;
        i++;
        continue;
      }
      if (VALUE_FLAGS.has(flag)) {
        const value = inlineValue !== undefined ? inlineValue : argv[i + 1];
        if (inlineValue === "" || value === undefined || (inlineValue === undefined && value === "")) {
          throw new MappingError(`missing value for ${flag}`, { exitCode: 2 });
        }
        const advance = inlineValue !== undefined ? 1 : 2;
        if (flag === "--from") repeat.from.push(value);
        else if (flag === "--to") repeat.to.push(value);
        else if (flag === "--from-root") repeat.fromRoot.push(value);
        else if (flag === "--to-root") repeat.toRoot.push(value);
        else if (flag === "--map") repeat.map.push(value);
        else if (flag === "--repair") repeat.repair.push(value);
        else if (flag === "--repair-id") repeat.repairId.push(value);
        else if (flag === "--agent-dir") options.agentDir = value;
        else if (flag === "--sessions-dir") options.sessionsDir = value;
        else if (flag === "--state-dir") options.stateDir = value;
        else if (flag === "--session-dir") options.customSessionDir = value;
        else if (flag === "--custom-session-dir") options.customSessionDir = value;
        else if (flag === "--proc-dir") options.procDir = value;
        else if (flag === "--hub-dir") options.hubDir = value;
        else if (flag === "--pi-web-dir") options.piWebDir = value;
        else if (flag === "--pan-sync-dir") options.panSyncDir = value;
        else if (flag === "--fresh-window") options.freshWindow = parseNumericFlag(flag, value);
        else if (flag === "--mode") options.mode = value;
        else if (flag === "--backup") options.backup = value;
        else if (flag === "--min-free-bytes") options.minFreeBytes = parseNumericFlag(flag, value);
        else if (flag === "--plan") options.planFile = value;
        else if (flag === "--tx") options.tx = value;
        else if (flag === "--rollback-policy") options.rollbackPolicy = value;
        i += advance;
        continue;
      }
      throw new MappingError(`unknown option: ${token}`, { exitCode: 2 });
    }
    options._.push(token);
    i++;
  }
  options.repeat = repeat;
  return options;
}

export function firstScreenHelp() {
  return `pi-session-rehome ${VERSION} — move pi session files and rewrite session cwd metadata after a directory rename/move (offline, transactional)

Sessions live under <agent-dir>/sessions/<bucket>/ (default agent-dir: $PI_CODING_AGENT_DIR or
~/.pi/agent). Run \`scan --doctor\` to inspect paths, then \`plan\` (read-only) before \`apply\`.

Usage:
  pi-session-rehome <command> [options]

Commands:
  scan      Read-only inventory of the sessions tree (--by-claimed-cwd, --doctor)
  plan      Compute a migration plan from mappings; never writes (JSON summary + planChecksum)
  apply     Execute a migration plan (default dry-run; real writes require --yes or --plan <file> --yes)
  verify    Read-only V1-V6 verification for --tx <id>, --plan <file>, or mappings
  rollback  Roll back a transaction (--tx <id>; clean / append-only / refuse)

Alias:
  scan --doctor   read-only paths/disk/lock/journal/liveness panel

Common options:
  --agent-dir <dir>        default $PI_CODING_AGENT_DIR or ~/.pi/agent
  --sessions-dir <dir>     default <agent-dir>/sessions
  --state-dir <dir>        default $XDG_STATE_HOME/pi-session-rehome or ~/.local/state/pi-session-rehome
  --session-dir <dir>      custom session dir (read-only report; skipped by default)
  --from <old> --to <new>             exact cwd mapping (repeatable pairs)
  --from-root <old> --to-root <new>   subtree mapping with path boundary (repeatable pairs)
  --map <file>                        JSON or TSV mapping file (JSON modes: subtree|exact)
  --json                   machine-readable JSON on stdout (logs on stderr)
  --dry-run, -n            no writes (apply default; all read-only commands ignore it)
  --quiet / --verbose
  --fail-on-live           plan exits 5 when liveness signals are present (default: report only;
                           liveness matches both mapping from (source) and to (target) roots)
  --allow-bucket-collision accept merging into a target bucket hosting other cwds (a bucket that
                           already hosts the new cwd only reports a non-blocking advisory)
  --allow-mismatched-dirs  apply: allow --sessions-dir not equal to <agent-dir>/sessions
  --print-checksum-input   plan: print canonical checksum input

apply options:
  --yes, -y                required for real writes (without it apply is dry-run)
  --plan <file>            execute a reviewed plan file (Checksum verified; drift rechecked)
  --mode move              MVP-1 only supports move (copy only previews in plan)
  --backup header|none     default header (original header bytes + hashes in tx journal)
  --prune-empty-buckets    remove source buckets that became empty (default keep)
  --min-free-bytes <n>     require at least n free bytes on the target filesystem
  --fresh-window <sec>     freshness window for apply preflight (default 120)
  --ignore-fresh           apply: do not block on recently modified sessions

verify options:
  --tx <id> | --plan <file> | --from/--to | --from-root/--to-root | --map <file>

Optional residual repair (opt-in; off by default; read-only report unless apply --yes):
  --residual               scan/plan: include read-only residuals[] (orphan-companion-dir,
                           unparsable-header, nested-parent-dangling, artifact-partial)
  --repair <class>         plan/apply: select residual/repair class to repair (orphan-companion-adopt, nested-inplace-rewrite)
  --repair-id <id>         plan/apply: select one residual by residualId
  --repair-all             plan/apply: select every repairable residual
                           Risk/loss boundary: adopting an orphan companion dir moves the whole dir;
                           nested session headers inside it are rewritten token-level (cwd/parentSession)
                           only when the header is clean and the mapped cwd + migrated target parent are
                           deterministic (basename/bucket unambiguous); uncertain nested files stay
                           verbatim and report-only. After adopt the old bucket keeps no copy;
                           header-backup records nested original bytes for clean/append rollback.
                           Real writes still require apply --yes.

rollback options:
  --tx <id>                transaction id to roll back (required)
  --tx <id>                transaction id to roll back (required)
  --rollback-policy refuse|clean|append   default refuse; append preserves appended bytes

  --help                   this help
  --help --all             full help including dev/CI-only commands and exit codes
  --version
`;
}

export function allHelp() {
  return `${firstScreenHelp()}
Exit codes:
  0 success / nothing to do
  2 usage or mapping errors
  3 mapping/target conflicts (no files written)
  4 lock is held by another live process
  5 apply preflight found live activity, freshness or plan drift (no files written)
  6 write transaction failed (auto-rolled-back or recoverable; tx id reported)
  7 verify/rollback precondition or rule failure

Dev/CI-only and hidden options (--help --all):
  selftest                 temp-dir fixture self-check (no network, never touches real ~/.pi/agent)
                           --inject-bad makes selftest fail on purpose (gate negative control)
                           --inject-skip emits a real SKIP (must not count as green; gate self-proof)
  doctor                   hidden alias of scan --doctor

Optional runtime liveness overrides (absent dirs are skipped/reported; also honored for tests):
  --proc-dir <dir>         process scan dir, default /proc (missing dir => blind spot declared)
  --hub-dir <dir>          optional pi-hub boot config dir, default ~/.config/pi-hub
  --pi-web-dir <dir>       optional pi-web sessiond dir, default ~/.pi-web
  --pan-sync-dir <dir>     optional pan-sync state dir, default ~/.local/state/pan-sync
  --mode move|copy         plan/verify: copy previews copy-mode-duplicate-id and exempts V4
  --fresh-window <sec>     default 120
  --rollback-policy <p>    rollback: refuse (default) | clean | append

Phase 2+ flags (NOT implemented in MVP-1; rejected if used):
  --include-stray --include-bad --ignore-hub-boot --keep-source --backup copy
  --prune-tx --prune-sources --rewrite-orphan-children-parent --rewrite-custom-session-dir-headers
`;
}

function resolvePaths(options) {
  const home = homedir();
  const env = process.env;
  const agent = resolveAgentDir({ agentDir: options.agentDir, env, homeDir: home });
  const sessions = resolveSessionsDir({ sessionsDir: options.sessionsDir, agentDirPath: agent.path, homeDir: home });
  const state = resolveStateDir({ stateDir: options.stateDir, env, homeDir: home });
  const custom = customSessionDirFromOptions({ customSessionDir: options.customSessionDir, env, homeDir: home });
  return { home, agentDir: agent.path, agentDirSource: agent.source, sessionsDir: sessions.path, sessionsDirSource: sessions.source, stateDir: state.path, stateDirSource: state.source, customSessionDir: custom && !samePath(custom, sessions.path) ? custom : null };
}

function samePath(a, b) {
  return resolvePath(a) === resolvePath(b);
}

function collectMappings(options) {
  const repeat = options.repeat ?? { from: [], to: [], fromRoot: [], toRoot: [], map: [] };
  if (repeat.from.length !== repeat.to.length) {
    throw new MappingError("--from and --to must be provided in matching pairs", { exitCode: 2 });
  }
  if (repeat.fromRoot.length !== repeat.toRoot.length) {
    throw new MappingError("--from-root and --to-root must be provided in matching pairs", { exitCode: 2 });
  }
  const entries = [];
  for (const mapFile of repeat.map) {
    for (const m of parseMappingFile(resolvePath(mapFile))) entries.push(m);
  }
  for (let i = 0; i < repeat.from.length; i++) {
    entries.push({ from: repeat.from[i], to: repeat.to[i], mode: "exact" });
  }
  for (let i = 0; i < repeat.fromRoot.length; i++) {
    entries.push({ from: repeat.fromRoot[i], to: repeat.toRoot[i], mode: "subtree" });
  }
  if (entries.length === 0) return [];
  const normalized = parseCliMappings(entries);
  validateMappings(normalized);
  return normalized;
}

function residualSelectionFromOptions(options) {
  const repeat = options.repeat ?? {};
  const classes = repeat.repair ?? [];
  const ids = repeat.repairId ?? [];
  const all = Boolean(options.repairAll);
  if (classes.length === 0 && ids.length === 0 && !all) return null;
  for (const cls of classes) {
    if (!RESIDUAL_CLASSES.has(cls) && !REPAIR_CLASSES.has(cls)) {
      throw new MappingError(
        `unknown residual class for --repair: "${cls}" (known: ${[...RESIDUAL_CLASSES].sort().join(", ")})`,
        { exitCode: 2 },
      );
    }
  }
  return normalizeResidualSelection({ classes, ids, all });
}

function livenessOptions(options, { agentDir } = {}) {
  const home = homedir();
  const env = process.env;
  const mailbox = resolveMailboxDir({ env, homeDir: home });
  const autoState = resolveAutoStateDir({ agentDirPath: agentDir, env, homeDir: home });
  return {
    procDir: options.procDir ?? env.PI_SESSION_REHOME_PROC_DIR ?? "/proc",
    hubDir: options.hubDir ?? env.PI_SESSION_REHOME_HUB_DIR ?? join(home, ".config", "pi-hub"),
    piWebDir: options.piWebDir ?? env.PI_SESSION_REHOME_PI_WEB_DIR ?? join(home, ".pi-web"),
    panSyncDir: options.panSyncDir ?? env.PI_SESSION_REHOME_PAN_SYNC_DIR ?? join(home, ".local", "state", "pan-sync"),
    mailboxDir: mailbox.path,
    mailboxDirSource: mailbox.source,
    ...(autoState ? { autoStateDir: autoState.path, autoStateDirSource: autoState.source } : {}),
  };
}

function emitJson(value, io) {
  io.stdout(JSON.stringify(value, null, 2) + "\n");
}

function formatScanText(json, options) {
  const s = json.summary;
  const lines = [];
  lines.push(`sessionsDir: ${json.sessionsDir}${json.sessionsDirExists ? "" : " (missing)"}`);
  lines.push(
    `buckets=${s.buckets} topLevelFiles=${s.topLevelFiles} validHeaders=${s.validHeaders} unparsable=${s.unparsable} emptyFiles=${s.emptyFiles} scanLimit=${s.scanLimit}`,
  );
  lines.push(
    `nestedSessions=${s.nestedSessions} transcripts=${s.transcripts} companionDirs=${s.companionDirs} orphanCompanionDirs=${s.orphanCompanionDirs} artifactsDirs=${s.artifactsDirs}`,
  );
  lines.push(
    `mismatchedSessions=${s.mismatchedSessions} noTrailingNewline=${s.noTrailingNewline} oldVersionHeaders=${s.oldVersionHeaders} strayFiles=${s.strayFiles} customSessionDirFiles=${s.customSessionDirFiles}`,
  );
  if (options.byClaimedCwd && json.mismatchGroups.length > 0) {
    lines.push("");
    lines.push("mismatch groups by claimed cwd (report only; no auto-claim):");
    for (const group of json.mismatchGroups) {
      lines.push(`  ${group.claimedCwd}  count=${group.count}  buckets=${group.currentBuckets.join(", ")}`);
    }
  } else if (json.mismatchGroups.length > 0) {
    lines.push(`mismatchGroups=${json.mismatchGroups.length} (use --by-claimed-cwd to list)`);
  }
  if (json.orphanCompanionDirs.length > 0) {
    lines.push(`orphan companion dirs (not moved): ${json.orphanCompanionDirs.map((o) => o.path).join(", ")}`);
  }
  if (Array.isArray(json.residuals)) {
    lines.push(`residuals (${json.residuals.length}):`);
    for (const r of json.residuals.slice(0, 50)) {
      const target = r.candidateTarget ? ` -> ${r.candidateTarget}` : "";
      const blocked = r.blockedBy ? ` (blocked: ${r.blockedBy})` : "";
      const repairable = r.repairable ? " [repairable]" : "";
      lines.push(`  [${r.class}] ${r.residualId} ${r.path}${target}${blocked}${repairable} ${r.reason}`);
    }
    if (json.residuals.length > 50) lines.push(`  ... ${json.residuals.length - 50} more (use --json)`);
  }
  return lines.join("\n") + "\n";
}

function formatPlanText(plan) {
  const s = plan.summary;
  const lines = [];
  lines.push(`plan schema: ${plan.schema}`);
  lines.push(`agentDir: ${plan.agentDir ?? "(unset)"}`);
  lines.push(`sessionsDir: ${plan.sessionsDir}`);
  lines.push(`mappings: ${plan.mappings.map((m) => `${m.from} -> ${m.to} (${m.mode})`).join("; ") || "(none)"}`);
  lines.push(
    `summary: sessions=${s.sessions} moveable=${s.moveable} alreadyMigrated=${s.alreadyMigrated} skipped=${s.skipped} companions=${s.companions} orphanCompanions=${s.orphanCompanions} artifactsDirs=${s.artifactsDirs} conflicts=${s.conflicts} bytes=${s.bytes} noTrailingNewline=${s.noTrailingNewline} oldVersionHeader=${s.oldVersionHeader} transcriptsUntouched=${s.transcriptsUntouched}`,
  );
  lines.push(
    `parentRefs: moved=${plan.parentRefs["parent-moved"]} stays=${plan.parentRefs["parent-stays"]} dangling=${plan.parentRefs["parent-dangling"]} outsideRoot=${plan.parentRefs["parent-outside-root"]} childrenLosingParent=${plan.parentRefs.childrenLosingParent.length}`,
  );
  if (plan.parentRefs.childrenLosingParent.length > 0) {
    lines.push("children losing parent display (not rewritten by default):");
    for (const c of plan.parentRefs.childrenLosingParent) {
      lines.push(`  ${c.sessionPath} (parent -> ${c.parentTargetPath})`);
    }
  }
  if (plan.conflicts.length > 0) {
    lines.push(`conflicts (${plan.conflicts.length}):`);
    for (const c of plan.conflicts.slice(0, 50)) {
      lines.push(`  [${c.class}] ${c.path ?? c.sessionId ?? ""} ${c.detail ?? ""}`.trim());
    }
    if (plan.conflicts.length > 50) lines.push(`  ... ${plan.conflicts.length - 50} more (use --json)`);
  }
  lines.push(`liveness: checked=${plan.liveness.checked.join(",")} coverage=${plan.liveness.coverage}`);
  if (plan.liveness.live.length > 0) {
    lines.push(`liveness live signals (${plan.liveness.live.length}; plan only reports):`);
    for (const entry of plan.liveness.live.slice(0, 30)) {
      lines.push(`  [${entry.class}] ${entry.detail}`);
    }
  } else {
    lines.push("liveness live signals: none");
  }
  lines.push(`blindSpots: ${plan.liveness.blindSpots.join("; ")}`);
  if (Array.isArray(plan.residuals)) {
    lines.push(`residuals (${plan.residuals.length}):`);
    for (const r of plan.residuals.slice(0, 50)) {
      const target = r.candidateTarget ? ` -> ${r.candidateTarget}` : "";
      const blocked = r.blockedBy ? ` (blocked: ${r.blockedBy})` : "";
      const repairable = r.repairable ? " [repairable]" : "";
      lines.push(`  [${r.class}] ${r.residualId} ${r.path}${target}${blocked}${repairable} ${r.reason}`);
    }
    if (plan.residuals.length > 50) lines.push(`  ... ${plan.residuals.length - 50} more (use --json)`);
  }
  if (plan.residualSelection) {
    lines.push(
      `residualSelection: all=${Boolean(plan.residualSelection.all)} classes=${plan.residualSelection.classes.join(",") || "(none)"} ids=${plan.residualSelection.ids.join(",") || "(none)"}`,
    );
  }
  if (Array.isArray(plan.residualRepairs)) {
    lines.push(`residualRepairs (${plan.residualRepairs.length}):`);
    for (const r of plan.residualRepairs.slice(0, 50)) {
      lines.push(
        `  [${r.class}] ${r.residualId} ${r.sourceDir ?? r.sourcePath ?? ""} -> ${r.targetDir ?? r.targetPath ?? ""}`,
      );
    }
    if (plan.residualRepairs.length > 50) lines.push(`  ... ${plan.residualRepairs.length - 50} more (use --json)`);
  }
  lines.push(`planChecksum: ${plan.planChecksum}`);
  lines.push(ROLLBACK_WINDOW_LINE);
  return lines.join("\n") + "\n";
}

function formatDoctorText(report) {
  const lines = [];
  lines.push(`doctor schema: ${report.schema}`);
  lines.push(`encoding baseline: ${report.encodingBaseline}`);
  lines.push(`agentDir: ${report.paths.agentDir.path} (${report.paths.agentDir.source})`);
  lines.push(`sessionsDir: ${report.paths.sessionsDir.path} (${report.paths.sessionsDir.source})`);
  lines.push(`stateDir: ${report.paths.stateDir.path} (${report.paths.stateDir.source})`);
  if (report.paths.mailbox) lines.push(`mailbox: ${report.paths.mailbox.path} (${report.paths.mailbox.source})`);
  if (report.paths.autoState) lines.push(`autoState: ${report.paths.autoState.path} (${report.paths.autoState.source})`);
  if (report.paths.customSessionDir) lines.push(`customSessionDir: ${report.paths.customSessionDir}`);
  for (const [label, d] of Object.entries(report.disk)) {
    lines.push(
      `disk ${label}: ${d.error ? `error=${d.error}` : `free=${d.freeBytes} total=${d.totalBytes}`} exists=${d.exists}`,
    );
  }
  lines.push(`lock: dir=${report.lock.dir} exists=${report.lock.exists} holder=${report.lock.holder ? JSON.stringify(report.lock.holder) : "none"}`);
  lines.push(`tx: count=${report.tx.count} unfinished=${report.tx.unfinished.length} usageBytes=${report.tx.usage.bytes}`);
  for (const u of report.tx.unfinished) lines.push(`  unfinished tx: ${u.txid}`);
  lines.push(`integrity: owners=${report.integrity.owners} claims=${report.integrity.claims} conflicts=${report.integrity.conflicts}`);
  if (report.integrityPolicy) {
    lines.push(
      `integrity policy: conservativeBlocking=${report.integrityPolicy.conservativeBlocking} skipped=${report.integrityPolicy.skipped.join(",")} blocks=${report.integrityPolicy.blocks.join("; ")}`,
    );
  }
  if (report.autoState?.inventory) {
    const inv = report.autoState.inventory;
    lines.push(
      `autoState inventory: sessionFiles=${inv.sessionFiles} timers=${inv.timers} timersBad=${inv.timersBad} bg=${inv.bg} waiting=${inv.waiting} waitingBySession=${inv.waitingBySession} heartbeat=${inv.heartbeat.exists ? `${inv.heartbeat.files}files/${inv.heartbeat.dirs}dirs` : "absent"} nextMarkers=${inv.nextMarkers.length} audit.log=${inv.auditLog.exists ? `present(${inv.auditLog.sizeBytes ?? "?"}B)` : "absent"} boot-consumed=${inv.bootConsumed.files}files/${inv.bootConsumed.dirs}dirs boot-done=${inv.bootDone.files}files/${inv.bootDone.dirs}dirs`,
    );
    for (const marker of inv.nextMarkers) {
      lines.push(`  next marker: ${marker.file}${marker.cwd ? ` cwd=${marker.cwd}` : ""}`);
    }
  }
  lines.push(`liveness live: ${report.liveness.live.length}`);
  for (const advisory of report.liveness.advisories ?? []) lines.push(`  [advisory ${advisory.class}] ${advisory.detail}`);
  for (const entry of report.liveness.live.slice(0, 20)) lines.push(`  [${entry.class}] ${entry.detail}`);
  lines.push(`blindSpots: ${report.liveness.blindSpots.join("; ")}`);
  if (report.warnings.length > 0) lines.push(`warnings: ${report.warnings.join("; ")}`);
  return lines.join("\n") + "\n";
}

function formatApplyText(result) {
  const lines = [];
  lines.push(`apply schema: ${result.schema}`);
  lines.push(
    `dryRun: ${result.dryRun} status: ${result.status}${result.txid ? ` txid: ${result.txid}` : ""}`,
  );
  if (result.txDir) lines.push(`txDir: ${result.txDir}`);
  if (result.plan) {
    const sum = result.plan.summary ?? {};
    lines.push(`planChecksum: ${result.plan.planChecksum ?? "(none)"}`);
    lines.push(
      `plan summary: moveable=${sum.moveable ?? 0} alreadyMigrated=${sum.alreadyMigrated ?? 0} companions=${sum.companions ?? 0} artifactsDirs=${sum.artifactsDirs ?? 0} conflicts=${result.plan.conflicts?.length ?? 0}`,
    );
  }
  if (result.conflicts?.length) {
    lines.push(`conflicts (${result.conflicts.length}):`);
    for (const c of result.conflicts.slice(0, 50)) {
      lines.push(`  [${c.class}] ${c.path ?? c.sessionId ?? ""} ${c.detail ?? ""}`.trim());
    }
  }
  if (result.applied?.length) {
    lines.push(`applied (${result.applied.length}):`);
    for (const a of result.applied) lines.push(`  ${a.sourcePath} -> ${a.targetPath}`);
  }
  if (result.artifacts?.length) {
    lines.push(`artifacts moved (${result.artifacts.length}):`);
    for (const a of result.artifacts) lines.push(`  bucket ${a.bucket}: ${a.sourceDir} -> ${a.targetDir}`);
  }
  if (result.residualRepairs?.length) {
    lines.push(`residual repairs (${result.residualRepairs.length}):`);
    for (const r of result.residualRepairs) {
      lines.push(
        `  [${r.class}] ${r.residualId ?? ""} ${r.sourceDir ?? r.sourcePath ?? ""} -> ${r.targetDir ?? r.targetPath ?? ""}`,
      );
    }
  }
  if (result.recovered?.length) {
    lines.push(`recovered unfinished tx (${result.recovered.length}):`);
    for (const r of result.recovered) lines.push(`  ${r.txid}: ${r.action}`);
  }
  if (result.warnings?.length) {
    lines.push(`warnings: ${result.warnings.join("; ")}`);
  }
  lines.push(result.rollbackWindow ?? ROLLBACK_WINDOW_LINE);
  return lines.join("\n") + "\n";
}

function formatVerifyText(result) {
  const lines = [];
  lines.push(`verify schema: ${result.schema}`);
  if (result.status === "precheck-failed") {
    lines.push(`status: precheck-failed code=${result.code ?? "unknown"} detail=${result.detail ?? ""}`);
    return lines.join("\n") + "\n";
  }
  lines.push(`ok: ${result.ok} mode: ${result.mode} itemsChecked: ${result.itemsChecked}`);
  lines.push(`source: ${result.source ? JSON.stringify(result.source) : "unknown"}`);
  lines.push(`sessionsDir: ${result.sessionsDir}`);
  if (result.failures.length === 0) {
    lines.push("failures: none (V1-V6 passed)");
  } else {
    lines.push(`failures (${result.failures.length}):`);
    for (const f of result.failures) lines.push(`  [${f.rule}] ${f.path ?? ""} ${f.detail}`);
  }
  if (result.advisories.length > 0) {
    lines.push(`advisories (${result.advisories.length}):`);
    for (const a of result.advisories) lines.push(`  ${a}`);
  }
  return lines.join("\n") + "\n";
}

function formatRollbackText(result) {
  const lines = [];
  lines.push(`rollback schema: ${result.schema}`);
  lines.push(`txid: ${result.txid} policy: ${result.policy} status: ${result.status}`);
  if (result.contract) lines.push(`contract: ${result.contract}`);
  if (result.code) lines.push(`code: ${result.code}`);
  if (result.detail) lines.push(`detail: ${result.detail}`);
  if (result.partial) lines.push("partial: true (appended bytes preserved)");
  if (result.files?.length) {
    lines.push(`files (${result.files.length}):`);
    for (const f of result.files) {
      lines.push(
        `  [${f.state}] ${f.scope ?? "top"} ${f.sourcePath ?? ""} <- ${f.targetPath ?? ""}${f.reason ? ` (${f.reason})` : ""}${f.extraBytes ? ` extraBytes=${f.extraBytes}` : ""}`,
      );
    }
  }
  if (result.companions?.length) {
    lines.push(`companions (${result.companions.length}):`);
    for (const c of result.companions) lines.push(`  ${c.targetDir} -> ${c.sourceDir}${c.ok === false ? ` (${c.reason ?? "refused"})` : ""}`);
  }
  if (result.artifacts?.length) {
    lines.push(`artifacts (${result.artifacts.length}):`);
    for (const a of result.artifacts) lines.push(`  ${a.targetDir} -> ${a.sourceDir}${a.ok === false ? ` (${a.reason ?? "refused"})` : ""}`);
  }
  return lines.join("\n") + "\n";
}

function rejectPhase2(options) {
  for (const unsupported of ["includeStray", "includeBad", "ignoreHubBoot"]) {
    if (options[unsupported]) {
      throw new MappingError(
        `--${unsupported.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())} is Phase 2+ and not supported in MVP-1`,
        { exitCode: 2 },
      );
    }
  }
}

function reportError(error, io) {
  const message = error && error.message ? error.message : String(error);
  io.stderr(`error: ${message}\n`);
  if (error && error.conflictClass) io.stderr(`conflict: ${error.conflictClass}\n`);
  if (error && error.code && !error.conflictClass && !(error instanceof MappingError)) {
    io.stderr(`code: ${error.code}\n`);
  }
  if (error && error.txid) io.stderr(`txid: ${error.txid}\n`);
  return Number.isInteger(error && error.exitCode) ? error.exitCode : 2;
}

function hasMappingArgs(options) {
  const repeat = options.repeat ?? { from: [], to: [], fromRoot: [], toRoot: [], map: [] };
  return (
    repeat.from.length + repeat.to.length + repeat.fromRoot.length + repeat.toRoot.length + repeat.map.length > 0
  );
}

export async function main(argv, io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) }) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.stderr(`error: ${error.message}\n`);
    io.stderr(firstScreenHelp());
    return error.exitCode ?? 2;
  }

  if (options.version && options._.length === 0) {
    io.stdout(`pi-session-rehome ${VERSION}\n`);
    return 0;
  }

  let command = options._[0] ?? null;
  if (options.help) {
    if (command === "selftest" && !options.all) {
      io.stdout(`selftest (dev/CI only): builds temp-dir fixtures, no network, never touches ~/.pi/agent.\nUse --help --all for all details.\n`);
      return 0;
    }
    io.stdout(options.all ? allHelp() : firstScreenHelp());
    return 0;
  }
  if (options.version && command) {
    io.stdout(`pi-session-rehome ${VERSION}\n`);
    return 0;
  }
  if (!command) {
    io.stderr(firstScreenHelp());
    return 2;
  }
  if (options._.length > 1) {
    io.stderr(`error: unexpected positional argument: ${options._[1]}\n`);
    return 2;
  }
  if (command === "doctor") {
    command = "scan";
    options.doctor = true;
  }

  if (command === "selftest") {
    let result;
    try {
      result = runSelftest({
        injectBad: Boolean(options.injectBad),
        injectSkip: Boolean(options.injectSkip),
      });
    } catch (error) {
      io.stderr(`FAIL selftest-crash: ${error.message}\n`);
      return 1;
    }
    for (const r of result.results) {
      io.stdout(`${r.status} ${r.name}${r.detail ? `: ${r.detail}` : ""}\n`);
    }
    if (result.ok) {
      io.stdout(`selftest: ${result.results.length} checks passed\n`);
      return 0;
    }
    io.stderr(
      `selftest: FAILED (${result.results.filter((r) => r.status !== "PASS").length} non-PASS checks)\n`,
    );
    return 1;
  }

  if (command === "apply") {
    try {
      rejectPhase2(options);
      const paths = resolvePaths(options);
      const liveOpts = livenessOptions(options, { agentDir: paths.agentDir });
      if (options.minFreeBytes !== undefined && !Number.isFinite(options.minFreeBytes)) {
        throw new MappingError("--min-free-bytes must be a number", { exitCode: 2 });
      }
      const mappings = collectMappings(options);
      const residualSelection = residualSelectionFromOptions(options);
      if (options.planFile && residualSelection) {
        throw new MappingError("--repair/--repair-id/--repair-all cannot be combined with --plan (the plan file already fixes residualRepairs)", { exitCode: 2 });
      }
      const freshWindow = Number.isFinite(options.freshWindow) ? options.freshWindow : 120;
      const { exitCode, result } = runApply({
        options: {
          dryRun: Boolean(options.dryRun),
          yes: Boolean(options.yes),
          mode: options.mode ?? "move",
          backup: options.backup ?? "header",
          ignoreFresh: Boolean(options.ignoreFresh),
          pruneEmptyBuckets: Boolean(options.pruneEmptyBuckets),
          minFreeBytes: options.minFreeBytes,
          allowBucketCollision: Boolean(options.allowBucketCollision),
          allowMismatchedDirs: Boolean(options.allowMismatchedDirs),
          freshWindow,
          planFile: options.planFile,
          includeResiduals: Boolean(options.residual),
          residualSelection,
        },
        paths,
        liveOptions: liveOpts,
        mappings,
        io,
      });
      if (options.json) emitJson(result, io);
      else if (!options.quiet) io.stdout(formatApplyText(result));
      return exitCode;
    } catch (error) {
      return reportError(error, io);
    }
  }

  if (command === "verify") {
    try {
      rejectPhase2(options);
      const paths = resolvePaths(options);
      const liveOpts = livenessOptions(options, { agentDir: paths.agentDir });
      if (!options.tx && !options.planFile && !hasMappingArgs(options)) {
        throw new MappingError("verify requires --tx <id>, --plan <file>, or mapping arguments", { exitCode: 2 });
      }
      if (options.mode && !["move", "copy"].includes(options.mode)) {
        throw new MappingError(`invalid --mode "${options.mode}" (expected move|copy)`, { exitCode: 2 });
      }
      const mappings = hasMappingArgs(options) ? collectMappings(options) : null;
      const residualSelection = residualSelectionFromOptions(options);
      const { exitCode, result } = runVerify({
        paths,
        options: {
          ...liveOpts,
          mode: options.mode,
          allowBucketCollision: Boolean(options.allowBucketCollision),
          includeResiduals: Boolean(options.residual),
          residualSelection,
        },
        mappings,
        planFile: options.planFile,
        txid: options.tx,
      });
      if (options.json) emitJson(result, io);
      else if (!options.quiet) io.stdout(formatVerifyText(result));
      return exitCode;
    } catch (error) {
      return reportError(error, io);
    }
  }

  if (command === "rollback") {
    try {
      rejectPhase2(options);
      if (!options.tx) {
        throw new MappingError("rollback requires --tx <id>", { exitCode: 2 });
      }
      const paths = resolvePaths(options);
      const { exitCode, result } = runRollback({
        paths,
        options: { tx: options.tx, rollbackPolicy: options.rollbackPolicy ?? "refuse" },
      });
      if (options.json) emitJson(result, io);
      else if (!options.quiet) io.stdout(formatRollbackText(result));
      return exitCode;
    } catch (error) {
      return reportError(error, io);
    }
  }

  if (command !== "scan" && command !== "plan") {
    io.stderr(`error: unknown command "${command}"\n`);
    io.stderr(firstScreenHelp());
    return 2;
  }

  try {
    rejectPhase2(options);
    const paths = resolvePaths(options);
    const liveOpts = livenessOptions(options, { agentDir: paths.agentDir });
    const customSessionDir = paths.customSessionDir;
    const freshWindow = Number.isFinite(options.freshWindow) ? options.freshWindow : 120;

    if (command === "scan" && options.doctor) {
      if (residualSelectionFromOptions(options)) {
        throw new MappingError("--repair/--repair-id/--repair-all apply to plan/apply only", { exitCode: 2 });
      }
      const inventory = scanSessions({ sessionsDir: paths.sessionsDir, customSessionDir });
      const report = buildDoctorReport({
        agentDir: paths.agentDir,
        sessionsDir: paths.sessionsDir,
        stateDir: paths.stateDir,
        pathsInfo: {
          agentDirSource: paths.agentDirSource,
          sessionsDirSource: paths.sessionsDirSource,
          stateDirSource: paths.stateDirSource,
          customSessionDir,
        },
        options: {
          ...liveOpts,
          sessionIds: inventory.sessions.map((r) => r.sessionId).filter(Boolean),
          sessionPaths: inventory.sessions.map((r) => r.path),
          sessionCwds: inventory.sessions.map((r) => r.headerCwd).filter(Boolean),
        },
      });
      if (options.json) emitJson(report, io);
      else if (!options.quiet) io.stdout(formatDoctorText(report));
      return 0;
    }

    if (command === "scan") {
      const residualSelection = residualSelectionFromOptions(options);
      if (residualSelection) {
        throw new MappingError("--repair/--repair-id/--repair-all apply to plan/apply only", { exitCode: 2 });
      }
      const inventory = scanSessions({ sessionsDir: paths.sessionsDir, customSessionDir });
      const json = scanToJson(inventory, { agentDir: paths.agentDir });
      if (options.residual) {
        const residualMappings = hasMappingArgs(options) ? collectMappings(options) : [];
        const residuals = classifyResiduals({ inventory, mappings: residualMappings });
        json.residuals = residuals.map(toPublicResidual);
      }
      if (options.json) emitJson(json, io);
      else if (!options.quiet) io.stdout(formatScanText(json, options));
      return 0;
    }

    // plan
    const mappings = collectMappings(options);
    if (mappings.length === 0) {
      throw new MappingError(
        "plan requires at least one mapping (--from/--to, --from-root/--to-root, or --map <file>)",
        { exitCode: 2 },
      );
    }
    if (options.mode && !["move", "copy"].includes(options.mode)) {
      throw new MappingError(`invalid --mode "${options.mode}" (expected move|copy)`, { exitCode: 2 });
    }
    const residualSelection = residualSelectionFromOptions(options);
    const inventory = scanSessions({ sessionsDir: paths.sessionsDir, customSessionDir });
    const plan = buildPlan({
      inventory,
      mappings,
      options: {
        agentDir: paths.agentDir,
        ...liveOpts,
        freshWindow,
        mode: options.mode ?? "move",
        allowBucketCollision: Boolean(options.allowBucketCollision),
        includeResiduals: Boolean(options.residual),
        residualSelection,
      },
    });
    if (options.printChecksumInput) {
      io.stdout(canonicalJson(planChecksumInput(plan)) + "\n");
      io.stderr(ROLLBACK_WINDOW_LINE + "\n");
    } else if (options.json) {
      emitJson(plan, io);
      io.stderr(ROLLBACK_WINDOW_LINE + "\n");
    } else if (!options.quiet) {
      io.stdout(formatPlanText(plan));
    } else {
      io.stderr(ROLLBACK_WINDOW_LINE + "\n");
    }
    const planBlockingConflicts = findBlockingApplyConflicts(plan);
    if (planBlockingConflicts.length > 0) {
      io.stderr(
        `error: plan has blocking conflict(s): ${planBlockingConflicts.map((c) => c.class).join(", ")}\n`,
      );
      return 3;
    }
    if (options.failOnLive && plan.liveness.live.length > 0) {
      io.stderr(`error: live session signals present (${plan.liveness.live.length}); --fail-on-live requested\n`);
      return 5;
    }
    return 0;
  } catch (error) {
    return reportError(error, io);
  }
}
