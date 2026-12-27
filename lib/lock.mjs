/**
 * Sessions-scoped mutual exclusion lock (design §6.7 / D3).
 *
 * Canonical lock directory: <state-dir>/lock/<sha256(canonical(sessionsDir)).slice(0,16)>/
 * Because the same sessions tree must be protected even when two processes pick different
 * --state-dir values (D3), the lock is also mirrored to a host-local shared root keyed by the
 * same sessionsDir hash. Both locks use atomic mkdir + holder.json and stale-lock reclamation
 * (rename into a graveyard + audit line).
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getPathComparisonKey, resolvePath } from "./paths.mjs";
import { canonicalizePath } from "./paths.mjs";

export const LOCK_MAX_AGE_MS = 30 * 60 * 1000;

export class LockError extends Error {
  constructor(message, { exitCode = 4, code = "lock-busy", holder = null, lockDir = null } = {}) {
    super(message);
    this.name = "LockError";
    this.exitCode = exitCode;
    this.code = code;
    this.holder = holder;
    this.lockDir = lockDir;
  }
}

export function sessionsDirHash(sessionsDir) {
  const canonical = canonicalizePath(resolvePath(sessionsDir));
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function lockDirFor(stateDir, sessionsDir) {
  return join(resolvePath(stateDir), "lock", sessionsDirHash(sessionsDir));
}

function sharedLockRoot() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `pi-session-rehome-lock-${uid}`);
}

function sharedLockRootIsSafe(root) {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function sharedLockDirFor(sessionsDir) {
  return join(sharedLockRoot(), sessionsDirHash(sessionsDir));
}

export function procStartTime(pid, procDir = "/proc") {
  try {
    const stat = readFileSync(join(procDir, String(pid), "stat"), "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 2).split(" ");
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

function readBootId() {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

function readHolder(lockDir) {
  try {
    const raw = readFileSync(join(lockDir, "holder.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeHolderFile(lockDir, holder) {
  const holderPath = join(lockDir, "holder.json");
  let fd;
  try {
    fd = openSync(holderPath, "wx");
    writeSync(fd, Buffer.from(JSON.stringify(holder, null, 2) + "\n", "utf8"));
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function fsyncDirSafe(dir) {
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is best-effort on platforms that do not support it.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function appendAudit(stateDir, record) {
  try {
    const auditPath = join(resolvePath(stateDir), "lock", "audit.jsonl");
    mkdirSync(dirname(auditPath), { recursive: true });
    const fd = openSync(auditPath, "a");
    try {
      writeSync(fd, Buffer.from(JSON.stringify(record) + "\n", "utf8"));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Audit logging must not mask lock acquisition results.
  }
}

const HOLDER_MISSING_GRACE_MS = 5000;

function staleReason(holder, { now, maxAgeMs, procDir }) {
  if (!holder) return "holder-missing";
  const sameHost = holder.hostname ? holder.hostname === hostname() : true;
  const startedMs = Date.parse(holder.startedAt ?? "");
  const tooOld = Number.isFinite(startedMs) && now - startedMs > maxAgeMs;
  // For a foreign host we cannot inspect its pid: age is the only liveness signal.
  if (!sameHost) return tooOld ? "lock-stale-age" : null;
  // On the same host a live pid with matching identity always wins over age (a long
  // migration must not have its still-running lock stolen).
  const pid = Number(holder.pid);
  if (!Number.isInteger(pid) || pid <= 0) return "holder-invalid-pid";
  if (!pidAlive(pid)) return "pid-dead";
  if (holder.starttime) {
    const current = procStartTime(pid, procDir);
    if (current && String(current) !== String(holder.starttime)) return "starttime-mismatch";
  }
  if (holder.bootId) {
    const currentBoot = readBootId();
    if (currentBoot && holder.bootId !== currentBoot) return "boot-id-mismatch";
  }
  return null;
}

function reclaimStale(lockDir, stateDir, hash, reason, previousHolder, now) {
  const graveyardDir = join(resolvePath(stateDir), "lock", "graveyard");
  mkdirSync(graveyardDir, { recursive: true });
  const target = join(graveyardDir, `${hash}-${now}-${process.pid}-${randomBytes(2).toString("hex")}`);
  try {
    renameSync(lockDir, target);
  } catch {
    // Another process may have already reclaimed it; caller will retry mkdir.
    return false;
  }
  appendAudit(stateDir, {
    event: "lock-reclaimed",
    at: new Date(now).toISOString(),
    hash,
    reason,
    reclaimedFrom: lockDir,
    graveyard: target,
    previousHolder,
    byPid: process.pid,
  });
  return true;
}

function tryMkdirLock(lockDir) {
  mkdirSync(dirname(lockDir), { recursive: true });
  try {
    mkdirSync(lockDir);
    return { created: true };
  } catch (error) {
    if (error && error.code === "EEXIST") return { created: false };
    throw error;
  }
}

/**
 * Acquire the sessions-scoped lock. Throws LockError (exit 4) if an active holder exists.
 * `procDir` is injectable for tests (default /proc).
 */
