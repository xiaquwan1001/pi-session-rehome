/**
 * Rollback a completed transaction with the R13 three-state per-file check:
 *   clean       : sha256(target) == writtenSha256
 *   append-only : sha256(target[0..writtenSize]) == writtenSha256 && size > writtenSize
 *   refuse      : anything else (rewritten/truncated/modified) -> never discard new conversation bytes
 *
 * Default policy is `refuse` (only clean rollback is executed). `--rollback-policy append`
 * additionally allows append-only files: the recorded [headerByteStart, headerByteEnd)
 * range is replaced in place with origHeaderBytes so every appended byte is preserved and
 * shifted intact (file length = original length + appended length, E1/D4).
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  fsyncDirSafe,
  hashFileSha256,
  moveDirNoFollow,
  readFilePrefix,
  RehomeError,
  symlinkComponentsWithin,
  writeReplacedRange,
} from "./fsutil.mjs";
import { discoverHeader, MAX_SESSION_HEADER_SCAN_BYTES } from "./header.mjs";
import { JournalWriter, loadTxMeta, readJournal, txDirFor } from "./tx.mjs";
import { acquireLock, releaseLock } from "./lock.mjs";
import { isPathWithin, resolvePath } from "./paths.mjs";

export const ROLLBACK_POLICIES = new Set(["refuse", "clean", "append"]);

function decodeOrigHeader(ev, txDir) {
  let bytes = null;
  if (typeof ev.origHeaderBytes === "string" && ev.origHeaderBytes.length > 0) {
    bytes = Buffer.from(ev.origHeaderBytes, "base64");
  } else if (ev.origHeaderBytesFile) {
    try {
      bytes = readFileSync(join(txDir, ev.origHeaderBytesFile));
    } catch {
      bytes = null;
    }
  }
  if (!bytes) return null;
  if (typeof ev.origHeaderBytesSha256 === "string" && ev.origHeaderBytesSha256) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== ev.origHeaderBytesSha256) return null;
  }
  return bytes;
}

function classifyFileState(task) {
  if (!task.origBytes) {
    task.state = "refuse";
    task.reason = "missing-header-backup";
    return;
  }
  if (
    !Number.isInteger(task.headerByteStart) ||
    !Number.isInteger(task.headerByteEnd) ||
    task.headerByteStart < 0 ||
    task.headerByteEnd <= task.headerByteStart ||
    !Number.isSafeInteger(task.writtenSize) ||
    task.headerByteEnd > task.writtenSize ||
    task.sourceSize !== task.writtenSize - (task.headerByteEnd - task.headerByteStart) + task.origBytes.length
  ) {
    task.state = "refuse";
    task.reason = "corrupt-header-range";
    return;
  }
  let st;
  try {
    st = lstatSync(task.targetPath);
  } catch {
    task.state = "refuse";
    task.reason = "target-missing";
    return;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    task.state = "refuse";
    task.reason = "target-not-regular-file";
    return;
  }
  task.currentSize = st.size;
  if (task.headerByteEnd > st.size) {
    task.state = "refuse";
    task.reason = "header-range-out-of-bounds";
    return;
  }
  // Hash only the bytes written by apply: appended bytes are never part of the header.
  if (st.size < task.writtenSize || hashFileSha256(task.targetPath, { end: task.writtenSize }) !== task.writtenSha256) {
    task.state = "refuse";
    task.reason = "modified-after-apply";
    return;
  }
  // A shifted range can have the right length yet replace conversation bytes.
  const header = discoverHeader(task.targetPath, {
    maxScanBytes: Math.max(MAX_SESSION_HEADER_SCAN_BYTES, task.headerByteEnd - task.headerByteStart),
  });
  let rangeMatches = header.status === "header"
    && header.lineStart === task.headerByteStart && header.lineEnd === task.headerByteEnd;
  if (!rangeMatches && task.headerByteEnd === task.writtenSize && st.size > task.writtenSize) {
    // Appends need not start with LF. They can invalidate the final line but cannot
    // hide an earlier intact session header; never replace a later message instead.
    const earlierHeader = header.status === "header" && header.lineStart < task.headerByteStart;
    rangeMatches = !earlierHeader
      && readFilePrefix(task.targetPath, task.writtenSize).lastIndexOf(0x0a) + 1 === task.headerByteStart;
  }
  if (!rangeMatches) {
    task.state = "refuse";
    task.reason = "corrupt-header-range";
    return;
  }
  task.extraBytes = st.size - task.writtenSize;
  task.state = task.extraBytes ? "append-only" : "clean";
}

function checkDirTask(dirTask, sessionsDir) {
  const within = (p) => p && isPathWithin(resolvePath(sessionsDir), resolvePath(p));
  if (!within(dirTask.sourceDir) || !within(dirTask.targetDir)) {
    dirTask.reason = "dir-outside-sessions-dir";
    return false;
  }
  if (
    symlinkComponentsWithin(sessionsDir, dirTask.sourceDir).length ||
    symlinkComponentsWithin(sessionsDir, dirTask.targetDir).length
  ) {
    dirTask.reason = "symlink-unsafe";
    return false;
  }
  let st;
  try {
    st = lstatSync(dirTask.targetDir);
  } catch {
    dirTask.reason = "target-dir-missing";
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    dirTask.reason = "target-dir-not-directory";
    return false;
  }
  if (existsSync(dirTask.sourceDir)) {
    dirTask.reason = "source-dir-exists";
    return false;
  }
  return true;
}

function restoreTimesForTask(task) {
  const sourceMtimeMs = Number.isFinite(task.sourceMtimeMs) ? task.sourceMtimeMs : null;
  const sourceAtimeMs = Number.isFinite(task.sourceAtimeMs) ? task.sourceAtimeMs : null;
  if (task.state === "append-only") {
    // Keep appended conversation from looking older after rollback: preserve the
    // newer of source mtime and current target mtime (target was appended to).
    let currentMtimeMs = null;
    try {
      currentMtimeMs = Math.round(statSync(task.targetPath).mtimeMs);
    } catch {
      currentMtimeMs = null;
    }
    const mtimeMs =
      currentMtimeMs !== null
        ? sourceMtimeMs !== null
          ? Math.max(sourceMtimeMs, currentMtimeMs)
          : currentMtimeMs
        : sourceMtimeMs;
    return { atimeMs: mtimeMs, mtimeMs };
  }
  return { atimeMs: sourceAtimeMs ?? sourceMtimeMs, mtimeMs: sourceMtimeMs };
}

function restoreBytes({ task, dstPath, mode }) {
  const tmpPath = join(dirname(dstPath), `.rehome-rollback-${randomUUID()}.tmp`);
  mkdirSync(dirname(dstPath), { recursive: true });
  if (dstPath !== task.targetPath && existsSync(dstPath)) {
    throw new RehomeError(`rollback refuses to overwrite existing path: ${dstPath}`, {
      exitCode: 7,
      code: "rollback-source-exists",
    });
  }
  const restoreTimes = restoreTimesForTask(task);
  writeReplacedRange({
    srcPath: task.targetPath,
    dstPath: tmpPath,
    headerStart: task.headerByteStart,
    headerEnd: task.headerByteEnd,
    replacementBytes: task.origBytes,
    mode,
    atimeMs: restoreTimes.atimeMs,
    mtimeMs: restoreTimes.mtimeMs,
  });
  const expectedSize = task.sourceSize + task.extraBytes;
  const restoredSize = statSync(tmpPath).size;
  if (restoredSize !== expectedSize) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw new RehomeError(
      `rollback restored size mismatch for ${task.targetPath}: expected ${expectedSize}, got ${restoredSize}`,
      { exitCode: 7, code: "rollback-size-mismatch" },
    );
  }
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // best-effort mode preservation
  }
  // The restored mode may be read-only; the file only needs to be synced before rename.
  const fd = openSync(tmpPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (dstPath === task.targetPath) {
    // Nested file restored in place before its companion directory is moved back.
    renameSync(tmpPath, task.targetPath);
    fsyncDirSafe(dirname(task.targetPath));
  } else {
    renameSync(tmpPath, dstPath);
    unlinkSync(task.targetPath);
    fsyncDirSafe(dirname(dstPath));
    fsyncDirSafe(dirname(task.targetPath));
  }
  task.restoredSize = restoredSize;
}

function makeRefusalResult({ txid, policy, tasks, companions, artifacts, code = "rollback-refused", detail = null }) {
  return {
    schema: "pi-session-rehome.rollback/v1",
    txid,
    policy,
    status: "refused",
    contract: "partial-refuse",
    partialRefuse: true,
    code,
    detail,
    files: tasks.map((t) => ({
      scope: t.scope,
      sourcePath: t.sourcePath,
      targetPath: t.targetPath,
      state: t.state,
      reason: t.reason ?? null,
      writtenSize: t.writtenSize ?? null,
      currentSize: t.currentSize ?? null,
      extraBytes: t.extraBytes ?? null,
    })),
    companions: companions.map((c) => ({ sourceDir: c.sourceDir, targetDir: c.targetDir, ok: Boolean(c.ok), reason: c.reason ?? null })),
    artifacts: artifacts.map((a) => ({ sourceDir: a.sourceDir, targetDir: a.targetDir, ok: Boolean(a.ok), reason: a.reason ?? null })),
  };
}

export function runRollback({ paths, options = {} }) {
  const txid = options.tx;
  const policy = options.rollbackPolicy ?? "refuse";
  if (!txid) {
    throw new RehomeError("rollback requires --tx <id>", { exitCode: 2, code: "rollback-usage" });
  }
  if (!ROLLBACK_POLICIES.has(policy)) {
    throw new RehomeError(`invalid --rollback-policy "${policy}" (expected refuse|clean|append)`, {
      exitCode: 2,
      code: "rollback-usage",
    });
  }
  const txDir = txDirFor(paths.stateDir, txid);
  if (!existsSync(txDir)) {
    return {
      exitCode: 7,
      result: {
        schema: "pi-session-rehome.rollback/v1",
        txid,
        policy,
        status: "refused",
        contract: "partial-refuse",
        partialRefuse: true,
        code: "tx-not-found",
        detail: `transaction ${txid} not found under ${join(paths.stateDir, "tx")}`,
        files: [],
        companions: [],
        artifacts: [],
      },
    };
  }
  const lock = acquireLock({
    stateDir: paths.stateDir,
    sessionsDir: paths.sessionsDir,
    agentDir: paths.agentDir ?? null,
    txid,
    now: Date.now(),
  });
  try {
  return runRollbackLocked({ paths, options, txid, policy, txDir });
  } finally {
    releaseLock(lock, { stateDir: paths.stateDir });
  }
}

function runRollbackLocked({ paths, options, txid, policy, txDir }) {
  const meta = loadTxMeta(txDir);
  const { events, torn, tornLine, missing, journalPath } = readJournal(txDir);
  if (torn || missing) {
    return {
      exitCode: 7,
      result: {
        schema: "pi-session-rehome.rollback/v1",
        txid,
        policy,
        status: "refused",
        contract: "partial-refuse",
        partialRefuse: true,
        code: "journal-unusable",
        detail: missing ? `journal missing: ${journalPath}` : `journal torn at line ${tornLine}: ${journalPath}`,
        files: [],
        companions: [],
        artifacts: [],
      },
    };
  }
  if (events.some((e) => e.event === "rollback-done")) {
    return {
      exitCode: 0,
      result: {
        schema: "pi-session-rehome.rollback/v1",
        txid,
        policy,
        status: "already-rolled-back",
        files: [],
        companions: [],
        artifacts: [],
      },
    };
  }
  if (
    events.some((e) => e.event === "rollback-begin") &&
    !events.some((e) => e.event === "rollback-done")
  ) {
    return {
      exitCode: 7,
      result: {
        schema: "pi-session-rehome.rollback/v1",
        txid,
        policy,
        status: "refused",
        contract: "partial-refuse",
        partialRefuse: true,
        code: "rollback-incomplete",
        detail: `transaction ${txid} has an unfinished earlier rollback (rollback-begin without rollback-done); inspect source/target paths manually before retrying`,
        files: [],
        companions: [],
        artifacts: [],
      },
    };
  }
  const removeRefused = events.filter((e) => e.event === "remove-refused");
  if (removeRefused.length > 0 && !events.some((e) => e.event === "done")) {
    return {
      exitCode: 7,
      result: {
        schema: "pi-session-rehome.rollback/v1",
        txid,
        policy,
        status: "refused",
        contract: "partial-refuse",
        partialRefuse: true,
        code: "removal-refused-preserved-both",
        detail: `transaction ${txid} refused destructive source removal after post-commit drift; both source and target copies were preserved for manual reconciliation: ${removeRefused
          .map((e) => e.sourcePath ?? e.sourceDir ?? "unknown")
          .join(", ")}`,
        files: removeRefused.map((e) => ({
          scope: "top",
          sourcePath: e.sourcePath ?? e.sourceDir ?? null,
          targetPath: e.targetPath ?? null,
          state: "refused",
          reason: "removal-refused-preserved-both",
          reasons: e.reasons ?? [],
        })),
        companions: [],
        artifacts: [],
      },
    };
  }
  if (!events.some((e) => e.event === "done")) {
    return {
      exitCode: 7,
      result: {
        schema: "pi-session-rehome.rollback/v1",
        txid,
        policy,
        status: "refused",
        contract: "partial-refuse",
        partialRefuse: true,
        code: "tx-not-complete",
        detail: `transaction ${txid} has no done event; run apply/recover instead of rollback`,
        files: [],
        companions: [],
        artifacts: [],
      },
    };
  }

  // Collect per-file tasks from header-backup events; report commit-file entries
  // lacking a header backup (e.g. --backup none) as refusals.
  const tasks = [];
  const backupByTarget = new Map();
  for (const ev of events) {
    if (ev.event !== "header-backup") continue;
    const task = {
      scope: ev.inplace || ev.scope === "inplace" ? "inplace" : ev.scope === "nested" ? "nested" : "top",
      sourcePath: ev.sourcePath,
      targetPath: ev.targetPath,
      relativePath: ev.relativePath ?? null,
      headerByteStart: ev.headerByteStart,
      headerByteEnd: ev.headerByteEnd,
      origBytes: decodeOrigHeader(ev, txDir),
      sourceSize: ev.sourceSize,
      sourceMtimeMs: ev.sourceMtimeMs ?? null,
      sourceAtimeMs: ev.sourceAtimeMs ?? null,
      sourceMode: ev.sourceMode ?? null,
      writtenSize: ev.writtenSize,
      writtenSha256: ev.writtenSha256,
      backup: ev.backup ?? null,
      state: null,
      reason: null,
      extraBytes: 0,
      currentSize: null,
      restoredSize: null,
    };
    tasks.push(task);
    if (task.targetPath) backupByTarget.set(task.targetPath, task);
  }
  const seenCommitTargets = new Set();
  for (const ev of events) {
    if (ev.event !== "commit-file") continue;
    if (seenCommitTargets.has(ev.targetPath)) continue;
    seenCommitTargets.add(ev.targetPath);
    if (!backupByTarget.has(ev.targetPath)) {
      tasks.push({
        scope: "top",
        sourcePath: ev.sourcePath,
        targetPath: ev.targetPath,
        relativePath: null,
        headerByteStart: null,
        headerByteEnd: null,
        origBytes: null,
        sourceSize: null,
        sourceMtimeMs: null,
        sourceAtimeMs: null,
        sourceMode: null,
        writtenSize: null,
        writtenSha256: null,
        backup: null,
        state: "refuse",
        reason: "missing-header-backup",
        extraBytes: 0,
        currentSize: null,
        restoredSize: null,
      });
    }
  }

  const companions = [];
  const seenCompanion = new Set();
  for (const ev of events) {
    if (ev.event !== "commit-companion") continue;
    if (seenCompanion.has(ev.targetDir)) continue;
    seenCompanion.add(ev.targetDir);
    companions.push({ sourceDir: ev.sourceDir, targetDir: ev.targetDir, ok: false, reason: null });
  }
  const artifacts = [];
  const seenArtifacts = new Set();
  for (const ev of events) {
    if (ev.event !== "commit-artifacts") continue;
    if (seenArtifacts.has(ev.targetDir)) continue;
    seenArtifacts.add(ev.targetDir);
    artifacts.push({ sourceDir: ev.sourceDir, targetDir: ev.targetDir, ok: false, reason: null });
  }
  const createdBuckets = [];
  const seenCreatedBuckets = new Set();
  for (const ev of events) {
    if (ev.event !== "bucket-created") continue;
    if (!ev.dir || seenCreatedBuckets.has(ev.dir)) continue;
    seenCreatedBuckets.add(ev.dir);
    createdBuckets.push(ev.dir);
  }

  for (const task of tasks) {
    if (task.state === "refuse") continue;
    const inSessions = (p) => p && isPathWithin(resolvePath(paths.sessionsDir), resolvePath(p));
    if (!inSessions(task.sourcePath) || !inSessions(task.targetPath)) {
      task.state = "refuse";
      task.reason = "path-outside-sessions-dir";
      continue;
    }
    if (
      symlinkComponentsWithin(paths.sessionsDir, task.sourcePath).length ||
      symlinkComponentsWithin(paths.sessionsDir, task.targetPath).length
    ) {
      task.state = "refuse";
      task.reason = "symlink-unsafe";
      continue;
    }
    classifyFileState(task);
  }
  // Top-level source file must be absent (move mode). Nested source paths live inside the
  // companion dir and are validated via the companion dir check.
  for (const task of tasks) {
    if (task.state === "refuse" || task.scope !== "top") continue;
    if (task.sourcePath && existsSync(task.sourcePath)) {
      task.state = "refuse";
      task.reason = "source-path-exists";
    }
  }
  for (const dirTask of [...companions, ...artifacts]) {
    dirTask.ok = checkDirTask(dirTask, paths.sessionsDir);
  }

  const hasRefusedFile = tasks.some((t) => t.state === "refuse");
  const hasAppendOnly = tasks.some((t) => t.state === "append-only");
  const dirTasksOk = [...companions, ...artifacts].every((d) => d.ok);
  let policyAllowed = true;
  let refusalCode = "rollback-refused";
  let refusalDetail = null;
  if (hasRefusedFile || !dirTasksOk) {
    policyAllowed = false;
    refusalCode = "rollback-refused";
    refusalDetail = "one or more files/dirs are not cleanly restorable; refusing to discard changes";
  } else if (hasAppendOnly && policy !== "append") {
    policyAllowed = false;
    refusalCode = "append-only-needs-policy";
    refusalDetail =
      "append-only target(s) detected; pass --rollback-policy append to restore while preserving appended bytes";
  }

  if (!policyAllowed) {
    return {
      exitCode: 7,
      result: makeRefusalResult({ txid, policy, tasks, companions, artifacts, code: refusalCode, detail: refusalDetail }),
    };
  }

  // ---- Execute rollback ----
  const writer = new JournalWriter(txDir);
  writer.append({ event: "rollback-begin", txid, policy, taskCount: tasks.length });
  const topTasks = tasks.filter((t) => t.scope === "top");
  const nestedTasks = tasks.filter((t) => t.scope === "nested");
  const inplaceTasks = tasks.filter((t) => t.scope === "inplace");

  for (const task of topTasks) {
    const mode = statSync(task.targetPath).mode & 0o7777;
    restoreBytes({ task, dstPath: task.sourcePath, mode });
    writer.append({
      event: "rollback-file",
      txid,
      scope: "top",
      sourcePath: task.sourcePath,
      targetPath: task.targetPath,
      state: task.state,
      extraBytes: task.extraBytes,
      restoredSize: task.restoredSize,
    });
  }

  for (const task of nestedTasks) {
    const mode = statSync(task.targetPath).mode & 0o7777;
    restoreBytes({ task, dstPath: task.targetPath, mode });
    writer.append({
      event: "rollback-nested",
      txid,
      relativePath: task.relativePath,
      sourcePath: task.sourcePath,
      targetPath: task.targetPath,
      state: task.state,
      extraBytes: task.extraBytes,
      restoredSize: task.restoredSize,
    });
  }

  for (const task of inplaceTasks) {
    const mode = statSync(task.targetPath).mode & 0o7777;
    restoreBytes({ task, dstPath: task.targetPath, mode });
    writer.append({
      event: "rollback-inplace",
      txid,
      scope: "inplace",
      sourcePath: task.sourcePath,
      targetPath: task.targetPath,
      state: task.state,
      extraBytes: task.extraBytes,
      restoredSize: task.restoredSize,
    });
  }

  for (const dirTask of companions) {
    moveDirNoFollow(dirTask.targetDir, dirTask.sourceDir);
    fsyncDirSafe(dirname(dirTask.sourceDir));
    writer.append({
      event: "rollback-dir",
      txid,
      kind: "companion",
      sourceDir: dirTask.sourceDir,
      targetDir: dirTask.targetDir,
    });
  }
  for (const dirTask of artifacts) {
    moveDirNoFollow(dirTask.targetDir, dirTask.sourceDir);
    fsyncDirSafe(dirname(dirTask.sourceDir));
    writer.append({
      event: "rollback-dir",
      txid,
      kind: "artifacts",
      sourceDir: dirTask.sourceDir,
      targetDir: dirTask.targetDir,
    });
  }

  const removedBuckets = [];
  for (const dir of createdBuckets) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (readdirSync(dir).length === 0) {
        rmdirSync(dir);
        fsyncDirSafe(dirname(dir));
        removedBuckets.push(dir);
        writer.append({ event: "rollback-dir", txid, kind: "bucket", sourceDir: null, targetDir: dir });
      }
    } catch {
      // best-effort: only remove empty buckets created by this tx
    }
  }

  const partialFiles = tasks
    .filter((t) => t.state === "append-only")
    .map((t) => ({
      scope: t.scope,
      sourcePath: t.sourcePath,
      targetPath: t.targetPath,
      extraBytes: t.extraBytes,
      preservedBytes: t.currentSize,
      restoredSize: t.restoredSize,
    }));
  if (partialFiles.length > 0) {
    writer.append({ event: "partial-rollback", txid, files: partialFiles });
  }
  writer.append({
    event: "rollback-done",
    txid,
    policy,
    partial: partialFiles.length > 0,
    fileCount: tasks.length,
    companionCount: companions.length,
    artifactCount: artifacts.length,
  });

  return {
    exitCode: 0,
    result: {
      schema: "pi-session-rehome.rollback/v1",
      txid,
      policy,
      status: partialFiles.length > 0 ? "partial-rollback" : "rolled-back",
      partial: partialFiles.length > 0,
      metaBackup: meta?.backup ?? null,
      files: tasks.map((t) => ({
        scope: t.scope,
        sourcePath: t.sourcePath,
        targetPath: t.targetPath,
        state: t.state,
        extraBytes: t.extraBytes,
        restoredSize: t.restoredSize,
      })),
      companions: companions.map((c) => ({ sourceDir: c.sourceDir, targetDir: c.targetDir })),
      artifacts: artifacts.map((a) => ({ sourceDir: a.sourceDir, targetDir: a.targetDir })),
      bucketsRemoved: removedBuckets,
      partialFiles,
    },
  };
}
