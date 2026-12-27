/**
 * scan --doctor alias: read-only panel (paths, disk, lock, tx, liveness, integrity, encoding baseline).
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalizePath, resolvePath, resolveMailboxDir, resolveAutoStateDir } from "./paths.mjs";
import { collectLiveness } from "./preflight.mjs";

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listAutoStateInventory(autoDir) {
  const countFiles = (dir, accepts = () => true) =>
    safeReaddir(dir).filter((e) => e.isFile() && accepts(e.name)).length;
  const countDirs = (dir) => safeReaddir(dir).filter((e) => e.isDirectory()).length;
  const auditPath = join(autoDir, "audit.log");
  let auditLog = { path: auditPath, exists: existsSync(auditPath), sizeBytes: null };
  if (auditLog.exists) {
    try {
      auditLog.sizeBytes = statSync(auditPath).size;
    } catch {
      auditLog.sizeBytes = null;
    }
  }
  const nextEntries = safeReaddir(join(autoDir, "next"))
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => {
      const markerPath = join(autoDir, "next", e.name);
      const record = safeReadJson(markerPath);
      return {
        file: e.name,
        path: markerPath,
        cwd: record && typeof record.cwd === "string" ? record.cwd : null,
      };
    });
  const bootConsumedPath = join(autoDir, "boot-consumed");
  const bootDonePath = join(autoDir, "boot-done");
  const heartbeatPath = join(autoDir, "heartbeat");
  return {
    sessionFiles: countFiles(autoDir, (name) => /^session-.*\.json$/.test(name)),
    timers: countFiles(join(autoDir, "timers"), (name) => name.endsWith(".json")),
    timersBad: countFiles(join(autoDir, "timers"), (name) => name.endsWith(".json.bad")),
    bg: countFiles(join(autoDir, "bg"), (name) => name.endsWith(".json")),
    waiting: countFiles(join(autoDir, "waiting"), (name) => name.endsWith(".json")),
    waitingBySession: countFiles(join(autoDir, "waiting", "by-session"), (name) => name.endsWith(".json")),
    heartbeat: {
      path: heartbeatPath,
      exists: existsSync(heartbeatPath),
      files: countFiles(heartbeatPath),
      dirs: countDirs(heartbeatPath),
    },
    nextMarkers: nextEntries,
    auditLog,
    // boot-consumed/<slug-hash>/ are directories; boot-done/<sessionId-slug-hash>.json are files.
    // Keep both `files` and `dirs` counts (and the legacy `dirs` field) for compatibility.
    bootConsumed: {
      path: bootConsumedPath,
      exists: existsSync(bootConsumedPath),
      files: countFiles(bootConsumedPath),
      dirs: countDirs(bootConsumedPath),
    },
    bootDone: {
      path: bootDonePath,
      exists: existsSync(bootDonePath),
      files: countFiles(bootDonePath),
      dirs: countDirs(bootDonePath),
    },
    note: "audit.log, boot-consumed/, boot-done/, timers/*.json.bad, waiting/by-session/ (offline, no pid) and heartbeat/ are inventory-only (contents never scanned); next/*.json markers are cwd-hash keyed and are not rewritten by rehome",
  };
}

function dirUsage(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const entry of safeReaddir(d)) {
      const full = join(d, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full);
        else if (st.isFile()) {
          bytes += st.size;
          files += 1;
        }
      } catch {
        // ignore
      }
    }
  };
  try {
    const rootSt = lstatSync(dir);
    if (!rootSt.isSymbolicLink() && rootSt.isDirectory()) walk(dir);
  } catch {
    // missing/unreadable dir
  }
  return { bytes, files };
}

function existingPathOrAncestor(dir) {
  let current = resolvePath(dir);
  while (current) {
    if (existsSync(current)) return current;
    const parent = resolvePath(join(current, ".."));
    if (parent === current) break;
    current = parent;
  }
  return resolvePath(dir);
}

export function buildDoctorReport({ agentDir, sessionsDir, stateDir, pathsInfo = {}, options = {} }) {
  const warnings = [];
  const pathOptions = options.homeDir ? { homeDir: options.homeDir } : {};
  const env = options.env ?? process.env;
  const mailboxRoot = options.mailboxDir
    ? { path: resolvePath(options.mailboxDir, process.cwd(), pathOptions), source: options.mailboxDirSource ?? "explicit" }
    : resolveMailboxDir({ env, homeDir: options.homeDir });
  const autoStateRoot = options.autoStateDir
    ? { path: resolvePath(options.autoStateDir, process.cwd(), pathOptions), source: options.autoStateDirSource ?? "explicit" }
    : resolveAutoStateDir({ agentDirPath: agentDir, env, homeDir: options.homeDir });
  const disk = {};
  for (const [label, dir] of [
    ["sessionsDir", sessionsDir],
    ["stateDir", stateDir],
  ]) {
    try {
      const st = statfsSync(existingPathOrAncestor(dir));
      disk[label] = {
        path: dir,
        exists: existsSync(dir),
        totalBytes: st.blocks * st.bsize,
        freeBytes: st.bavail * st.bsize,
      };
    } catch (error) {
      disk[label] = { path: dir, exists: existsSync(dir), error: error.message };
    }
  }

  // Lock scope derived from sha256(canonical(sessionsDir)).slice(0,16) (D3)
  let lock = { dir: null, exists: false, holder: null };
  try {
    const sessionsHash = createHash("sha256").update(canonicalizePath(sessionsDir)).digest("hex").slice(0, 16);
    const lockDir = join(stateDir, "lock", sessionsHash);
    const holderPath = join(lockDir, "holder.json");
    lock = {
      dir: lockDir,
      sessionsDirHash: sessionsHash,
      exists: existsSync(lockDir),
      holder: existsSync(holderPath) ? safeReadJson(holderPath) : null,
    };
  } catch (error) {
    warnings.push(`lock-scope-compute-failed: ${error.message}`);
  }

  // tx / unfinished journals
  const txDir = join(stateDir, "tx");
  const unfinished = [];
  let txCount = 0;
  for (const entry of safeReaddir(txDir)) {
    if (!entry.isDirectory()) continue;
    txCount += 1;
    const journalPath = join(txDir, entry.name, "journal.jsonl");
    let done = false;
    try {
      const text = readFileSync(journalPath, "utf8");
      done = text.split(/\r?\n/).some((line) => {
        if (!line.trim()) return false;
        try {
          return JSON.parse(line).event === "done";
        } catch {
          return false;
        }
      });
    } catch {
      done = false;
    }
    if (!done) unfinished.push({ txid: entry.name, path: join(txDir, entry.name) });
  }
  const txUsage = dirUsage(txDir);

  // session-integrity pointer counts
  const integrityDir = join(agentDir, "session-integrity");
  const integrity = {};
  for (const sub of ["owners", "claims", "conflicts", "repairs"]) {
    integrity[sub] = safeReaddir(join(integrityDir, sub)).filter((e) => e.isFile()).length;
  }

  const liveness = collectLiveness({
    agentDir,
    sessionsDir,
    mappings: options.mappings ?? [],
    sessionIds: options.sessionIds ?? [],
    sessionPaths: options.sessionPaths ?? [],
    sessionCwds: options.sessionCwds ?? [],
    mailboxDir: mailboxRoot.path,
    mailboxDirSource: mailboxRoot.source,
    autoStateDir: autoStateRoot?.path,
    autoStateDirSource: autoStateRoot?.source,
    env,
    homeDir: options.homeDir,
    procDir: options.procDir,
    hubDir: options.hubDir,
    piWebDir: options.piWebDir,
    panSyncDir: options.panSyncDir,
  });

  const autoStateInventory = autoStateRoot?.path ? listAutoStateInventory(autoStateRoot.path) : null;
  const integrityPolicy = {
    conservativeBlocking: true,
    skipped: ["owners/<key>.lock/", "owners/lock-steals.log"],
    blocks: ["owners mode owner|viewer", "claims role session|follower-writing|follower|viewer"],
    note: "live session-integrity pointers are conservatively blocking on any matching session, including non-writer viewer/follower roles; lock dirs and lock-steals.log are skipped",
  };

  const sessionsArchivePath = join(agentDir, "sessions-archive");
  if (existsSync(sessionsArchivePath)) {
    warnings.push("sessions-archive exists and is not covered by rehome");
  }

  return {
    schema: "pi-session-rehome.doctor/v1",
    generatedAt: new Date().toISOString(),
    encodingBaseline: "pi-upstream@3c8a2cc / @earendil-works/pi-coding-agent 1.7.0",
    paths: {
      agentDir: { path: agentDir, source: pathsInfo.agentDirSource ?? null },
      sessionsDir: { path: sessionsDir, source: pathsInfo.sessionsDirSource ?? null },
      stateDir: { path: stateDir, source: pathsInfo.stateDirSource ?? null },
      mailbox: { path: mailboxRoot.path, source: mailboxRoot.source },
      autoState: autoStateRoot ? { path: autoStateRoot.path, source: autoStateRoot.source } : null,
      customSessionDir: pathsInfo.customSessionDir ?? null,
    },
    sessionsDirIsSymlink: (() => {
      try {
        return canonicalizePath(sessionsDir) !== resolvePath(sessionsDir);
      } catch {
        return false;
      }
    })(),
    disk,
    lock,
    tx: {
      dir: txDir,
      count: txCount,
      unfinished,
      usage: txUsage,
    },
    integrity,
    integrityPolicy,
    autoState: autoStateRoot
      ? {
          root: { path: autoStateRoot.path, source: autoStateRoot.source },
          inventory: autoStateInventory,
        }
      : null,
    liveness,
    sessionsArchive: { path: sessionsArchivePath, exists: existsSync(sessionsArchivePath) },
    warnings,
    rollbackWindow: "rollback-window: 目标文件被 pi 打开后只能 append 或拒绝；需要长期回滚请用 --keep-source 或 --backup copy",
  };
}

function safeReadJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
