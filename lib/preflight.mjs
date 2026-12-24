/**
 * Read-only liveness panel (§6.7, R7, D9, E3-safe by construction: never writes).
 * plan only reports; --fail-on-live is opt-in. No file is created or modified.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isPathWithin, resolvePath, pathsEqual, canonPath } from "./paths.mjs";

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
  procDir = "/proc",
  hubDir = join(homedir(), ".config", "pi-hub"),
  piWebDir = join(homedir(), ".pi-web"),
  panSyncDir = join(homedir(), ".local", "state", "pan-sync"),
  freshnessEntries = [],
} = {}) {
  const checked = [];
  const live = [];
  const blindSpots = [
    "--no-extensions sessions (no presence/owner/claim pointers)",
    "non-local/NFS clients",
    "new pi process started between plan and apply",
  ];

  const sourceRoots = mappings.map((m) => resolvePath(m.from));
  const idSet = new Set(sessionIds.filter(Boolean));
  const pathKeys = new Set(sessionPaths.filter(Boolean).flatMap((p) => [canonPath(p), resolvePath(p)]));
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

  // 2) session-integrity owners & claims
  const integrityDir = agentDir ? join(agentDir, "session-integrity") : null;
  checked.push("session-integrity");
  if (integrityDir) {
    for (const sub of ["owners", "claims"]) {
      const dir = join(integrityDir, sub);
      for (const entry of safeReaddir(dir)) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".json")) continue;
        const record = safeReadJson(join(dir, entry.name));
        if (!record || typeof record !== "object") continue;
        const pid = Number(record.pid);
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
          live.push({
            class: "active-owner-or-claim",
            pid,
            cwd: record.cwd ?? null,
            mode: record.mode ?? sub,
            detail: `${sub} pid ${pid} mode=${record.mode ?? sub} sessionFile=${record.sessionFile ?? "null"} cwd=${record.cwd ?? "null"}`,
          });
        }
      }
    }
  }

  // 3) mailbox/presence
  checked.push("mailbox-presence");
  if (agentDir) {
    const dir = join(agentDir, "mailbox", "presence");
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
          detail: `presence pid ${pid} sessionFile=${record.sessionFile ?? "null"} sessionId=${record.sessionId ?? "null"} cwd=${record.cwd ?? "null"}`,
        });
      }
    }
  }

  // 4) state/auto
  checked.push("state-auto");
  if (agentDir) {
    const dir = join(agentDir, "state", "auto");
    for (const entry of safeReaddir(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const record = safeReadJson(join(dir, entry.name));
      if (!record || typeof record !== "object") continue;
      const pid = Number(record.pid);
      if (!pidAlive(pid)) continue;
      const hit =
        idSet.has(record.sessionId) ||
        matchSessionPath(record.sessionFile) ||
        matchesSourceRoot(sourceRoots, record.cwd);
      if (hit) {
        live.push({
          class: "live-auto",
          pid,
          cwd: record.cwd ?? null,
          detail: `state/auto ${entry.name} pid ${pid} cwd=${record.cwd ?? "null"}`,
        });
      }
    }
  }

  // 5) pi-hub boot configs (cwd-keyed cron entries may resurrect old bucket)
  checked.push("pi-hub-boot");
  if (hubDir && existsSync(hubDir)) {
    const cwds = [];
    const bootSessions = safeReadJson(join(hubDir, "boot-sessions.json"));
    if (bootSessions) collectCwdsFromJson(bootSessions, cwds);
    for (const textFile of ["boot-list.txt", "boot-aliases.tsv"]) {
      const p = join(hubDir, textFile);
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
  if (piWebDir && existsSync(piWebDir)) {
    const owner = safeReadJson(join(piWebDir, "sessiond-owner.json"));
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
  if (panSyncDir && existsSync(join(panSyncDir, "pan-sync.lock"))) {
    live.push({
      class: "pan-sync-lock",
      detail: `pan-sync.lock present in ${panSyncDir} (sync may be in progress)`,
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
    blindSpots,
    live,
  };
}
