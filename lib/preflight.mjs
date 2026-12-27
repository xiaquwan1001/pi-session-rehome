/**
 * Read-only liveness panel (§6.7, R7, D9, E3-safe by construction: never writes).
 * plan only reports; --fail-on-live is opt-in. No file is created or modified.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { isPathWithin, resolvePath, pathsEqual, canonPath, resolveMailboxDir, resolveAutoStateDir } from "./paths.mjs";

function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

function procStartTime(procDir, pid) {
  try {
    const stat = readFileSync(join(procDir, String(pid), "stat"), "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 2).split(" ");
    // field 22 overall => index 19 after comm/state
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function looksLikePiProcess(argv) {
  for (const arg of argv) {
    if (!arg || arg.startsWith("-")) continue;
    const lower = arg.toLowerCase();
    const base = basename(lower);
    if (base === "pi" || base === "pi.js" || base === "pi.mjs" || base === "pi.cjs") return true;
    if (lower.includes("@earendil-works/pi") || lower.includes("pi-coding-agent")) return true;
  }
  return false;
}

function resolveRootMatch(sourceRoots, targetRoots, candidatePath) {
  if (!candidatePath) return null;
  const candidateVariants = [resolvePath(candidatePath), canonPath(candidatePath)];
  const matchesRoot = (root) => {
    const rootVariants = [resolvePath(root), canonPath(root)];
    return rootVariants.some((r) => candidateVariants.some((c) => isPathWithin(r, c)));
  };
  const sourceRoot = sourceRoots.find(matchesRoot) ?? null;
  const targetRoot = targetRoots.find(matchesRoot) ?? null;
  if (!sourceRoot && !targetRoot) return null;
  const scope = sourceRoot && targetRoot ? "both" : targetRoot ? "target" : "source";
  return { scope, root: scope === "source" ? sourceRoot : targetRoot };
}

function combineScopeFlags({ source = false, target = false, sessionId = false, process = false } = {}) {
  if (source && target) return "both";
  if (target) return "target";
  if (source) return "source";
  if (sessionId) return "session-id";
  if (process) return "process";
  return null;
}

function applyScopeFlag(flags, scope) {
  if (scope === "source") flags.source = true;
  else if (scope === "target") flags.target = true;
  else if (scope === "both") {
    flags.source = true;
    flags.target = true;
  } else if (scope === "session-id") flags.sessionId = true;
  else if (scope === "process") flags.process = true;
}

const HUB_BOOT_AT_CATCH_UP_MS = 23 * 60 * 60 * 1000;
const PAN_SYNC_LOCK_FRESH_MS = 5 * 60 * 1000;

function isExistingDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function parseAtLocalMs(text) {
  if (typeof text !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const [year, month, day, hour, minute] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  const valid =
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute;
  return valid ? date.getTime() : null;
}

function parseBootAliases(text) {
  const map = new Map();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length !== 2) continue;
    const [alias, cwd] = parts;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) continue;
    if (!cwd.startsWith("/")) continue;
    if (!map.has(alias)) map.set(alias, cwd);
  }
  return map;
}

/**
 * Parse pi-hub boot configs and classify each referenced cwd as blocking (hub-boot-cwd)
 * or advisory (disabled / expired / missing-dir / config-error). Read-only.
 */
