/**
 * Transactional apply (MVP-1): lock -> recover unfinished tx -> plan/drift -> fresh liveness
 * preflight (E3) -> WAL journaled writes (top file, paired companion + nested headers,
 * bucket-level artifacts) -> removals -> done. Dry-run writes nothing anywhere.
 */
import {
  chmodSync,
  closeSync,
  readdirSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  statfsSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";
import {
  analyzeHeaderFileBasic,
  hashRanges,
  rewriteHeaderLine,
} from "./header.mjs";
import { MappingError } from "./mapping.mjs";
import { encodeBucketName, isPathWithin, pathsEqual, resolvePath } from "./paths.mjs";
import { scanSessions } from "./scan.mjs";
import { buildPlan, ROLLBACK_WINDOW_LINE, verifyPlanChecksum } from "./plan.mjs";
import { collectLiveness } from "./preflight.mjs";
import {
  acquireLock,
  procStartTime,
  releaseLock,
  validateDirsConsistency,
} from "./lock.mjs";
import {
  createTx,
  createTxId,
  JournalWriter,
  recoverTx,
  recoverUnfinished,
  updateTxMeta,
} from "./tx.mjs";
import {
  assertNoSymlinksInTree,
  copyTreeNoFollow,
  fsyncDirSafe,
  hashFileSha256,
  RehomeError,
  symlinkComponentsWithin,
  writeAll,
  writeFileFsync,
} from "./fsutil.mjs";

export const BLOCKING_APPLY_CONFLICTS = new Set([
  "target-exists-session-id",
  "target-companion-exists",
  "target-artifacts-exists",
  "target-bucket-other-cwd",
  "target-bucket-name-too-long",
]);

export const BLOCKING_LIVE_CLASSES = new Set([
  "proc-cwd-cmdline",
  "active-owner-or-claim",
  "live-presence",
  "live-auto",
  "hub-boot-cwd",
  "recently-modified",
]);

export function loadPlanFile(planFile, { verifyChecksum = true } = {}) {
  let plan;
  try {
    plan = JSON.parse(readFileSync(planFile, "utf8"));
  } catch (error) {
    throw new RehomeError(`cannot read plan file ${planFile}: ${error.message}`, {
      exitCode: 2,
      code: "plan-unreadable",
    });
  }
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.items)) {
    throw new RehomeError(`invalid plan file ${planFile}: missing items`, { exitCode: 2, code: "plan-invalid" });
  }
  if (verifyChecksum && !verifyPlanChecksum(plan)) {
    throw new RehomeError(`planChecksum mismatch for ${planFile}: plan file was modified or is corrupted`, {
      exitCode: 5,
      code: "plan-checksum-mismatch",
    });
  }
  return plan;
}

