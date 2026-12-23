/**
 * scan --doctor alias: read-only panel (paths, disk, lock, tx, liveness, integrity, encoding baseline).
 */
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalizePath, resolvePath } from "./paths.mjs";
import { collectLiveness } from "./preflight.mjs";

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function dirUsage(dir) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const entry of safeReaddir(d)) {
      const full = join(d, entry.name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else {
          bytes += st.size;
          files += 1;
        }
      } catch {
        // ignore
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return { bytes, files };
}

export function buildDoctorReport({ agentDir, sessionsDir, stateDir, pathsInfo = {}, options = {} }) {
  const warnings = [];
  const disk = {};
  for (const [label, dir] of [
    ["sessionsDir", sessionsDir],
    ["stateDir", stateDir],
  ]) {
    try {
      const st = statfsSync(existsSync(dir) ? dir : resolvePath(dir, "/"));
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
    mappings: [],
    sessionIds: options.sessionIds ?? [],
    sessionPaths: options.sessionPaths ?? [],
    procDir: options.procDir,
    hubDir: options.hubDir,
    piWebDir: options.piWebDir,
    panSyncDir: options.panSyncDir,
  });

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
