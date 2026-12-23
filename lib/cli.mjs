/**
 * CLI entry: argument parsing, help/version, read-only scan/plan/doctor/selftest,
 * and honest exit-2 placeholders for apply/verify/rollback (MVP-0 is read-only).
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
} from "./paths.mjs";
import { scanSessions, scanToJson, summarizeInventory, buildMismatchGroups } from "./scan.mjs";
import { MappingError, parseCliMappings, parseMappingFile, validateMappings, describeMappings } from "./mapping.mjs";
import { buildPlan, canonicalJson, planChecksumInput, ROLLBACK_WINDOW_LINE, PLAN_SCHEMA } from "./plan.mjs";
import { buildDoctorReport } from "./doctor.mjs";
import { collectLiveness } from "./preflight.mjs";
import { runSelftest } from "./selftest.mjs";

let VERSION = "0.1.0";
try {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (pkg.version) VERSION = pkg.version;
} catch {
  // keep fallback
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
  ["--inject-bad", "injectBad"],
  ["--inject-skip", "injectSkip"],
  ["--ignore-fresh", "ignoreFresh"],
  ["--ignore-hub-boot", "ignoreHubBoot"],
  ["--include-stray", "includeStray"],
  ["--include-bad", "includeBad"],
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
  "--plan",
  "--tx",
  "--rollback-policy",
]);

const REPEATABLE = new Set(["--from", "--to", "--from-root", "--to-root", "--map"]);

export function parseArgs(argv) {
  const options = { _: [], json: false };
  const repeat = { from: [], to: [], fromRoot: [], toRoot: [], map: [] };
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === "--") {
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
        options[BOOLEAN_FLAGS.get(flag)] = true;
        i++;
        continue;
      }
      if (VALUE_FLAGS.has(flag)) {
        const value = inlineValue !== undefined ? inlineValue : argv[i + 1];
        if (value === undefined || (!inlineValue && argv[i + 1] === undefined)) {
          throw new MappingError(`missing value for ${flag}`, { exitCode: 2 });
        }
        const advance = inlineValue !== undefined ? 1 : 2;
        if (flag === "--from") repeat.from.push(value);
        else if (flag === "--to") repeat.to.push(value);
        else if (flag === "--from-root") repeat.fromRoot.push(value);
        else if (flag === "--to-root") repeat.toRoot.push(value);
        else if (flag === "--map") repeat.map.push(value);
        else if (flag === "--agent-dir") options.agentDir = value;
        else if (flag === "--sessions-dir") options.sessionsDir = value;
        else if (flag === "--state-dir") options.stateDir = value;
        else if (flag === "--session-dir") options.customSessionDir = value;
        else if (flag === "--custom-session-dir") options.customSessionDir = value;
        else if (flag === "--proc-dir") options.procDir = value;
        else if (flag === "--hub-dir") options.hubDir = value;
        else if (flag === "--pi-web-dir") options.piWebDir = value;
        else if (flag === "--pan-sync-dir") options.panSyncDir = value;
        else if (flag === "--fresh-window") options.freshWindow = Number(value);
        else if (flag === "--mode") options.mode = value;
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
  return `pi-session-rehome ${VERSION} — offline pi session ownership migration CLI (read-only MVP-0)

Usage:
  pi-session-rehome <command> [options]

Commands:
  scan      Read-only inventory of the sessions tree (--by-claimed-cwd, --doctor)
  plan      Compute a migration plan from mappings; never writes (JSON summary + planChecksum)
  apply     Execute a plan (not implemented in MVP-0; exits 2, writes nothing)
  verify    Verify a migrated plan/transaction (not implemented in MVP-0; exits 2)
  rollback  Roll back a transaction (not implemented in MVP-0; exits 2)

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
  --dry-run, -n            no writes (all MVP-0 commands are read-only)
  --quiet / --verbose
  --fail-on-live           plan exits 5 when liveness signals are present (default: report only)
  --allow-bucket-collision accept merging into a target bucket hosting other cwds
  --print-checksum-input   plan: print canonical checksum input
  --help                   this help
  --help --all             full help including dev/CI-only commands
  --version
`;
}

export function allHelp() {
  return `${firstScreenHelp()}
Dev/CI-only and hidden options (--help --all):
  selftest                 temp-dir fixture self-check (no network, never touches real ~/.pi/agent)
                           --inject-bad makes selftest fail on purpose (gate negative control)
                           --inject-skip emits a real SKIP (must not count as green; gate self-proof)
  doctor                   hidden alias of scan --doctor

Read-only liveness fixture overrides (also honored for tests):
  --proc-dir <dir>         default /proc (missing dir => blind spot declared)
  --hub-dir <dir>          default ~/.config/pi-hub
  --pi-web-dir <dir>       default ~/.pi-web
  --pan-sync-dir <dir>     default ~/.local/state/pan-sync
  --mode move|copy         default move; copy only previews copy-mode-duplicate-id warnings
  --fresh-window <sec>     default 120

Phase 2+ flags (NOT implemented in MVP-0; rejected if used):
  --include-stray --include-bad --keep-source --backup copy|none --prune-tx --prune-sources
  --rewrite-orphan-children-parent --rewrite-custom-session-dir-headers --rollback-policy append
`;
}

function resolvePaths(options) {
  const home = homedir();
  const env = process.env;
  const agent = resolveAgentDir({ agentDir: options.agentDir, env, homeDir: home });
  const sessions = resolveSessionsDir({ sessionsDir: options.sessionsDir, agentDirPath: agent.path, env, homeDir: home });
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

function livenessOptions(options) {
  const home = homedir();
  return {
    procDir: options.procDir ?? process.env.PI_SESSION_REHOME_PROC_DIR ?? "/proc",
    hubDir: options.hubDir ?? process.env.PI_SESSION_REHOME_HUB_DIR ?? join(home, ".config", "pi-hub"),
    piWebDir: options.piWebDir ?? process.env.PI_SESSION_REHOME_PI_WEB_DIR ?? join(home, ".pi-web"),
    panSyncDir: options.panSyncDir ?? process.env.PI_SESSION_REHOME_PAN_SYNC_DIR ?? join(home, ".local", "state", "pan-sync"),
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
  lines.push(`liveness live: ${report.liveness.live.length}`);
  for (const entry of report.liveness.live.slice(0, 20)) lines.push(`  [${entry.class}] ${entry.detail}`);
  lines.push(`blindSpots: ${report.liveness.blindSpots.join("; ")}`);
  if (report.warnings.length > 0) lines.push(`warnings: ${report.warnings.join("; ")}`);
  return lines.join("\n") + "\n";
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
    return 0;
  }
  if (command === "doctor") {
    command = "scan";
    options.doctor = true;
  }

  if (["apply", "verify", "rollback"].includes(command)) {
    io.stderr(
      `error: "${command}" is not implemented in MVP-0 (read-only phase). No files were read or written; re-run with scan/plan.\n`,
    );
    return 2;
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

  if (command !== "scan" && command !== "plan") {
    io.stderr(`error: unknown command "${command}"\n`);
    io.stderr(firstScreenHelp());
    return 2;
  }

  try {
    for (const unsupported of ["includeStray", "includeBad", "ignoreHubBoot"]) {
      if (options[unsupported]) {
        throw new MappingError(`--${unsupported.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())} is Phase 2+ and not supported in MVP-0`, { exitCode: 2 });
      }
    }
    const paths = resolvePaths(options);
    const liveOpts = livenessOptions(options);
    const customSessionDir = paths.customSessionDir;
    const freshWindow = Number.isFinite(options.freshWindow) ? options.freshWindow : 120;

    if (command === "scan" && options.doctor) {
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
        },
      });
      if (options.json) emitJson(report, io);
      else if (!options.quiet) io.stdout(formatDoctorText(report));
      return 0;
    }

    if (command === "scan") {
      const inventory = scanSessions({ sessionsDir: paths.sessionsDir, customSessionDir });
      const json = scanToJson(inventory, { agentDir: paths.agentDir });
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
      },
    });
    if (options.printChecksumInput) {
      io.stdout(canonicalJson(planChecksumInput(plan)) + "\n");
    } else if (options.json) {
      emitJson(plan, io);
      io.stderr(ROLLBACK_WINDOW_LINE + "\n");
    } else if (!options.quiet) {
      io.stdout(formatPlanText(plan));
    } else {
      io.stderr(ROLLBACK_WINDOW_LINE + "\n");
    }
    if (options.failOnLive && plan.liveness.live.length > 0) {
      io.stderr(`error: live session signals present (${plan.liveness.live.length}); --fail-on-live requested\n`);
      return 5;
    }
    return 0;
  } catch (error) {
    if (error instanceof MappingError) {
      io.stderr(`error: ${error.message}\n`);
      if (error.conflictClass) io.stderr(`conflict: ${error.conflictClass}\n`);
      return error.exitCode;
    }
    io.stderr(`error: ${error && error.message ? error.message : String(error)}\n`);
    return 2;
  }
}