function scanPlanFromMappings({ paths, mappings, options, liveOpts, freshWindow }) {
  const inventory = scanSessions({ sessionsDir: paths.sessionsDir, customSessionDir: paths.customSessionDir });
  return buildPlan({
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
}

function checkDrift(plan) {
  const drift = [];
  for (const item of plan.items ?? []) {
    if (item.status !== "move" || !item.sourcePath) continue;
    let stats;
    try {
      stats = statSync(item.sourcePath);
    } catch (error) {
      drift.push({ sourcePath: item.sourcePath, reason: `missing/unreadable: ${error.code ?? error.message}` });
      continue;
    }
    const mtimeMs = Math.round(stats.mtimeMs);
    const sha256 = hashFileSha256(item.sourcePath);
    const reasons = [];
    if (stats.size !== item.sourceSize) reasons.push(`size ${stats.size} != ${item.sourceSize}`);
    if (mtimeMs !== item.sourceMtimeMs) reasons.push(`mtimeMs ${mtimeMs} != ${item.sourceMtimeMs}`);
    if (item.hashes?.sourceSha256 && sha256 !== item.hashes.sourceSha256) {
      reasons.push(`sourceSha256 ${sha256} != ${item.hashes.sourceSha256}`);
    }
    if (reasons.length > 0) drift.push({ sourcePath: item.sourcePath, sessionId: item.sessionId, reason: reasons.join("; ") });
  }
  return drift;
}

function ensureDirectoryTargetPathSafety(sessionsDir, targetPath, newCwd) {
  const resolvedSessions = resolvePath(sessionsDir);
  const resolvedTarget = resolvePath(targetPath);
  if (!isPathWithin(resolvedSessions, resolvedTarget)) {
    throw new RehomeError(`unsafe target path escapes sessionsDir: ${targetPath}`, {
      exitCode: 2,
      code: "unsafe-path",
      details: [targetPath],
    });
  }
  const targetBucketDir = dirname(resolvedTarget);
  if (!pathsEqual(dirname(targetBucketDir), resolvedSessions)) {
    throw new RehomeError(`unsafe target path: target must be directly inside a sessions bucket: ${targetPath}`, {
      exitCode: 2,
      code: "unsafe-path",
      details: [targetPath],
    });
  }
  const expectedBucket = encodeBucketName(newCwd);
  if (basename(targetBucketDir) !== expectedBucket) {
    throw new RehomeError(
      `unsafe target path: bucket ${basename(targetBucketDir)} != encode(newCwd) ${expectedBucket}`,
      { exitCode: 2, code: "unsafe-path", details: [targetPath] },
    );
  }
  if (existsSync(targetBucketDir)) {
    let st;
    try {
      st = lstatSync(targetBucketDir);
    } catch {
      st = null;
    }
    if (st && st.isSymbolicLink()) {
      throw new RehomeError(`unsafe target bucket is a symlink: ${targetBucketDir}`, {
        exitCode: 2,
        code: "symlink-unsafe",
        details: [targetBucketDir],
      });
    }
  }
}

function rejectSymlinkComponents(sessionsDir, candidate, label) {
  const links = symlinkComponentsWithin(sessionsDir, candidate);
  if (links.length > 0) {
    throw new RehomeError(`refusing symlink component for ${label}: ${links.join(", ")}`, {
      exitCode: 2,
      code: "symlink-unsafe",
      details: links,
    });
  }
}

function validateOperationsSafety(plan, sessionsDir) {
  for (const item of plan.items ?? []) {
    if (item.status !== "move") continue;
    const newCwd = item.header?.cwd?.to ?? item._newCwd;
    ensureDirectoryTargetPathSafety(sessionsDir, item.targetPath, newCwd);
    rejectSymlinkComponents(sessionsDir, item.sourcePath, "source session");
    rejectSymlinkComponents(sessionsDir, item.targetPath, "target session");
    let srcSt;
    try {
      srcSt = lstatSync(item.sourcePath);
    } catch (error) {
      throw new RehomeError(`source missing: ${item.sourcePath} (${error.code ?? error.message})`, {
        exitCode: 5,
        code: "plan-drift",
      });
    }
    if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
      throw new RehomeError(`source is not a regular file: ${item.sourcePath}`, {
        exitCode: 2,
        code: "symlink-unsafe",
        details: [item.sourcePath],
      });
    }
    if (item.companionDir?.paired && item.companionDir.from) {
      if (existsSync(item.companionDir.from)) {
        const compStat = lstatSync(item.companionDir.from);
        if (compStat.isSymbolicLink()) {
          throw new RehomeError(`refusing symlink companion dir: ${item.companionDir.from}`, {
            exitCode: 2,
            code: "symlink-unsafe",
            details: [item.companionDir.from],
          });
        }
        assertNoSymlinksInTree(item.companionDir.from);
      }
    }
  }
  for (const entry of plan.artifactsByBucket ?? []) {
    if (entry.fullyMigrated && entry.sourceArtifacts && existsSync(entry.sourceArtifacts)) {
      const artStat = lstatSync(entry.sourceArtifacts);
      if (artStat.isSymbolicLink()) {
        throw new RehomeError(`refusing symlink artifacts dir: ${entry.sourceArtifacts}`, {
          exitCode: 2,
          code: "symlink-unsafe",
          details: [entry.sourceArtifacts],
        });
      }
      assertNoSymlinksInTree(entry.sourceArtifacts);
    }
  }
}

function findBlockingApplyConflicts(plan) {
  return (plan.conflicts ?? []).filter((c) => BLOCKING_APPLY_CONFLICTS.has(c.class));
}

function recheckTargetConflicts(plan, sessionsDir) {
  const conflicts = [];
  for (const item of plan.items ?? []) {
    if (item.status !== "move") continue;
    if (existsSync(item.targetPath)) {
      conflicts.push({
        class: "target-exists-session-id",
        sessionId: item.sessionId,
        path: item.targetPath,
        detail: "target file appeared before apply; refusing to overwrite",
      });
    }
    if (item.companionDir?.paired && item.companionDir.to && item.companionDir.to !== item.companionDir.from) {
      if (existsSync(item.companionDir.to)) {
        conflicts.push({
          class: "target-companion-exists",
          sessionId: item.sessionId,
          path: item.companionDir.to,
          detail: "target companion dir exists; refusing to overwrite",
        });
      }
    }
  }
  for (const entry of plan.artifactsByBucket ?? []) {
    if (entry.fullyMigrated && entry.targetArtifacts && existsSync(entry.targetArtifacts)) {
      conflicts.push({
        class: "target-artifacts-exists",
        path: entry.targetArtifacts,
        detail: "target bucket artifacts dir exists; refusing to overwrite",
      });
    }
  }
  return conflicts;
}

function expectedWriteBytes(plan) {
  let bytes = 0;
  const seenArtifacts = new Set();
  for (const item of plan.items ?? []) {
    if (item.status !== "move") continue;
    bytes += item.sourceSize ?? 0;
    if (item.companionDir?.paired && Array.isArray(item.companionDir.manifest)) {
      for (const f of item.companionDir.manifest) bytes += f.size ?? 0;
    }
  }
  for (const entry of plan.artifactsByBucket ?? []) {
    if (!entry.fullyMigrated || !Array.isArray(entry.manifest)) continue;
    if (seenArtifacts.has(entry.sourceArtifacts)) continue;
    seenArtifacts.add(entry.sourceArtifacts);
    for (const f of entry.manifest) bytes += f.size ?? 0;
  }
  return bytes;
}

function freeBytesForPath(candidate) {
  let dir = resolvePath(candidate);
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  try {
    const st = statfsSync(dir);
    return st.bavail * st.bsize;
  } catch {
    return null;
  }
}

function freshnessEntriesForPlan(plan, now, freshWindow) {
  const entries = [];
  for (const item of plan.items ?? []) {
    if (item.status !== "move") continue;
    let stats;
    try {
      stats = statSync(item.sourcePath);
    } catch {
      continue;
    }
    const ageMs = Math.max(0, now - Math.round(stats.mtimeMs));
    if (ageMs <= freshWindow * 1000) {
      entries.push({
        path: item.sourcePath,
        cwd: item.header?.cwd?.from ?? null,
        ageSeconds: Math.round(ageMs / 1000),
        windowSeconds: freshWindow,
      });
    }
  }
  return entries;
}

function computeRewrite(srcPath, { newCwd, newParentSession }) {
  const basic = analyzeHeaderFileBasic(srcPath);
  if (basic.status !== "header") {
    throw new RehomeError(`cannot rewrite ${srcPath}: header status ${basic.status}`, {
      exitCode: 6,
      code: "rewrite-invalid-header",
    });
  }
  if (basic.keyAmbiguous) {
    throw new RehomeError(`cannot rewrite ${srcPath}: header-key-ambiguous`, {
      exitCode: 6,
      code: "header-key-ambiguous",
    });
  }
  const rewrite = {};
  if (newCwd !== undefined) rewrite.newCwd = newCwd;
  if (newParentSession !== undefined) rewrite.newParentSession = newParentSession;
  const result = rewriteHeaderLine(basic.rawLine, basic.scan, rewrite);
  if (!result.ok) {
    throw new RehomeError(`cannot rewrite ${srcPath}: ${result.reason}`, {
      exitCode: 6,
      code: result.reason,
    });
  }
  return {
    basic,
    newLine: result.buffer,
    headerByteStart: basic.lineStart,
    headerByteEnd: basic.lineStart + result.buffer.length,
    origHeaderBytes: Buffer.from(basic.rawLine),
    sourceSize: basic.sourceSize,
    terminatorEnd: basic.terminatorEnd,
  };
}

function writeRewrittenFileRaw({ srcPath, dstPath, prepared, mode, expectedNonHeaderSha256 }) {
  // For raw source copy with rewritten header line; same as above but explicit lineEnd.
  const { basic, newLine, headerByteStart, sourceSize } = prepared;
  const nonHeaderSha256 = hashRanges(srcPath, [{ start: basic.terminatorEnd, end: null }]);
  if (expectedNonHeaderSha256 && nonHeaderSha256 !== expectedNonHeaderSha256) {
    throw new RehomeError(`non-header hash drift for ${srcPath}`, {
      exitCode: 5,
      code: "plan-drift",
      details: [{ sourcePath: srcPath, expected: expectedNonHeaderSha256, actual: nonHeaderSha256 }],
    });
  }
  const hash = createHash("sha256");
  let writtenSize = 0;
  const fdIn = openSync(srcPath, "r");
  const fdOut = openSync(dstPath, "wx", mode);
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    const writeChunk = (chunk) => {
      writeAll(fdOut, chunk);
      hash.update(chunk);
      writtenSize += chunk.length;
    };
    const copyRange = (start, end) => {
      let pos = start;
      while (pos < end) {
        const toRead = Math.min(buf.length, end - pos);
        const bytesRead = readSync(fdIn, buf, 0, toRead, pos);
        if (bytesRead === 0) break;
        writeChunk(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    };
    copyRange(0, headerByteStart);
    writeChunk(newLine);
    copyRange(basic.lineEnd, sourceSize);
    try {
      chmodSync(dstPath, mode);
    } catch {
      // best-effort
    }
    fsyncSync(fdOut);
  } finally {
    closeSync(fdOut);
    closeSync(fdIn);
  }
  return { writtenSize, writtenSha256: hash.digest("hex"), nonHeaderSha256 };
}

function topRewriteForItem(item) {
  const rewrite = {};
  if (item.status === "move") {
    const from = item.header?.cwd?.from;
    const to = item.header?.cwd?.to;
    if (from !== null && from !== undefined && to !== null && to !== undefined && !pathsEqual(resolvePath(from), resolvePath(to))) {
      rewrite.newCwd = to;
    }
    if (
      item.parentRef === "parent-moved" &&
      item.header?.parentSession &&
      item.header.parentSession.to !== item.header.parentSession.from
    ) {
      rewrite.newParentSession = item.header.parentSession.to;
    }
  }
  return rewrite;
}

function nestedRewriteForEntry(nested) {
  const rewrite = {};
  if (!nested || nested.keyAmbiguous || nested.missingHeaderCwd) return rewrite;
  const from = nested.cwd?.from;
  const to = nested.cwd?.to;
  if (from !== null && from !== undefined && to !== null && to !== undefined && !pathsEqual(resolvePath(from), resolvePath(to))) {
    rewrite.newCwd = to;
  }
  if (
    nested.parentRef === "parent-moved" &&
    nested.parentSession &&
    nested.parentSession.to !== nested.parentSession.from
  ) {
    rewrite.newParentSession = nested.parentSession.to;
  }
  return rewrite;
}

function writeOrigHeader(txDir, index, origHeaderBytes) {
  const rel = `headers/${index}.orig`;
  const full = join(txDir, rel);
  writeFileFsync(full, origHeaderBytes, { flag: "wx" });
  fsyncDirSafe(join(txDir, "headers"));
  const sha = createHash("sha256").update(origHeaderBytes).digest("hex");
  return { rel, full, sha };
}

function fsyncTree(dir) {
  fsyncDirSafe(dir);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) fsyncTree(join(dir, entry.name));
    else if (entry.isFile()) {
      const fd = openSync(join(dir, entry.name), "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }
}

function promptLiveEntries(live, options) {
  return live.filter((entry) => {
    if (!BLOCKING_LIVE_CLASSES.has(entry.class)) return false;
    if (entry.class === "recently-modified" && options.ignoreFresh) return false;
    if (entry.class === "hub-boot-cwd" && options.ignoreHubBoot) return false;
    return true;
  });
}

function formatLiveDetail(live) {
  return live
    .map((entry) => {
      if (entry.pid) {
        return `pid=${entry.pid} cwd=${entry.cwd ?? "null"} cmdline=${JSON.stringify(entry.cmdline ?? "")} (${entry.class})`;
      }
      return `${entry.class}: ${entry.detail ?? ""}`;
    })
    .join(" | ");
}

/**
 * Run apply. Returns an object { exitCode, result } and never writes on dry-run or preflight failures.
 */
export function runApply({ options = {}, paths, liveOptions = {}, mappings = [], io = null }) {
  const stateDir = paths.stateDir;
  const freshWindow = Number.isFinite(options.freshWindow) ? options.freshWindow : 120;
  const dryRun = Boolean(options.dryRun) || !options.yes;
  const mode = options.mode ?? "move";
  const backup = options.backup ?? "header";
  if (!["header", "none"].includes(backup)) {
    throw new RehomeError(`invalid --backup "${backup}" (expected header|none)`, { exitCode: 2, code: "backup-invalid" });
  }
  if (mode !== "move") {
    if (mode === "copy") {
      throw new RehomeError(
        "--mode copy is not implemented for apply in MVP-1 (plan previews copy-mode-duplicate-id only); use --mode move",
        { exitCode: 2, code: "copy-mode-unsupported" },
      );
    }
    throw new RehomeError(`invalid --mode "${mode}" (expected move)`, { exitCode: 2, code: "mode-invalid" });
  }

  validateDirsConsistency({
    agentDir: paths.agentDir,
    sessionsDir: paths.sessionsDir,
    allowMismatchedDirs: Boolean(options.allowMismatchedDirs),
  });

  const loadPlan = () => {
    if (options.planFile) {
      return loadPlanFile(options.planFile, { verifyChecksum: true });
    }
    if (!mappings || mappings.length === 0) {
      throw new MappingError(
        "apply requires mappings (--from/--to, --from-root/--to-root, --map <file>) or --plan <file>",
        { exitCode: 2 },
      );
    }
    return scanPlanFromMappings({ paths, mappings, options, liveOpts: liveOptions, freshWindow });
  };

  if (dryRun) {
    const plan = loadPlan();
    const blocking = findBlockingApplyConflicts(plan);
    return {
      exitCode: blocking.length > 0 ? 3 : 0,
      result: {
        schema: "pi-session-rehome.apply/v1",
        dryRun: true,
        txid: null,
        status: blocking.length > 0 ? "conflicts" : "dry-run",
        plan,
        conflicts: blocking,
        rollbackWindow: ROLLBACK_WINDOW_LINE,
      },
    };
  }

  const txid = createTxId();
  const lock = acquireLock({
    stateDir,
    sessionsDir: paths.sessionsDir,
    agentDir: paths.agentDir,
    txid,
    now: Date.now(),
    procDir: liveOptions.procDir ?? "/proc",
  });

  let createdTxDir = null;
  try {
    const recovered = recoverUnfinished(stateDir);
    const plan = loadPlan();
    if (plan.mode && plan.mode !== "move") {
      throw new RehomeError(
        `plan mode "${plan.mode}" is not supported for apply in MVP-1 (only move)`,
        { exitCode: 2, code: "copy-mode-unsupported" },
      );
    }
    const blockingConflicts = findBlockingApplyConflicts(plan);
    if (blockingConflicts.length > 0) {
      throw new RehomeError(
        `apply blocked by ${blockingConflicts.length} conflict(s): ${blockingConflicts.map((c) => c.class).join(", ")}`,
        { exitCode: 3, code: "conflict", details: blockingConflicts },
      );
    }

    const drift = checkDrift(plan);
    if (drift.length > 0) {
      throw new RehomeError(
        `plan drift detected on ${drift.length} source file(s); re-run plan: ${drift.map((d) => d.sourcePath).join(", ")}`,
        { exitCode: 5, code: "plan-drift", details: drift },
      );
    }

    validateOperationsSafety(plan, paths.sessionsDir);
    const targetConflicts = recheckTargetConflicts(plan, paths.sessionsDir);
    if (targetConflicts.length > 0) {
      throw new RehomeError(
        `target conflict detected: ${targetConflicts.map((c) => c.class).join(", ")}`,
        { exitCode: 3, code: "conflict", details: targetConflicts },
      );
    }

    const moveItems = (plan.items ?? []).filter((it) => it.status === "move");
    if (moveItems.length === 0) {
      return {
        exitCode: 0,
        result: {
          schema: "pi-session-rehome.apply/v1",
          dryRun: false,
          txid: null,
          status: "nothing-to-do",
          recovered,
          applied: [],
        },
      };
    }

    // Space check
    const expectedBytes = expectedWriteBytes(plan);
    const requiredFree =
      options.minFreeBytes !== undefined && Number.isFinite(options.minFreeBytes)
        ? options.minFreeBytes
        : expectedBytes;
    const freeBytes = freeBytesForPath(paths.sessionsDir);
    if (freeBytes !== null && requiredFree > 0 && freeBytes < requiredFree) {
      throw new RehomeError(
        `insufficient free bytes on target filesystem: free=${freeBytes} required=${requiredFree}`,
        { exitCode: 2, code: "insufficient-free-bytes", details: { freeBytes, requiredFree } },
      );
    }

    // E3: re-run full liveness + pointer + freshness preflight after lock, before first .tmp.
    const nowForFresh = Date.now();
    const freshnessEntries = options.ignoreFresh
      ? []
      : freshnessEntriesForPlan(plan, nowForFresh, Math.max(0, freshWindow));
    const liveness = collectLiveness({
      agentDir: paths.agentDir,
      sessionsDir: paths.sessionsDir,
      mappings: plan.mappings ?? [],
      sessionIds: moveItems.map((it) => it.sessionId).filter(Boolean),
      sessionPaths: moveItems.map((it) => it.sourcePath),
      procDir: liveOptions.procDir,
      hubDir: liveOptions.hubDir,
      piWebDir: liveOptions.piWebDir,
      panSyncDir: liveOptions.panSyncDir,
      freshnessEntries,
    });
    const blockingLive = promptLiveEntries(liveness.live, options);
    if (blockingLive.length > 0) {
      throw new RehomeError(
        `apply preflight found live activity: ${formatLiveDetail(blockingLive)}`,
        { exitCode: 5, code: "live-signals", details: blockingLive },
      );
    }

    // Create tx and start writing
    const meta = {
      startedAt: new Date().toISOString(),
      pid: process.pid,
      starttime: procStartTime(process.pid, liveOptions.procDir ?? "/proc"),
      planChecksum: plan.planChecksum ?? null,
      mode,
      backup,
      mappings: plan.mappings ?? [],
      sessionsDir: paths.sessionsDir,
      agentDir: paths.agentDir,
      planSummary: plan.summary ?? null,
      items: plan.items ?? [],
      artifactsByBucket: plan.artifactsByBucket ?? [],
      orphanCompanions: (plan.conflicts ?? []).filter((c) => c.class === "orphan-companion-dir"),
      planMode: plan.mode ?? mode,
      warnings: [],
    };
    createdTxDir = createTx({ stateDir, txid, meta });
    const journal = new JournalWriter(createdTxDir);
    journal.append({
      event: "begin",
      txid,
      sessionsDir: paths.sessionsDir,
      agentDir: paths.agentDir,
      planChecksum: plan.planChecksum ?? null,
      mode,
      backup,
      pid: process.pid,
      starttime: meta.starttime,
    });

    let headerIndex = 0;
    const applied = [];
    const artifactOps = [];
    const companionOps = [];
    const warnings = [];
    const itemBySource = new Map();

    // ---- Phase 1: top files + companions ----
    for (const [itemIndex, item] of moveItems.entries()) {
      const sourcePath = item.sourcePath;
      const targetPath = item.targetPath;
      const tmpPath = join(dirname(targetPath), `.rehome-${txid}-${itemIndex}.tmp`);
      const targetBucketDir = dirname(targetPath);
      const sourceBucketDir = dirname(sourcePath);
      const srcStats = statSync(sourcePath);
      const modeBits = srcStats.mode & 0o7777;
      const topRewrite = topRewriteForItem(item);
      const prepared = computeRewrite(sourcePath, topRewrite);
      journal.append({
        event: "stage",
        txid,
        sourcePath,
        targetPath,
        tmpPath,
        sessionId: item.sessionId ?? null,
      });
      mkdirSync(targetBucketDir, { recursive: true });
      const written = writeRewrittenFileRaw({
        srcPath: sourcePath,
        dstPath: tmpPath,
        prepared,
        mode: modeBits,
        expectedNonHeaderSha256: item.hashes?.nonHeaderSha256 ?? null,
      });
      let origInfo = { rel: null, full: null, sha: null };
      if (backup === "header") {
        origInfo = writeOrigHeader(createdTxDir, headerIndex++, prepared.origHeaderBytes);
      }
      journal.append({
        event: "header-backup",
        txid,
        scope: "top",
        relPath: relative(paths.sessionsDir, targetPath),
        sourcePath,
        targetPath,
        sessionId: item.sessionId ?? null,
        headerByteStart: prepared.headerByteStart,
        headerByteEnd: prepared.headerByteEnd,
        origHeaderBytesFile: origInfo.rel,
        origHeaderBytes: backup === "header" ? prepared.origHeaderBytes.toString("base64") : null,
        origHeaderBytesEncoding: "base64",
        origHeaderBytesLength: prepared.origHeaderBytes.length,
        origHeaderBytesSha256: origInfo.sha,
        sourceSize: prepared.sourceSize,
        writtenSize: written.writtenSize,
        writtenSha256: written.writtenSha256,
        nonHeaderSha256: written.nonHeaderSha256,
        backup,
      });
      if (existsSync(targetPath)) {
        throw new RehomeError(`target appeared during apply: ${targetPath}`, {
          exitCode: 3,
          code: "target-exists-session-id",
        });
      }
      journal.append({
        event: "commit-file",
        txid,
        sourcePath,
        targetPath,
        tmpPath,
        sessionId: item.sessionId ?? null,
      });
      renameAndFsync(tmpPath, targetPath, targetBucketDir);
      fsyncDirSafe(sourceBucketDir);

      const itemRecord = {
        sessionId: item.sessionId ?? null,
        sourcePath,
        targetPath,
        header: { cwd: item.header?.cwd ?? null, parentSession: item.header?.parentSession ?? null },
        companionDir: null,
        nestedSessions: [],
      };
      applied.push(itemRecord);
      itemBySource.set(sourcePath, { item, record: itemRecord });

      // Companion dir (paired only)
      if (item.companionDir?.paired && item.companionDir.from && item.companionDir.to && item.companionDir.to !== item.companionDir.from) {
        const sourceDir = item.companionDir.from;
        const targetDir = item.companionDir.to;
        if (existsSync(targetDir)) {
          throw new RehomeError(`target companion dir exists: ${targetDir}`, {
            exitCode: 3,
            code: "target-companion-exists",
          });
        }
        const stagingDir = join(dirname(targetDir), `.rehome-${txid}.companion-${itemIndex}`);
        if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
        journal.append({
          event: "stage-companion",
          txid,
          sourcePath,
          sourceDir,
          targetDir,
          stagingDir,
        });
        const nestedByRel = new Map((item.nestedSessions ?? []).map((n) => [n.relativePath, n]));
        const pendingNestedBackups = [];
        copyTreeNoFollow(sourceDir, stagingDir, {
          onFile: ({ srcPath, dstPath, relativePath, mode }) => {
            journal.append({
              event: "companion-file-staged",
              txid,
              stagingDir,
              relativePath,
              targetStagingPath: dstPath,
            });
            const nested = nestedByRel.get(relativePath);
            if (nested && nested.isSessionHeader) {
              const rewrite = nestedRewriteForEntry(nested);
              if (Object.keys(rewrite).length > 0) {
                const prep = computeRewrite(srcPath, rewrite);
                const writtenNested = writeRewrittenFileRaw({
                  srcPath,
                  dstPath,
                  prepared: prep,
                  mode,
                  expectedNonHeaderSha256: nested.hashes?.nonHeaderSha256 ?? null,
                });
                pendingNestedBackups.push({
                  nested,
                  srcPath,
                  dstPath,
                  prep,
                  written: writtenNested,
                });
                return true;
              }
            }
            return false;
          },
        });
        fsyncTree(stagingDir);
        // Record nested header backups before commit-companion makes them visible.
        for (const pending of pendingNestedBackups) {
          let origInfoN = { rel: null, full: null, sha: null };
          if (backup === "header") {
            origInfoN = writeOrigHeader(createdTxDir, headerIndex++, pending.prep.origHeaderBytes);
          }
          const targetNestedPath = join(targetDir, pending.nested.relativePath);
          const sourceNestedPath = join(sourceDir, pending.nested.relativePath);
          journal.append({
            event: "header-backup",
            txid,
            scope: "nested",
            relPath: relative(paths.sessionsDir, targetNestedPath),
            relativePath: pending.nested.relativePath,
            sourcePath: sourceNestedPath,
            targetPath: targetNestedPath,
            sessionId: pending.nested.sessionId ?? null,
            headerByteStart: pending.prep.headerByteStart,
            headerByteEnd: pending.prep.headerByteEnd,
            origHeaderBytesFile: origInfoN.rel,
            origHeaderBytes: backup === "header" ? pending.prep.origHeaderBytes.toString("base64") : null,
            origHeaderBytesEncoding: "base64",
            origHeaderBytesLength: pending.prep.origHeaderBytes.length,
            origHeaderBytesSha256: origInfoN.sha,
            sourceSize: pending.prep.sourceSize,
            writtenSize: pending.written.writtenSize,
            writtenSha256: pending.written.writtenSha256,
            nonHeaderSha256: pending.written.nonHeaderSha256,
            backup,
          });
          itemRecord.nestedSessions.push({
            relativePath: pending.nested.relativePath,
            sourcePath: sourceNestedPath,
            targetPath: targetNestedPath,
            sessionId: pending.nested.sessionId ?? null,
            rewritten: true,
          });
        }
        if (existsSync(targetDir)) {
          throw new RehomeError(`target companion dir appeared during apply: ${targetDir}`, {
            exitCode: 3,
            code: "target-companion-exists",
          });
        }
        journal.append({
          event: "commit-companion",
          txid,
          sourcePath,
          sourceDir,
          targetDir,
          stagingDir,
        });
        renameAndFsync(stagingDir, targetDir, dirname(targetDir));
        companionOps.push({ item, record: itemRecord, sourceDir, targetDir });
        itemRecord.companionDir = { from: sourceDir, to: targetDir, paired: true };
      }
    }

    // ---- Phase 2: bucket-level artifacts for fully migrated buckets ----
    const movedBuckets = new Set(moveItems.map((it) => basename(dirname(it.sourcePath))));
    for (const [artifactIndex, entry] of (plan.artifactsByBucket ?? []).entries()) {
      if (!entry.fullyMigrated) {
        if (entry.sourceArtifacts) {
          warnings.push(`artifact-partial: bucket ${entry.bucket} not migrated as a whole; bucket-level subagent-artifacts left in place`);
        }
        continue;
      }
      if (!movedBuckets.has(entry.bucket)) continue;
      const sourceDir = entry.sourceArtifacts;
      const targetDir = entry.targetArtifacts;
      if (!sourceDir || !targetDir || !existsSync(sourceDir)) continue;
      if (existsSync(targetDir)) {
        throw new RehomeError(`target artifacts dir exists: ${targetDir}`, {
          exitCode: 3,
          code: "target-artifacts-exists",
        });
      }
      const stagingDir = join(dirname(targetDir), `.rehome-${txid}.artifacts-${artifactIndex}`);
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
      journal.append({ event: "stage-artifacts", txid, bucket: entry.bucket, sourceDir, targetDir, stagingDir });
      copyTreeNoFollow(sourceDir, stagingDir, {
        onFile: ({ dstPath, relativePath }) => {
          journal.append({
            event: "artifact-file-staged",
            txid,
            stagingDir,
            relativePath,
            targetStagingPath: dstPath,
          });
          return false;
        },
      });
      fsyncTree(stagingDir);
      if (existsSync(targetDir)) {
        throw new RehomeError(`target artifacts dir appeared during apply: ${targetDir}`, {
          exitCode: 3,
          code: "target-artifacts-exists",
        });
      }
      journal.append({ event: "commit-artifacts", txid, bucket: entry.bucket, sourceDir, targetDir, stagingDir });
      renameAndFsync(stagingDir, targetDir, dirname(targetDir));
      artifactOps.push({ entry, sourceDir, targetDir });
    }

    // ---- Phase 3: removals (after all commits) ----
    for (const [sourcePath, { item, record }] of itemBySource) {
      journal.append({
        event: "remove-source",
        txid,
        sourcePath,
        targetPath: record.targetPath,
        sessionId: item.sessionId ?? null,
      });
      try {
        unlinkSync(sourcePath);
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
      }
      fsyncDirSafe(dirname(sourcePath));
    }
    for (const op of companionOps) {
      journal.append({
        event: "remove-source-companion",
        txid,
        sourcePath: op.item.sourcePath,
        sourceDir: op.sourceDir,
        targetDir: op.targetDir,
      });
      rmSync(op.sourceDir, { recursive: true, force: true });
      fsyncDirSafe(dirname(op.sourceDir));
    }
    for (const op of artifactOps) {
      journal.append({
        event: "remove-source-artifacts",
        txid,
        bucket: op.entry.bucket,
        sourceDir: op.sourceDir,
        targetDir: op.targetDir,
      });
      rmSync(op.sourceDir, { recursive: true, force: true });
      fsyncDirSafe(dirname(op.sourceDir));
    }

    if (options.pruneEmptyBuckets) {
      const bucketsToTry = new Set([
        ...moveItems.map((it) => dirname(it.sourcePath)),
        ...artifactOps.map((op) => dirname(op.sourceDir)),
      ]);
      for (const dir of bucketsToTry) {
        try {
          if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
        } catch {
          // ignore non-empty or race
        }
      }
    }

    journal.append({ event: "done", txid, at: new Date().toISOString() });
    updateTxMeta(createdTxDir, { status: "done", completedAt: new Date().toISOString() });
    return {
      exitCode: 0,
      result: {
        schema: "pi-session-rehome.apply/v1",
        dryRun: false,
        txid,
        txDir: createdTxDir,
        status: "applied",
        recovered,
        applied,
        artifacts: artifactOps.map((op) => ({ bucket: op.entry.bucket, sourceDir: op.sourceDir, targetDir: op.targetDir })),
        warnings,
        rollbackWindow: ROLLBACK_WINDOW_LINE,
      },
    };
  } catch (error) {
    let recovery = null;
    let recoveryError = null;
    if (createdTxDir) {
      try {
        recovery = recoverTx(createdTxDir, { txid });
        updateTxMeta(createdTxDir, {
          status: recovery.action === "complete" ? "recovered-complete" : "recovered-rollback",
          recoveredAt: new Date().toISOString(),
        });
      } catch (recErr) {
        recoveryError = recErr;
      }
    }
    const wrapped = new RehomeError(error.message, {
      exitCode: createdTxDir ? 6 : error.exitCode ?? 2,
      code: error.code ?? "apply-failed",
      details: {
        originalDetails: error.details ?? null,
        txid: createdTxDir ? txid : error.txid ?? null,
        txDir: createdTxDir,
        recovery,
        recoveryError: recoveryError ? recoveryError.message : null,
      },
    });
    wrapped.txid = createdTxDir ? txid : error.txid ?? null;
    wrapped.recovery = recovery;
    wrapped.recoveryError = recoveryError;
    wrapped.originalExitCode = error.exitCode;
    throw wrapped;
  } finally {
    releaseLock(lock, { stateDir });
  }
}

function renameAndFsync(srcPath, dstPath, parentDir) {
  if (existsSync(dstPath)) {
    throw new RehomeError(`destination exists; refusing to overwrite: ${dstPath}`, {
      exitCode: 3,
      code: "target-exists",
    });
  }
  renameSync(srcPath, dstPath);
  fsyncDirSafe(parentDir ?? dirname(dstPath));
}