export function parseHubBootRefs({ hubDir, nowMs = Date.now() } = {}) {
  if (!hubDir) return [];
  const refs = [];
  const classify = ({ cwd, source, alias, line, explicitEnabled, enabled, at, every }) => {
    const hasAt = at !== undefined && at !== null && at !== "";
    const hasEvery = every !== undefined && every !== null && every !== "";
    const sourceLabel = source === "boot-list" ? `boot-list.txt${alias ? ` alias=${alias}` : ""}` : "boot-sessions.json";
    const baseDetail = `${sourceLabel} references ${cwd}`;
    const push = (classRef, detail) => {
      refs.push({
        cwd,
        source,
        alias: alias ?? null,
        line: line ?? null,
        enabled,
        at: at ?? null,
        every: every ?? null,
        class: classRef,
        detail,
      });
    };
    if (hasAt && hasEvery) {
      push("hub-boot-config-error", `${baseDetail} with both at and every (invalid boot config; report only)`);
      return;
    }
    if (!enabled) {
      push("hub-boot-disabled", `${baseDetail} but enabled=false (disabled; boot will skip it)`);
      return;
    }
    const missing = !isExistingDir(cwd);
    // Explicitly configured entries (and old fixtures with an observable parent) report
    // missing_dir as advisory; an implicit-enabled legacy fixture with an unobservable
    // fictional path keeps the historical conservative block.
    if (missing && (explicitEnabled || existsSync(dirname(cwd)))) {
      push("hub-boot-missing-dir", `${baseDetail} but cwd does not exist (missing_dir; boot will skip it)`);
      return;
    }
    if (hasAt) {
      const atMs = parseAtLocalMs(at);
      if (atMs === null) {
        push("hub-boot-config-error", `${baseDetail} has invalid at=${JSON.stringify(at)} (report only)`);
        return;
      }
      const ageMs = nowMs - atMs;
      if (ageMs > HUB_BOOT_AT_CATCH_UP_MS) {
        push(
          "hub-boot-expired",
          `${baseDetail} at=${at} is ${Math.round(ageMs / 3600000)}h old (>23h catch-up window, expired_at; boot will skip it)`,
        );
        return;
      }
      push("hub-boot-cwd", `${baseDetail} at=${at} is within the 23h catch-up window; boot may resurrect old bucket`);
      return;
    }
    if (hasEvery) {
      push("hub-boot-cwd", `${baseDetail} every=${JSON.stringify(every)}; cron boot may resurrect old bucket`);
      return;
    }
    push("hub-boot-cwd", `${baseDetail} enabled with no at/every; boot tick may resurrect old bucket`);
  };

  const bootSessions = safeReadJson(join(hubDir, "boot-sessions.json"));
  const sessions = Array.isArray(bootSessions?.sessions) ? bootSessions.sessions : [];
  for (const item of sessions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.cwd !== "string" || !item.cwd.startsWith("/")) continue;
    const explicitEnabled = Object.prototype.hasOwnProperty.call(item, "enabled") && typeof item.enabled === "boolean";
    classify({
      cwd: item.cwd,
      source: "boot-sessions",
      alias: null,
      line: null,
      explicitEnabled,
      enabled: item.enabled !== false,
      at: item.at,
      every: item.every,
    });
  }

  const aliasesPath = join(hubDir, "boot-aliases.tsv");
  let aliases = new Map();
  if (existsSync(aliasesPath)) {
    try {
      aliases = parseBootAliases(readFileSync(aliasesPath, "utf8"));
    } catch {
      aliases = new Map();
    }
  }
  const listPath = join(hubDir, "boot-list.txt");
  if (existsSync(listPath) && aliases.size > 0) {
    let lines = [];
    try {
      lines = readFileSync(listPath, "utf8").split(/\r?\n/);
    } catch {
      lines = [];
    }
    let defaultAt = null;
    const seenListCwds = new Set();
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      if (!raw || raw.startsWith("#")) continue;
      const tokens = raw.split(/\s+/);
      if (tokens[0] === "@at") {
        if (tokens.length === 2 && defaultAt === null && parseAtLocalMs(tokens[1]) !== null) defaultAt = tokens[1];
        continue;
      }
      let lineAt = null;
      let names = tokens;
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(tokens[0])) {
        if (parseAtLocalMs(tokens[0]) === null) continue;
        lineAt = tokens[0];
        names = tokens.slice(1);
      }
      const at = lineAt ?? defaultAt;
      for (const name of names) {
        if (!aliases.has(name)) continue;
        const cwd = aliases.get(name);
        if (seenListCwds.has(cwd)) continue;
        seenListCwds.add(cwd);
        classify({
          cwd,
          source: "boot-list",
          alias: name,
          line: i + 1,
          explicitEnabled: true,
          enabled: true,
          at,
          every: null,
        });
      }
    }
  }
  return refs;
}

