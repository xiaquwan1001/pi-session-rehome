/**
 * Read-only liveness panel (§6.7, R7, D9, E3-safe by construction: never writes).
 * plan only reports; --fail-on-live is opt-in. No file is created or modified.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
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
    if (base === "pi" || base === "pi.js" || base === "pi.mjs" || base.startsWith("pi-")) return true;
    if (lower.includes("@earendil-works/pi") || lower.includes("pi-coding-agent")) return true;
  }
  return false;
}

function matchesSourceRoot(sourceRoots, candidatePath) {
  if (!candidatePath) return false;
  const resolved = resolvePath(candidatePath);
  return sourceRoots.some((root) => isPathWithin(root, resolved));
}

function collectCwdsFromJson(value, out) {
  if (typeof value === "string") {
    if (value.startsWith("/")) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCwdsFromJson(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, val] of Object.entries(value)) {
      if (key === "cwd" && typeof val === "string") out.push(val);
      else if (key === "cwd" && Array.isArray(val)) collectCwdsFromJson(val, out);
      else if (typeof val === "object") collectCwdsFromJson(val, out);
    }
  }
}

export function collectLiveness({
  agentDir,
  sessionsDir,
  mappings,
  sessionIds = [],
  sessionPaths = [],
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
  const idSet = new Set(sessionIds.filter(Boolean));
  const pathKeys = new Set(sessionPaths.filter(Boolean).flatMap((p) => [canonPath(p), resolvePath(p)]));
  const sessionCwdKeys = new Set(sessionCwds.filter(Boolean).map((c) => resolvePath(c)));
  const sessionsDirResolved = sessionsDir ? resolvePath(sessionsDir) : null;

  const matchSessionPath = (p) => {
    if (!p || typeof p !== "string") return false;
    const resolved = resolvePath(p);
    return pathKeys.has(canonPath(p)) || pathKeys.has(resolved);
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
      if (cwd && matchesSourceRoot(sourceRoots, cwd)) {
        hit = true;
        reasons.push(`cwd=${cwd}`);
      }
      const cmdlineText = argv.join(" ");
      let sessionArg = null;
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--session" && i + 1 < argv.length) sessionArg = argv[i + 1];
        else if (argv[i].startsWith("--session=")) sessionArg = argv[i].slice("--session=".length);
      }
      if (sessionArg && (idSet.has(sessionArg) || matchSessionPath(sessionArg))) {
        hit = true;
        reasons.push(`--session=${sessionArg}`);
      }
      if (argv.includes("--resume")) {
        if (cwd && matchesSourceRoot(sourceRoots, cwd)) {
          hit = true;
          reasons.push("--resume");
        } else if (sessionArg && (idSet.has(sessionArg) || matchSessionPath(sessionArg))) {
          hit = true;
          reasons.push(`--resume --session=${sessionArg}`);
        } else if (looksLikePiProcess(argv)) {
          hit = true;
          reasons.push("--resume(pi)");
        }
      }
      if (hit) {
        live.push({
          class: "proc-cwd-cmdline",
          pid,
          cwd,
          cmdline: cmdlineText,
          detail: `pid ${pid} ${reasons.join(" ")} cmdline="${cmdlineText}"`,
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
        const hit =
          matchSessionPath(record.sessionFile) ||
          matchSessionPath(record.sessionPath) ||
          idSet.has(record.sessionId) ||
          matchesSourceRoot(sourceRoots, record.cwd);
        if (hit) {
          const role = record.mode ?? (sub === "owners" ? "owner" : "session");
          live.push({
            class: "active-owner-or-claim",
            pid,
            cwd: record.cwd ?? null,
            mode: role,
            role,
            file: entry.name,
            detail: `${sub}/${entry.name} pid ${pid} mode=${role} sessionFile=${record.sessionFile ?? "null"} cwd=${record.cwd ?? "null"} (conservative block: non-writer viewer/follower roles also block)`,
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
      const hit =
        matchSessionPath(record.sessionFile) ||
        idSet.has(record.sessionId) ||
        matchesSourceRoot(sourceRoots, record.cwd);
      if (hit) {
        live.push({
          class: "live-presence",
          pid,
          cwd: record.cwd ?? null,
          detail: `presence[${mailboxRoot.source}] pid ${pid} sessionFile=${record.sessionFile ?? "null"} sessionId=${record.sessionId ?? "null"} cwd=${record.cwd ?? "null"}`,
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
      const sessionIdMatch = typeof candidate.sessionId === "string" && idSet.has(candidate.sessionId);
      const sessionFileMatch =
        typeof candidate.sessionFile === "string" && matchSessionPath(candidate.sessionFile);
      const cwdMatch =
        typeof candidate.cwd === "string" && matchesSourceRoot(sourceRoots, candidate.cwd);
      if (!sessionIdMatch && !sessionFileMatch && !cwdMatch) return null;
      return {
        sessionId: typeof candidate.sessionId === "string" ? candidate.sessionId : null,
        sessionFile: typeof candidate.sessionFile === "string" ? candidate.sessionFile : null,
        cwd: typeof candidate.cwd === "string" ? candidate.cwd : null,
      };
    };
    for (const target of areas) {
      for (const entry of safeReaddir(target.dir)) {
        if (!entry.isFile() || !target.accepts(entry.name)) continue;
        const record = safeReadJson(join(target.dir, entry.name));
        if (!record || typeof record !== "object" || Array.isArray(record)) continue;
        let pid = Number(record.pid);
        if (!Number.isFinite(pid)) {
          const match = entry.name.match(/(\d+)/);
          if (match) pid = Number(match[1]);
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
            detail: `state/auto[${autoRoot.source}] ${target.area}/${entry.name} pid ${pid} cwd=${hit.cwd ?? "null"} sessionId=${hit.sessionId ?? "null"}`,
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
      const affected =
        matchesSourceRoot(sourceRoots, markerCwd) || sessionCwdKeys.has(resolvePath(markerCwd));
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
    const cwds = [];
    const bootSessions = safeReadJson(join(resolvedHubDir, "boot-sessions.json"));
    if (bootSessions) collectCwdsFromJson(bootSessions, cwds);
    for (const textFile of ["boot-list.txt", "boot-aliases.tsv"]) {
      const p = join(resolvedHubDir, textFile);
      if (!existsSync(p)) continue;
      try {
        for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          for (const field of trimmed.split(/\t|\s+/)) {
            if (field.startsWith("/")) cwds.push(field);
          }
        }
      } catch {
        // ignore unreadable advisory file
      }
    }
    const seen = new Set();
    for (const cwd of cwds) {
      if (seen.has(cwd)) continue;
      seen.add(cwd);
      if (matchesSourceRoot(sourceRoots, cwd)) {
        live.push({
          class: "hub-boot-cwd",
          cwd,
          detail: `pi-hub boot config references mapped source cwd ${cwd} (cron may resurrect old bucket)`,
        });
      }
    }
  }

  // 6) ~/.pi-web sessiond owner
  checked.push("pi-web-sessiond");
  if (resolvedPiWebDir && existsSync(resolvedPiWebDir)) {
    const owner = safeReadJson(join(resolvedPiWebDir, "sessiond-owner.json"));
    if (owner && typeof owner === "object") {
      const pid = Number(owner.pid);
      if (pidAlive(pid)) {
        live.push({
          class: "pi-web-sessiond",
          pid,
          detail: `pi-web sessiond alive(pid ${pid}); consider stopping before apply`,
        });
      }
    }
  }

  // 7) pan-sync lock
  checked.push("pan-sync-lock");
  if (resolvedPanSyncDir && existsSync(join(resolvedPanSyncDir, "pan-sync.lock"))) {
    live.push({
      class: "pan-sync-lock",
      detail: `pan-sync.lock present in ${resolvedPanSyncDir} (sync may be in progress)`,
    });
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
    },
    blindSpots,
    live,
    advisories,
  };
}