export function acquireLock({
  stateDir,
  sessionsDir,
  agentDir = null,
  txid = null,
  pid = process.pid,
  now = Date.now(),
  maxAgeMs = LOCK_MAX_AGE_MS,
  procDir = "/proc",
  shared = true,
} = {}) {
  if (!stateDir) throw new LockError("acquireLock requires stateDir", { exitCode: 2, code: "lock-usage" });
  if (!sessionsDir) throw new LockError("acquireLock requires sessionsDir", { exitCode: 2, code: "lock-usage" });
  const resolvedSessions = resolvePath(sessionsDir);
  const hash = sessionsDirHash(resolvedSessions);
  const primary = lockDirFor(stateDir, resolvedSessions);
  const secondary =
    shared && sharedLockRootIsSafe(sharedLockRoot()) ? sharedLockDirFor(resolvedSessions) : null;
  const token = randomBytes(8).toString("hex");
  const holder = {
    pid,
    starttime: procStartTime(pid, procDir),
    bootId: readBootId(),
    hostname: hostname(),
    txid,
    startedAt: new Date(now).toISOString(),
    sessionsDir: resolvedSessions,
    agentDir: agentDir ? resolvePath(agentDir) : null,
    token,
  };

  const acquiredDirs = [];
  const removeOwnLockDir = (dir) => {
    const current = readHolder(dir);
    if (!current || current.token !== holder.token) return;
    try {
      rmSync(join(dir, "holder.json"), { force: true });
      rmdirSync(dir);
    } catch {
      // best-effort cleanup; never recursively delete a lock dir we no longer own
    }
  };
  const cleanupAcquired = () => {
    for (const dir of acquiredDirs.reverse()) removeOwnLockDir(dir);
    acquiredDirs.length = 0;
  };

  const dirs = [primary, ...(secondary ? [secondary] : [])];
  for (const dir of dirs) {
    let didAcquire = false;
    for (let attempt = 0; attempt < 4 && !didAcquire; attempt++) {
      const result = tryMkdirLock(dir);
      if (result.created) {
        try {
          writeHolderFile(dir, holder);
          acquiredDirs.push(dir);
          didAcquire = true;
          break;
        } catch (error) {
          // Only clean up if we still own the directory. If holder.json already exists it
          // belongs to a process that reclaimed and re-created the lock; never touch it.
          if (!error || error.code !== "EEXIST") {
            const current = readHolder(dir);
            if (!current || current.token === holder.token) {
              try {
                rmSync(join(dir, "holder.json"), { force: true });
                rmdirSync(dir);
              } catch {
                // ignore best-effort cleanup
              }
            }
          }
          cleanupAcquired();
          throw new LockError(`failed to write lock holder: ${error.message}`, {
            exitCode: 6,
            code: "lock-holder-write",
            lockDir: dir,
          });
        }
      }
      const existingHolder = readHolder(dir);
      let reason = staleReason(existingHolder, { now, maxAgeMs, procDir });
      if (reason === "holder-missing") {
        // A concurrent creator may have mkdir'd the lock dir but not yet written holder.json.
        // Only reclaim an empty lock directory once it is older than the grace window.
        let ageMs = 0;
        try {
          ageMs = now - statSync(dir).mtimeMs;
        } catch {
          ageMs = HOLDER_MISSING_GRACE_MS;
        }
        if (ageMs < HOLDER_MISSING_GRACE_MS) reason = null;
      }
      if (reason) {
        reclaimStale(dir, stateDir, hash, reason, existingHolder, now);
        continue;
      }
      cleanupAcquired();
      const who = existingHolder
        ? `pid=${existingHolder.pid} host=${existingHolder.hostname ?? "?"} txid=${existingHolder.txid ?? "?"} startedAt=${existingHolder.startedAt ?? "?"} sessionsDir=${existingHolder.sessionsDir ?? "?"}`
        : "holder.json unreadable";
      throw new LockError(`lock is held by another process (${who})`, {
        exitCode: 4,
        code: "lock-busy",
        holder: existingHolder,
        lockDir: dir,
      });
    }
    if (!didAcquire) {
      cleanupAcquired();
      throw new LockError(`could not acquire lock directory ${dir}`, {
        exitCode: 4,
        code: "lock-busy",
        lockDir: dir,
      });
    }
  }
  return { holder, lockDir: primary, lockDirs: acquiredDirs, sessionsDirHash: hash, token };
}