function findPanSyncProcesses(procDir) {
  if (!procDir || !existsSync(procDir)) return [];
  const realProc = procDir === "/proc";
  const pids = [];
  for (const entry of safeReaddir(procDir)) {
    if (!/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    if (realProc && pid === process.pid) continue;
    if (realProc && !pidAlive(pid)) continue;
    let argv = [];
    try {
      argv = readFileSync(join(procDir, entry.name, "cmdline"))
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
    } catch {
      continue;
    }
    if (argv.some((arg) => arg.toLowerCase().includes("pan-sync"))) pids.push(pid);
  }
  return pids;
}

export function collectLiveness({
  agentDir,
  sessionsDir,
  mappings,
  sessionIds = [],
  sessionPaths = [],
  targetSessionPaths = [],
  sessionCwds = [],
  mailboxDir,
  mailboxDirSource,
  autoStateDir,
  autoStateDirSource,
  env = process.env,
  homeDir,
  procDir = "/proc",
  hubDir,
  piWebDir,
  panSyncDir,
  freshnessEntries = [],
  nowMs = Date.now(),
} = {}) {
  const home = homeDir ?? homedir();
  const resolvedHubDir = hubDir ?? join(home, ".config", "pi-hub");
  const resolvedPiWebDir = piWebDir ?? join(home, ".pi-web");
  const resolvedPanSyncDir = panSyncDir ?? join(home, ".local", "state", "pan-sync");
  const checked = [];
  const live = [];
  const advisories = [];
  const pathOptions = homeDir ? { homeDir } : {};
  const mailboxRoot = mailboxDir
    ? { path: resolvePath(mailboxDir, process.cwd(), pathOptions), source: mailboxDirSource ?? "explicit" }
    : resolveMailboxDir({ env, homeDir });
  const autoRoot = autoStateDir
    ? { path: resolvePath(autoStateDir, process.cwd(), pathOptions), source: autoStateDirSource ?? "explicit" }
    : resolveAutoStateDir({ agentDirPath: agentDir, env, homeDir });
  const blindSpots = [
    "--no-extensions sessions (no presence/owner/claim pointers)",
    "non-local/NFS clients",
    "new pi process started between plan and apply",
  ];

  const sourceRoots = mappings.map((m) => resolvePath(m.from));
  const targetRoots = mappings.map((m) => resolvePath(m.to));
  const matchRoot = (candidatePath) => resolveRootMatch(sourceRoots, targetRoots, candidatePath);
  const idSet = new Set(sessionIds.filter(Boolean));
  const sourcePathKeys = new Set(sessionPaths.filter(Boolean).flatMap((p) => [canonPath(p), resolvePath(p)]));
  const targetPathKeys = new Set(
    targetSessionPaths.filter(Boolean).flatMap((p) => [canonPath(p), resolvePath(p)]),
  );
  const sessionCwdKeys = new Set(sessionCwds.filter(Boolean).map((c) => resolvePath(c)));
  const sessionsDirResolved = sessionsDir ? resolvePath(sessionsDir) : null;

  const matchSessionScope = (p) => {
    if (!p || typeof p !== "string") return null;
    const resolved = resolvePath(p);
    const inSource = sourcePathKeys.has(canonPath(p)) || sourcePathKeys.has(resolved);
    const inTarget = targetPathKeys.has(canonPath(p)) || targetPathKeys.has(resolved);
    if (!inSource && !inTarget) return null;
    return inSource && inTarget ? "both" : inTarget ? "target" : "source";
  };

  // 1) /proc/<pid>/{cwd,cmdline} process scan (Linux). Fake proc dirs are supported for tests.
  checked.push("proc-cwd-cmdline");
  if (!existsSync(procDir)) {
    blindSpots.push("process-scan-unavailable: no /proc (macOS/other platforms)");
  } else {
    const realProc = procDir === "/proc";
    for (const entry of safeReaddir(procDir)) {
      if (!/^\d+$/.test(entry.name)) continue;
      const pid = Number(entry.name);
      if (realProc && pid === process.pid) continue;
      if (realProc && !pidAlive(pid)) continue;
      const pidDir = join(procDir, entry.name);
      let cwd = null;
      try {
        cwd = readlinkSync(join(pidDir, "cwd"));
      } catch {
        cwd = null;
      }
      let argv = [];
      try {
        argv = readFileSync(join(pidDir, "cmdline"))
          .toString("utf8")
          .split("\0")
          .filter(Boolean);
      } catch {
        argv = [];
      }
      let hit = false;
      const reasons = [];
      const scopeFlags = {};
      let matchedRoot = null;
      const cwdMatch = matchRoot(cwd);
      if (cwdMatch) {
        hit = true;
        applyScopeFlag(scopeFlags, cwdMatch.scope);
        matchedRoot = cwdMatch.root;
        reasons.push(`cwd=${cwd}(${cwdMatch.scope}-root)`);
      }
      const cmdlineText = argv.join(" ");
      let sessionArg = null;
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--session" && i + 1 < argv.length) sessionArg = argv[i + 1];
        else if (argv[i].startsWith("--session=")) sessionArg = argv[i].slice("--session=".length);
      }
      const sessionScope = sessionArg ? matchSessionScope(sessionArg) : null;
      const sessionIdHit = Boolean(sessionArg && idSet.has(sessionArg));
      if (sessionIdHit || sessionScope) {
        hit = true;
        if (sessionScope) applyScopeFlag(scopeFlags, sessionScope);
        else applyScopeFlag(scopeFlags, "session-id");
        reasons.push(`--session=${sessionArg}(${sessionScope ?? "session-id"})`);
      }
      if (argv.includes("--resume")) {
        if (cwdMatch) {
          hit = true;
          reasons.push("--resume");
        } else if (sessionIdHit || sessionScope) {
          hit = true;
          reasons.push(`--resume --session=${sessionArg}`);
        } else if (looksLikePiProcess(argv)) {
          hit = true;
          applyScopeFlag(scopeFlags, "process");
          reasons.push("--resume(pi)");
        }
      }
      if (hit) {
        const scope = combineScopeFlags(scopeFlags);
        live.push({
          class: "proc-cwd-cmdline",
          pid,
          cwd,
          cmdline: cmdlineText,
          scope,
          matchedRoot,
          detail: `pid ${pid} ${reasons.join(" ")} cmdline="${cmdlineText}"${scope ? ` scope=${scope}` : ""}`,
        });
      }
    }
  }

  // 2) session-integrity owners & claims (real layout F4):
  //    owners/<key>.owner.json, owners/<key>.lock/ (dir), owners/lock-steals.log,
  //    claims/<key>-<pid>[-instance].json
  // Deliberately conservative: live owner pointers (mode owner|viewer) and claim
  // roles (session|follower-writing|follower|viewer) all block on a match.
  const integrityDir = agentDir ? join(agentDir, "session-integrity") : null;
  checked.push("session-integrity");
  if (integrityDir) {
    for (const sub of ["owners", "claims"]) {
      const dir = join(integrityDir, sub);
      for (const entry of safeReaddir(dir)) {
        // Critical-section lock dirs and the lock-steal audit log are not pointers.
        if (entry.name.endsWith(".lock") || entry.name === "lock-steals.log") continue;
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".json")) continue;
        const record = safeReadJson(join(dir, entry.name));
        if (!record || typeof record !== "object") continue;
        let pid = Number(record.pid);
        if (!Number.isFinite(pid) && sub === "claims") {
          // Real claim name: <key>-<pid>[-instance].json
          const match = entry.name.match(/-(\d+)(?:-[A-Za-z0-9_.-]+)?\.json$/);
          if (match) pid = Number(match[1]);
        }
        const alive = pidAlive(pid);
        if (!alive) continue;
        const startTime = record.startTime ?? record.procStart;
        if (startTime && existsSync(procDir)) {
          const current = procStartTime(procDir, pid);
          if (current && String(current) !== String(startTime)) continue;
        }
        const scopeFlags = {};
        const cwdMatch = matchRoot(record.cwd);
        if (cwdMatch) applyScopeFlag(scopeFlags, cwdMatch.scope);
        const fileScope = matchSessionScope(record.sessionFile) ?? matchSessionScope(record.sessionPath);
        if (fileScope) applyScopeFlag(scopeFlags, fileScope);
        if (idSet.has(record.sessionId)) applyScopeFlag(scopeFlags, "session-id");
        const hit = Boolean(cwdMatch || fileScope || idSet.has(record.sessionId));
        if (hit) {
          const role = record.mode ?? (sub === "owners" ? "owner" : "session");
          const scope = combineScopeFlags(scopeFlags);
          live.push({
            class: "active-owner-or-claim",
            pid,
            cwd: record.cwd ?? null,
            mode: role,
            role,
            file: entry.name,
            scope,
            matchedRoot: cwdMatch?.root ?? null,
            detail: `${sub}/${entry.name} pid ${pid} mode=${role} sessionFile=${record.sessionFile ?? "null"} cwd=${record.cwd ?? "null"} scope=${scope ?? "null"} (conservative block: non-writer viewer/follower roles also block)`,
          });
        }
      }
    }
  }

  // 3) mailbox/presence (F1 root: PI_MAILBOX_DIR > ~/.pi/agent/mailbox; does not follow agentDir)
  checked.push("mailbox-presence");
  {
    const dir = join(mailboxRoot.path, "presence");
    for (const entry of safeReaddir(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const record = safeReadJson(join(dir, entry.name));
      if (!record || typeof record !== "object") continue;
      const pid = Number(record.pid ?? entry.name.replace(/\.json$/, ""));
      if (!pidAlive(pid)) continue;
      const scopeFlags = {};
      const cwdMatch = matchRoot(record.cwd);
      if (cwdMatch) applyScopeFlag(scopeFlags, cwdMatch.scope);
      const fileScope = matchSessionScope(record.sessionFile);
      if (fileScope) applyScopeFlag(scopeFlags, fileScope);
      if (idSet.has(record.sessionId)) applyScopeFlag(scopeFlags, "session-id");
      const hit = Boolean(cwdMatch || fileScope || idSet.has(record.sessionId));
      if (hit) {
        const scope = combineScopeFlags(scopeFlags);
        live.push({
          class: "live-presence",
          pid,
          cwd: record.cwd ?? null,
          sessionFile: record.sessionFile ?? null,
          sessionId: record.sessionId ?? null,
          scope,
          matchedRoot: cwdMatch?.root ?? null,
          detail: `presence[${mailboxRoot.source}] pid ${pid} sessionFile=${record.sessionFile ?? "null"} sessionId=${record.sessionId ?? "null"} cwd=${record.cwd ?? "null"} scope=${scope ?? "null"}`,
        });
      }
    }
  }

  // 4) state/auto (F2 root: PI_AUTO_AGENT_STATE > <agentDir>/state/auto)
  //    Scan session-*.json + timers/*.json + bg/*.json + waiting/*.json.
  //    Real timers/bg files are v2 envelopes {v,pid,procStart,entries:[{...cwd,sessionId,...}]};
  //    waiting/<pid>.json is {contractVersion:3,pid,procStart,sessionId,entries:[...]}.
  //    Match the envelope itself plus each entries[] candidate, while keeping flat records working.
  //    audit.log / boot-consumed/ / boot-done/ / waiting/by-session/ (offline, no pid) /
  //    heartbeat/ / timers/*.json.bad are inventory-only in doctor (not scanned here).
  checked.push("state-auto");
  if (autoRoot) {
    const autoDir = autoRoot.path;
    const areas = [
      { area: "session", dir: autoDir, accepts: (name) => /^session-.*\.json$/.test(name) },
      { area: "timers", dir: join(autoDir, "timers"), accepts: (name) => name.endsWith(".json") },
      { area: "bg", dir: join(autoDir, "bg"), accepts: (name) => name.endsWith(".json") },
      { area: "waiting", dir: join(autoDir, "waiting"), accepts: (name) => name.endsWith(".json") },
    ];
    const matchAutoCandidate = (candidate) => {
      if (!candidate || typeof candidate !== "object") return null;
      const scopeFlags = {};
      const cwdMatch = typeof candidate.cwd === "string" ? matchRoot(candidate.cwd) : null;
      if (cwdMatch) applyScopeFlag(scopeFlags, cwdMatch.scope);
      const fileScope =
        typeof candidate.sessionFile === "string" ? matchSessionScope(candidate.sessionFile) : null;
      if (fileScope) applyScopeFlag(scopeFlags, fileScope);
      const sessionIdMatch = typeof candidate.sessionId === "string" && idSet.has(candidate.sessionId);
      if (sessionIdMatch) applyScopeFlag(scopeFlags, "session-id");
      if (!cwdMatch && !fileScope && !sessionIdMatch) return null;
      return {
        sessionId: typeof candidate.sessionId === "string" ? candidate.sessionId : null,
        sessionFile: typeof candidate.sessionFile === "string" ? candidate.sessionFile : null,
        cwd: typeof candidate.cwd === "string" ? candidate.cwd : null,
        scope: combineScopeFlags(scopeFlags),
        matchedRoot: cwdMatch?.root ?? null,
      };
    };
    for (const target of areas) {
      for (const entry of safeReaddir(target.dir)) {
        if (!entry.isFile() || !target.accepts(entry.name)) continue;
        const record = safeReadJson(join(target.dir, entry.name));
        if (!record || typeof record !== "object" || Array.isArray(record)) continue;
        let pid = Number(record.pid);
        if (!Number.isFinite(pid) || pid <= 0) {
          if (target.area === "session") {
            const match = entry.name.match(/^session-(\d+)\.json$/);
            if (match) pid = Number(match[1]);
          } else if (target.area === "waiting") {
            const match = entry.name.match(/^(\d+)\.json$/);
            if (match) pid = Number(match[1]);
          }
        }
        if (!pidAlive(pid)) continue;
        const startTime = record.startTime ?? record.procStart;
        if (startTime && existsSync(procDir)) {
          const current = procStartTime(procDir, pid);
          if (current && String(current) !== String(startTime)) continue;
        }
        const candidates = [record];
        if (Array.isArray(record.entries)) candidates.push(...record.entries);
        let hit = null;
        for (const candidate of candidates) {
          hit = matchAutoCandidate(candidate);
          if (hit) break;
        }
        if (hit) {
          live.push({
            class: "live-auto",
            pid,
            cwd: hit.cwd,
            sessionId: hit.sessionId,
            sessionFile: hit.sessionFile,
            area: target.area,
            entry: entry.name,
            scope: hit.scope,
            matchedRoot: hit.matchedRoot,
            detail: `state/auto[${autoRoot.source}] ${target.area}/${entry.name} pid ${pid} cwd=${hit.cwd ?? "null"} sessionId=${hit.sessionId ?? "null"} scope=${hit.scope ?? "null"}`,
          });
        }
      }
    }

    // next/ markers are keyed by sha256(cwd).slice(0,8).json. Migration does not
    // rewrite them; report only as advisory (never blocking).
    for (const entry of safeReaddir(join(autoDir, "next"))) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const markerPath = join(autoDir, "next", entry.name);
      const record = safeReadJson(markerPath);
      if (!record || typeof record !== "object") continue;
      const markerCwd = typeof record.cwd === "string" ? record.cwd : null;
      if (!markerCwd) continue;
      // next/ markers are only orphaned by a source-root migration: a marker already keyed to
      // the target cwd stays valid after rename, so target roots are intentionally not matched here.
      const markerRootMatch = resolveRootMatch(sourceRoots, [], markerCwd);
      const affected = Boolean(markerRootMatch) || sessionCwdKeys.has(resolvePath(markerCwd));
      if (!affected) continue;
      const expected = `${createHash("sha256").update(markerCwd).digest("hex").slice(0, 8)}.json`;
      advisories.push({
        class: "auto-next-marker-orphan",
        path: markerPath,
        cwd: markerCwd,
        detail: `state/auto next marker ${entry.name} (expected ${expected}) references migrating cwd ${markerCwd}; rehome does not rewrite it, so it becomes an orphan marker (report only, non-blocking)`,
      });
    }
  }

  // 5) pi-hub boot configs (cwd-keyed cron entries may resurrect old bucket)
  checked.push("pi-hub-boot");
  if (resolvedHubDir && existsSync(resolvedHubDir)) {
    const refs = parseHubBootRefs({ hubDir: resolvedHubDir, nowMs });
    const matching = [];
    for (const ref of refs) {
      const rootMatch = matchRoot(ref.cwd);
      if (rootMatch) matching.push({ ref, rootMatch });
    }
    const blocking = matching.filter(({ ref }) => ref.class === "hub-boot-cwd");
    const seenLive = new Set();
    for (const { ref, rootMatch } of blocking) {
      if (seenLive.has(ref.cwd)) continue;
      seenLive.add(ref.cwd);
      live.push({
        class: "hub-boot-cwd",
        cwd: ref.cwd,
        scope: rootMatch.scope,
        matchedRoot: rootMatch.root,
        detail: `pi-hub boot config references mapped ${rootMatch.scope} cwd ${ref.cwd}: ${ref.detail}`,
      });
    }
    const blockingCwds = new Set(blocking.map(({ ref }) => ref.cwd));
    const seenAdvisory = new Set();
    for (const { ref, rootMatch } of matching) {
      if (ref.class === "hub-boot-cwd") continue;
      if (blockingCwds.has(ref.cwd)) continue;
      const key = `${ref.class}:${ref.cwd}`;
      if (seenAdvisory.has(key)) continue;
      seenAdvisory.add(key);
      advisories.push({
        class: ref.class,
        cwd: ref.cwd,
        scope: rootMatch.scope,
        detail: `pi-hub boot config references mapped ${rootMatch.scope} cwd ${ref.cwd}: ${ref.detail}`,
      });
    }
  }

  // 6) ~/.pi-web sessiond owner
  checked.push("pi-web-sessiond");
  if (resolvedPiWebDir && existsSync(resolvedPiWebDir)) {
    const owner = safeReadJson(join(resolvedPiWebDir, "sessiond-owner.json"));
    if (owner && typeof owner === "object") {
      const pid = Number(owner.pid);
      if (pidAlive(pid)) {
        const ownerStart = owner.processStartTime ?? owner.procStart ?? null;
        let startMatches = true;
        let currentStart = null;
        if (ownerStart !== null && ownerStart !== undefined && ownerStart !== "") {
          currentStart = existsSync(procDir) ? procStartTime(procDir, pid) : null;
          // If /proc is unavailable (macOS) or the stat is unreadable, stay conservative and
          // treat the sessiond as live rather than silently downgrading it to stale.
          startMatches = currentStart === null || String(currentStart) === String(ownerStart);
        }
        if (startMatches) {
          live.push({
            class: "pi-web-sessiond",
            pid,
            detail: `pi-web sessiond alive(pid ${pid}); consider stopping before apply`,
          });
        } else {
          advisories.push({
            class: "pi-web-sessiond-stale",
            cwd: null,
            detail: `pi-web sessiond-owner.json pid ${pid} processStartTime=${ownerStart} does not match /proc starttime=${currentStart ?? "unavailable"}; treating as stale, not live`,
          });
        }
      }
    }
  }

  // 7) pan-sync lock
  checked.push("pan-sync-lock");
  if (resolvedPanSyncDir) {
    const lockPath = join(resolvedPanSyncDir, "pan-sync.lock");
    if (existsSync(lockPath)) {
      let mtimeMs = null;
      try {
        mtimeMs = statSync(lockPath).mtimeMs;
      } catch {
        mtimeMs = null;
      }
      const ageMs = mtimeMs === null ? null : Math.max(0, nowMs - mtimeMs);
      const fresh = ageMs !== null && ageMs <= PAN_SYNC_LOCK_FRESH_MS;
      const procPids = findPanSyncProcesses(procDir);
      if (fresh || procPids.length > 0) {
        const evidence = [];
        if (fresh) evidence.push(`mtime age ${Math.round(ageMs / 1000)}s <= ${PAN_SYNC_LOCK_FRESH_MS / 1000}s`);
        if (procPids.length > 0) evidence.push(`pan-sync process pid ${procPids.join(",")}`);
        live.push({
          class: "pan-sync-lock",
          detail: `pan-sync.lock present in ${resolvedPanSyncDir} (${evidence.join("; ")}; sync may be in progress)`,
        });
      } else {
        const ageText = ageMs === null ? "mtime unreadable" : `mtime age ${Math.round(ageMs / 1000)}s > ${PAN_SYNC_LOCK_FRESH_MS / 1000}s`;
        advisories.push({
          class: "pan-sync-lock",
          path: lockPath,
          detail: `pan-sync.lock present in ${resolvedPanSyncDir} but ${ageText} and no pan-sync process in ${procDir}; likely stale (report only, non-blocking)`,
        });
      }
    }
  }

  // 8) freshness
  checked.push("freshness");
  for (const fresh of freshnessEntries) {
    live.push({
      class: "recently-modified",
      path: fresh.path,
      cwd: fresh.cwd ?? null,
      detail: `${fresh.path} modified within fresh window (${fresh.ageSeconds}s <= ${fresh.windowSeconds}s)`,
    });
  }

  return {
    checked,
    coverage: "proc(cwd/cmdline)+pointer+process+freshness",
    roots: {
      mailbox: mailboxRoot,
      autoState: autoRoot,
      mapped: {
        source: sourceRoots,
        target: targetRoots,
      },
    },
    blindSpots,
    live,
    advisories,
  };
}