/** Release only when holder.json is still ours. */
export function releaseLock(lock, { stateDir = null } = {}) {
  if (!lock || !Array.isArray(lock.lockDirs)) return false;
  const holder = lock.holder;
  for (const dir of [...lock.lockDirs].reverse()) {
    const current = readHolder(dir);
    const ours =
      current &&
      current.token === holder.token &&
      current.pid === holder.pid &&
      current.txid === holder.txid;
    if (!ours) continue;
    try {
      rmSync(join(dir, "holder.json"), { force: true });
      try {
        rmdirSync(dir);
      } catch {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // best-effort release
    }
  }
  const dateStr = new Date().toISOString();
  const targetStateDir = stateDir ?? inferStateDirFromLock(lock);
  if (targetStateDir) {
    appendAudit(targetStateDir, {
      event: "lock-released",
      at: dateStr,
      hash: lock.sessionsDirHash ?? null,
      byPid: holder?.pid ?? null,
      txid: holder?.txid ?? null,
    });
  }
  return true;
}

function inferStateDirFromLock(lock) {
  const dir = lock.lockDir;
  if (!dir) return null;
  // lockDir = <stateDir>/lock/<hash> -> dirname(dirname(dir)) is stateDir
  return dirname(dirname(dir));
}

/** Check agentDir/sessionsDir consistency; mismatched requires --allow-mismatched-dirs. */
export function validateDirsConsistency({ agentDir, sessionsDir, allowMismatchedDirs = false } = {}) {
  if (!agentDir || !sessionsDir) return { ok: true, expectedSessionsDir: null };
  const expected = join(resolvePath(agentDir), "sessions");
  const actual = resolvePath(sessionsDir);
  if (getPathComparisonKey(expected) === getPathComparisonKey(actual)) return { ok: true, expectedSessionsDir: expected };
  if (!allowMismatchedDirs) {
    throw new LockError(
      `--agent-dir/sessions-dir mismatch: sessionsDir=${actual} is not <agent-dir>/sessions (${expected}); pass --allow-mismatched-dirs to proceed`,
      { exitCode: 2, code: "dirs-mismatched" },
    );
  }
  return { ok: true, expectedSessionsDir: expected, warning: `sessionsDir ${actual} is not <agent-dir>/sessions (${expected}); allowed by --allow-mismatched-dirs` };
}
