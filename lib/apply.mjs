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
  futimesSync,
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
  analyzeHeaderFileWithHashes,
  hashRanges,
  rewriteHeaderLine,
} from "./header.mjs";
import { MappingError } from "./mapping.mjs";
import {
  canonicalizePath,
  encodeBucketName,
  isPathWithin,
  pathsEqual,
  realpathDiffersFromLexical,
  resolvePath,
} from "./paths.mjs";
import { listFilesNoFollow, scanSessions } from "./scan.mjs";
import { buildPlan, ROLLBACK_WINDOW_LINE, verifyPlanChecksum } from "./plan.mjs";
import { diffDirListings, snapshotDirListing } from "./snapshot.mjs";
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
  "target-equals-source",
  "move-target-collision",
  "old-source-and-target-exist",
  "target-bucket-duplicate-session-id",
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
      includeResiduals: Boolean(options.includeResiduals),
      residualSelection: options.residualSelection ?? null,
    },
  });
}

function collectDirPaths(dir, base = dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = join(dir, entry.name);
    const rel = full.slice(base.length + 1);
    out.push(rel);
    collectDirPaths(full, base, out);
  }
  return out;
}

/** Post-isolation verification of a retired companion/artifacts directory against its plan manifest.
 * Detects appended bytes, missing files, new files and even new empty directories. */
function checkRetiredDirDrift(dir, manifest) {
  const reasons = checkDirManifestDrift(dir, manifest);
  if (!Array.isArray(manifest)) return reasons;
  const expectedDirs = new Set();
  for (const entry of manifest) {
    const parts = String(entry?.relativePath ?? "").split("/");
    parts.pop();
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (prefix) expectedDirs.add(prefix);
    }
  }
  for (const relDir of collectDirPaths(dir)) {
    if (!expectedDirs.has(relDir)) reasons.push(`unexpected dir ${relDir}`);
  }
  return reasons;
}

function retiredPathFor(sourcePath, txid, index) {
  const base = join(dirname(sourcePath), `.rehome-${txid}.retired-${index}`);
  let candidate = base;
  let n = 0;
  while (existsSync(candidate)) candidate = `${base}-${++n}`;
  return candidate;
}

function restoreRetiredOps(retired) {
  const preserved = [];
  for (const entry of [...retired].reverse()) {
    const { source, quarantine, isFile } = entry;
    if (!existsSync(quarantine)) continue;
    if (existsSync(source)) {
      preserved.push({ source, quarantine, kind: isFile ? "file" : "dir" });
      continue;
    }
    try {
      renameSync(quarantine, source);
      fsyncDirSafe(dirname(source));
    } catch {
      preserved.push({ source, quarantine, kind: isFile ? "file" : "dir" });
    }
  }
  return preserved;
}

function checkDirManifestDrift(dir, manifest) {
  const reasons = [];
  if (!existsSync(dir)) {
    if (Array.isArray(manifest) && manifest.length > 0) reasons.push(`missing dir ${dir}`);
    return reasons;
  }
  const actual = listFilesNoFollow(dir);
  const actualMap = new Map(actual.map((f) => [f.relativePath, f]));
  const manifestSet = new Set();
  for (const m of manifest ?? []) {
    manifestSet.add(m.relativePath);
    const found = actualMap.get(m.relativePath);
    if (!found) {
      reasons.push(`missing ${m.relativePath}`);
      continue;
    }
    if (m.symlink) {
      if (!found.symlink) reasons.push(`expected symlink ${m.relativePath}`);
      continue;
    }
    if (found.symlink) {
      reasons.push(`unexpected symlink ${m.relativePath}`);
      continue;
    }
    if (typeof m.size === "number" && found.size !== m.size) {
      reasons.push(`size ${found.size} != ${m.size} (${m.relativePath})`);
    }
    if (m.sha256) {
      let actualSha = null;
      try {
        actualSha = hashFileSha256(found.path);
      } catch (error) {
        reasons.push(`unreadable ${m.relativePath}: ${error.message}`);
      }
      if (actualSha !== null && actualSha !== m.sha256) {
        reasons.push(`sha256 mismatch (${m.relativePath})`);
      }
    }
  }
  for (const f of actual) {
    if (!manifestSet.has(f.relativePath)) reasons.push(`unexpected file ${f.relativePath}`);
  }
  return reasons;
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

    if (item.companionDir?.paired && Array.isArray(item.companionDir.manifest)) {
      const compReasons = checkDirManifestDrift(item.companionDir.from, item.companionDir.manifest);
      if (compReasons.length > 0) {
        drift.push({
          sourcePath: item.sourcePath,
          companionDir: item.companionDir.from,
          sessionId: item.sessionId,
          reason: `companion manifest drift: ${compReasons.join("; ")}`,
        });
      }
    }

    for (const nested of item.nestedSessions ?? []) {
      if (!nested?.path) continue;
      if (!existsSync(nested.path)) {
        drift.push({ sourcePath: nested.path, sessionId: nested.sessionId ?? null, reason: "nested session missing" });
        continue;
      }
      if (!nested.hashes) continue;
      const nestedReasons = [];
      try {
        const analysis = analyzeHeaderFileWithHashes(nested.path, {});
        if (nested.hashes.sourceSha256 && analysis.hashes.sourceSha256 !== nested.hashes.sourceSha256) {
          nestedReasons.push("nested sourceSha256 mismatch");
        }
        if (nested.hashes.nonHeaderSha256 && analysis.hashes.nonHeaderSha256 !== nested.hashes.nonHeaderSha256) {
          nestedReasons.push("nested nonHeaderSha256 mismatch");
        }
      } catch (error) {
        nestedReasons.push(`nested unreadable: ${error.code ?? error.message}`);
      }
      if (nestedReasons.length > 0) {
        drift.push({
          sourcePath: nested.path,
          relativePath: nested.relativePath ?? null,
          sessionId: nested.sessionId ?? null,
          reason: nestedReasons.join("; "),
        });
      }
    }
  }
  for (const entry of plan.artifactsByBucket ?? []) {
    if (!Array.isArray(entry.manifest)) continue;
    const reasons = checkDirManifestDrift(entry.sourceArtifacts, entry.manifest);
    if (reasons.length > 0) {
      drift.push({
        sourcePath: entry.sourceArtifacts,
        bucket: entry.bucket,
        reason: `artifacts manifest drift: ${reasons.join("; ")}`,
      });
    }
  }
  for (const repair of plan.residualRepairs ?? []) {
    if (isInplaceRepair(repair)) {
      const sourcePath = repair.sourcePath ?? repair.targetPath ?? null;
      if (!sourcePath) {
        drift.push({
          sourcePath: repair.residualId ?? "residual",
          residualId: repair.residualId ?? null,
          reason: "in-place repair missing sourcePath",
        });
        continue;
      }
      if (!existsSync(sourcePath)) {
        drift.push({
          sourcePath,
          residualId: repair.residualId ?? null,
          reason: "missing/unreadable in-place nested session",
        });
        continue;
      }
      if (typeof repair.sourceSize === "number") {
        try {
          const stats = statSync(sourcePath);
          if (stats.size !== repair.sourceSize) {
            drift.push({
              sourcePath,
              residualId: repair.residualId ?? null,
              reason: `in-place nested size ${stats.size} != ${repair.sourceSize}`,
            });
          }
        } catch (error) {
          drift.push({
            sourcePath,
            residualId: repair.residualId ?? null,
            reason: `in-place nested unreadable: ${error.code ?? error.message}`,
          });
        }
      }
    } else {
      const sourceDir = repair.sourceDir ?? repair.companionDir?.from ?? null;
      if (!sourceDir) {
        drift.push({
          sourcePath: repair.residualId ?? "residual",
          residualId: repair.residualId ?? null,
          reason: "residual repair missing sourceDir",
        });
        continue;
      }
      if (!existsSync(sourceDir)) {
        drift.push({
          sourcePath: sourceDir,
          residualId: repair.residualId ?? null,
          reason: "missing/unreadable residual source dir",
        });
        continue;
      }
      const manifest = repair.companionDir?.manifest ?? repair.manifest;
      const reasons = checkDirManifestDrift(sourceDir, manifest);
      if (reasons.length > 0) {
        drift.push({
          sourcePath: sourceDir,
          residualId: repair.residualId ?? null,
          reason: `residual companion manifest drift: ${reasons.join("; ")}`,
        });
      }
    }
    if (repair.parentSessionPath && !existsSync(repair.parentSessionPath)) {
      drift.push({
        sourcePath: repair.parentSessionPath,
        residualId: repair.residualId ?? null,
        reason: "residual parent session missing",
      });
    }
    for (const nested of repair.nestedSessions ?? []) {
      if (!nested?.path) continue;
      if (!existsSync(nested.path)) {
        drift.push({
          sourcePath: nested.path,
          relativePath: nested.relativePath ?? null,
          sessionId: nested.sessionId ?? null,
          residualId: repair.residualId ?? null,
          reason: "residual nested session missing",
        });
        continue;
      }
      if (nested.hashes) {
        const nestedReasons = [];
        try {
          const analysis = analyzeHeaderFileWithHashes(nested.path, {});
          if (!analysis.hashes) {
            nestedReasons.push("residual nested header unreadable");
          } else {
            if (nested.hashes.sourceSha256 && analysis.hashes.sourceSha256 !== nested.hashes.sourceSha256) {
              nestedReasons.push("residual nested sourceSha256 mismatch");
            }
            if (nested.hashes.nonHeaderSha256 && analysis.hashes.nonHeaderSha256 !== nested.hashes.nonHeaderSha256) {
              nestedReasons.push("residual nested nonHeaderSha256 mismatch");
            }
          }
        } catch (error) {
          nestedReasons.push(`residual nested unreadable: ${error.code ?? error.message}`);
        }
        if (nestedReasons.length > 0) {
          drift.push({
            sourcePath: nested.path,
            relativePath: nested.relativePath ?? null,
            sessionId: nested.sessionId ?? null,
            residualId: repair.residualId ?? null,
            reason: nestedReasons.join("; "),
          });
        }
      }
      if (
        nested.parentRef === "parent-moved" &&
        typeof nested.parentSession?.to === "string" &&
        nested.parentSession.to
      ) {
        const parentTarget = nested.parentSession.to;
        const targetDir = repair.targetDir ?? repair.companionDir?.to ?? null;
        // A nested->nested parent target is created by this adopt transaction itself; its
        // source bytes are covered by the manifest/nested hash drift checks above.
        const insideTargetDir = Boolean(targetDir) && isPathWithin(resolvePath(targetDir), resolvePath(parentTarget));
        if (!insideTargetDir) {
          if (!existsSync(parentTarget)) {
            drift.push({
              sourcePath: parentTarget,
              residualId: repair.residualId ?? null,
              reason: `residual nested parent target missing: ${parentTarget}`,
            });
          } else {
            let parentBasic = null;
            try {
              parentBasic = analyzeHeaderFileBasic(parentTarget);
            } catch {
              parentBasic = null;
            }
            if (!parentBasic || parentBasic.status !== "header" || parentBasic.keyAmbiguous || parentBasic.missingHeaderCwd) {
              drift.push({
                sourcePath: parentTarget,
                residualId: repair.residualId ?? null,
                reason: "residual nested parent target header invalid",
              });
            }
          }
        }
      }
    }
  }
  return drift;
}

function checkTargetBucketDrift(plan) {
  const drift = [];
  for (const snap of plan.targetBucketSnapshots ?? []) {
    if (!snap || typeof snap.bucketPath !== "string") continue;
    const current = snapshotDirListing(snap.bucketPath);
    const diffs = diffDirListings(snap, current);
    if (diffs.length > 0) {
      drift.push({ bucketPath: snap.bucketPath, diffs });
    }
  }
  return drift;
}

function nonBlockingLivenessWarnings(live) {
  const warnings = [];
  for (const entry of live ?? []) {
    if (BLOCKING_LIVE_CLASSES.has(entry.class)) continue;
    warnings.push(`liveness-nonblocking: [${entry.class}] ${entry.detail ?? ""}`.trim());
  }
  return warnings;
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
  const resolvedSessions = resolvePath(sessionsDir);
  const unsafe = (message, details) => {
    throw new RehomeError(message, { exitCode: 2, code: "unsafe-path", details });
  };
  const assertSafeRelative = (relativePath, label, ownerPath) => {
    if (typeof relativePath !== "string" || relativePath.length === 0) {
      unsafe(`unsafe ${label} relative path for ${ownerPath}: must be a non-empty relative path`, [ownerPath]);
    }
    if (relativePath.startsWith("/") || relativePath.includes("\\")) {
      unsafe(`unsafe ${label} relative path for ${ownerPath}: ${relativePath}`, [ownerPath]);
    }
    const parts = relativePath.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) {
      unsafe(`unsafe ${label} relative path for ${ownerPath}: ${relativePath}`, [ownerPath]);
    }
  };
  const assertBucketChild = (candidate, label, { bucketName = null } = {}) => {
    if (typeof candidate !== "string" || candidate.length === 0) {
      unsafe(`unsafe ${label}: missing path`, [String(candidate)]);
    }
    const resolved = resolvePath(candidate);
    if (!isPathWithin(resolvedSessions, resolved) || pathsEqual(resolved, resolvedSessions)) {
      unsafe(`unsafe ${label} escapes sessionsDir: ${candidate}`, [candidate]);
    }
    const bucket = dirname(resolved);
    if (!pathsEqual(dirname(bucket), resolvedSessions)) {
      unsafe(`unsafe ${label}: must be directly inside a sessions bucket: ${candidate}`, [candidate]);
    }
    if (bucketName !== null && basename(bucket) !== bucketName) {
      unsafe(`unsafe ${label}: bucket ${basename(bucket)} != ${bucketName} (${candidate})`, [candidate]);
    }
    return resolved;
  };

  for (const item of plan.items ?? []) {
    if (item.status !== "move") continue;
    const newCwd = item.header?.cwd?.to ?? item._newCwd;
    if (typeof newCwd !== "string" || newCwd.length === 0) {
      unsafe(`unsafe target path: missing new cwd for session ${item.sessionId ?? item.sourcePath}`, [item.sourcePath]);
    }
    ensureDirectoryTargetPathSafety(sessionsDir, item.targetPath, newCwd);
    const srcResolved = assertBucketChild(item.sourcePath, "source session");
    const tgtResolved = assertBucketChild(item.targetPath, "target session");
    if (pathsEqual(srcResolved, tgtResolved)) {
      unsafe(`unsafe move item: targetPath equals sourcePath (${item.sourcePath})`, [item.sourcePath]);
    }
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

    if (item.companionDir) {
      const comp = item.companionDir;
      if (comp.from) {
        const compFrom = assertBucketChild(comp.from, "companion source dir");
        if (!pathsEqual(dirname(compFrom), dirname(srcResolved))) {
          unsafe(`unsafe companion source dir: ${comp.from} is not in source bucket ${dirname(srcResolved)}`, [comp.from]);
        }
        const expectedStem = basename(srcResolved).replace(/\.jsonl$/, "");
        if (basename(compFrom) !== expectedStem) {
          unsafe(`unsafe companion source dir: basename ${basename(compFrom)} != ${expectedStem}`, [comp.from]);
        }
        rejectSymlinkComponents(sessionsDir, comp.from, "companion source dir");
        if (existsSync(comp.from)) {
          const compStat = lstatSync(comp.from);
          if (compStat.isSymbolicLink()) {
            throw new RehomeError(`refusing symlink companion dir: ${comp.from}`, {
              exitCode: 2,
              code: "symlink-unsafe",
              details: [comp.from],
            });
          }
          if (!compStat.isDirectory()) {
            throw new RehomeError(`companion source is not a directory: ${comp.from}`, {
              exitCode: 2,
              code: "unsafe-path",
              details: [comp.from],
            });
          }
          assertNoSymlinksInTree(comp.from);
        }
      }
      if (comp.to) {
        const compTo = assertBucketChild(comp.to, "companion target dir");
        if (!pathsEqual(dirname(compTo), dirname(tgtResolved))) {
          unsafe(`unsafe companion target dir: ${comp.to} is not in target bucket ${dirname(tgtResolved)}`, [comp.to]);
        }
        const expectedStem = basename(tgtResolved).replace(/\.jsonl$/, "");
        if (basename(compTo) !== expectedStem) {
          unsafe(`unsafe companion target dir: basename ${basename(compTo)} != ${expectedStem}`, [comp.to]);
        }
        rejectSymlinkComponents(sessionsDir, comp.to, "companion target dir");
        if (existsSync(comp.to)) {
          let compToStat = null;
          try {
            compToStat = lstatSync(comp.to);
          } catch {
            compToStat = null;
          }
          if (compToStat && compToStat.isSymbolicLink()) {
            throw new RehomeError(`refusing symlink companion target dir: ${comp.to}`, {
              exitCode: 2,
              code: "symlink-unsafe",
              details: [comp.to],
            });
          }
        }
      }
      for (const m of comp.manifest ?? []) {
        assertSafeRelative(m.relativePath, "companion manifest", comp.from ?? item.sourcePath);
      }
    }

    for (const nested of item.nestedSessions ?? []) {
      if (nested.relativePath !== null && nested.relativePath !== undefined) {
        assertSafeRelative(nested.relativePath, "nested session", nested.path ?? item.sourcePath);
      }
      if (typeof nested.path === "string" && nested.path.length > 0) {
        const nestedResolved = resolvePath(nested.path);
        if (!isPathWithin(resolvedSessions, nestedResolved)) {
          unsafe(`unsafe nested session path escapes sessionsDir: ${nested.path}`, [nested.path]);
        }
        if (item.companionDir?.from && !isPathWithin(resolvePath(item.companionDir.from), nestedResolved)) {
          unsafe(`unsafe nested session path escapes companion dir: ${nested.path}`, [nested.path]);
        }
        if (item.companionDir?.from && nested.relativePath) {
          const expectedNested = resolvePath(join(item.companionDir.from, nested.relativePath));
          if (!pathsEqual(expectedNested, nestedResolved)) {
            unsafe(`unsafe nested session path does not match relativePath: ${nested.path}`, [nested.path]);
          }
        }
        rejectSymlinkComponents(sessionsDir, nested.path, "nested session");
      }
    }
  }

  for (const repair of plan.residualRepairs ?? []) {
    if (isInplaceRepair(repair)) {
      const sourcePath = repair.sourcePath ?? repair.targetPath;
      const targetPath = repair.targetPath ?? repair.sourcePath;
      if (typeof sourcePath !== "string" || sourcePath.length === 0) {
        unsafe("unsafe nested inplace repair: missing sourcePath", [String(sourcePath)]);
      }
      const resolvedSource = resolvePath(sourcePath);
      const resolvedTarget = resolvePath(targetPath);
      if (!isPathWithin(resolvedSessions, resolvedSource) || pathsEqual(resolvedSource, resolvedSessions)) {
        unsafe(`unsafe nested inplace repair escapes sessionsDir: ${sourcePath}`, [sourcePath]);
      }
      if (!pathsEqual(resolvedSource, resolvedTarget)) {
        unsafe(`unsafe nested inplace repair: targetPath != sourcePath (${sourcePath})`, [sourcePath]);
      }
      const relParts = relative(resolvedSessions, resolvedSource).split("/").filter(Boolean);
      if (relParts.length < 3) {
        unsafe(`unsafe nested inplace repair: not a nested session under a companion dir: ${sourcePath}`, [sourcePath]);
      }
      rejectSymlinkComponents(sessionsDir, sourcePath, "nested inplace source");
      let srcSt;
      try {
        srcSt = lstatSync(sourcePath);
      } catch (error) {
        throw new RehomeError(`source missing: ${sourcePath} (${error.code ?? error.message})`, {
          exitCode: 5,
          code: "plan-drift",
        });
      }
      if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
        throw new RehomeError(`nested inplace source is not a regular file: ${sourcePath}`, {
          exitCode: 2,
          code: "symlink-unsafe",
          details: [sourcePath],
        });
      }
      for (const item of plan.items ?? []) {
        if (item.status !== "move") continue;
        if (typeof item.sourcePath === "string" && pathsEqual(resolvePath(item.sourcePath), resolvedSource)) {
          unsafe(`unsafe nested inplace repair collides with move item source: ${sourcePath}`, [sourcePath]);
        }
        if (typeof item.targetPath === "string" && pathsEqual(resolvePath(item.targetPath), resolvedSource)) {
          unsafe(`unsafe nested inplace repair collides with move item target: ${sourcePath}`, [sourcePath]);
        }
        if (item.companionDir?.from && isPathWithin(resolvePath(item.companionDir.from), resolvedSource)) {
          unsafe(`unsafe nested inplace repair lies inside a moving companion dir: ${sourcePath}`, [sourcePath]);
        }
      }
      for (const other of plan.residualRepairs ?? []) {
        if (other === repair || isInplaceRepair(other)) continue;
        const otherSource = other.sourceDir ?? other.companionDir?.from ?? null;
        const otherTarget = other.targetDir ?? other.companionDir?.to ?? null;
        if (otherSource && isPathWithin(resolvePath(otherSource), resolvedSource)) {
          unsafe(`unsafe nested inplace repair lies inside an adopted companion dir: ${sourcePath}`, [sourcePath]);
        }
        if (otherTarget && isPathWithin(resolvePath(otherTarget), resolvedSource)) {
          unsafe(`unsafe nested inplace repair lies inside an adopt target dir: ${sourcePath}`, [sourcePath]);
        }
      }
      const nestedEntries = repair.nestedSessions ?? [];
      if (nestedEntries.length !== 1) {
        unsafe(`unsafe nested inplace repair: expected exactly one nested entry (${sourcePath})`, [sourcePath]);
      }
      const nested = nestedEntries[0];
      if (typeof nested?.path !== "string" || !pathsEqual(resolvePath(nested.path), resolvedSource)) {
        unsafe(`unsafe nested inplace repair: nested path mismatch (${sourcePath})`, [sourcePath]);
      }
      const parentTo = nested?.parentSession?.to;
      if (nested?.parentRef === "parent-moved" || (typeof parentTo === "string" && parentTo)) {
        if (typeof parentTo !== "string" || parentTo.length === 0) {
          unsafe(`unsafe nested inplace repair: missing parent target (${sourcePath})`, [sourcePath]);
        }
        const parentResolved = resolvePath(parentTo);
        if (!isPathWithin(resolvedSessions, parentResolved) || pathsEqual(parentResolved, resolvedSessions)) {
          unsafe(`unsafe nested inplace repair parent target escapes sessionsDir: ${parentTo}`, [parentTo]);
        }
        if (!pathsEqual(dirname(dirname(parentResolved)), resolvedSessions)) {
          unsafe(
            `unsafe nested inplace repair parent target is not directly inside a sessions bucket: ${parentTo}`,
            [parentTo],
          );
        }
      }
      const cwdTo = nested?.cwd?.to;
      if (
        cwdTo !== null &&
        cwdTo !== undefined &&
        (typeof cwdTo !== "string" || cwdTo.length === 0)
      ) {
        unsafe(`unsafe nested inplace repair: invalid cwd target (${sourcePath})`, [sourcePath]);
      }
      continue;
    }
    const sourceDirRaw = repair.sourceDir ?? repair.companionDir?.from ?? null;
    const targetDirRaw = repair.targetDir ?? repair.companionDir?.to ?? null;
    const sourceDir = assertBucketChild(sourceDirRaw, "residual source dir");
    const targetDir = assertBucketChild(targetDirRaw, "residual target dir");
    if (pathsEqual(sourceDir, targetDir)) {
      unsafe(`unsafe residual repair: sourceDir equals targetDir (${sourceDirRaw})`, [sourceDirRaw]);
    }
    if (basename(sourceDir) !== basename(targetDir)) {
      unsafe(
        `unsafe residual repair: target basename ${basename(targetDir)} != source basename ${basename(sourceDir)}`,
        [targetDirRaw],
      );
    }
    rejectSymlinkComponents(sessionsDir, sourceDir, "residual source dir");
    rejectSymlinkComponents(sessionsDir, targetDir, "residual target dir");
    let srcSt;
    try {
      srcSt = lstatSync(sourceDir);
    } catch (error) {
      throw new RehomeError(`source missing: ${sourceDir} (${error.code ?? error.message})`, {
        exitCode: 5,
        code: "plan-drift",
      });
    }
    if (srcSt.isSymbolicLink() || !srcSt.isDirectory()) {
      throw new RehomeError(`residual source is not a regular directory: ${sourceDir}`, {
        exitCode: 2,
        code: "symlink-unsafe",
        details: [sourceDir],
      });
    }
    assertNoSymlinksInTree(sourceDir);
    if (existsSync(targetDir)) {
      let targetSt = null;
      try {
        targetSt = lstatSync(targetDir);
      } catch {
        targetSt = null;
      }
      if (targetSt && targetSt.isSymbolicLink()) {
        throw new RehomeError(`refusing symlink companion target dir: ${targetDir}`, {
          exitCode: 2,
          code: "symlink-unsafe",
          details: [targetDir],
        });
      }
    }
    if (repair.companionDir) {
      if (repair.companionDir.from && !pathsEqual(resolvePath(repair.companionDir.from), sourceDir)) {
        unsafe(`unsafe residual repair companionDir.from mismatch: ${repair.companionDir.from}`, [sourceDirRaw]);
      }
      if (repair.companionDir.to && !pathsEqual(resolvePath(repair.companionDir.to), targetDir)) {
        unsafe(`unsafe residual repair companionDir.to mismatch: ${repair.companionDir.to}`, [targetDirRaw]);
      }
      for (const m of repair.companionDir.manifest ?? []) {
        assertSafeRelative(m.relativePath, "residual companion manifest", sourceDirRaw);
      }
    }
    if (repair.parentSessionPath) {
      const parentPath = assertBucketChild(repair.parentSessionPath, "residual parent session");
      if (!pathsEqual(dirname(parentPath), dirname(targetDir))) {
        unsafe(`unsafe residual repair: parent session is not in target bucket ${dirname(targetDir)}`, [
          repair.parentSessionPath,
        ]);
      }
      if (basename(parentPath) !== `${basename(sourceDir)}.jsonl`) {
        unsafe(
          `unsafe residual repair: parent session basename ${basename(parentPath)} != ${basename(sourceDir)}.jsonl`,
          [repair.parentSessionPath],
        );
      }
      rejectSymlinkComponents(sessionsDir, parentPath, "residual parent session");
    }
    for (const nested of repair.nestedSessions ?? []) {
      if (nested.relativePath !== null && nested.relativePath !== undefined) {
        assertSafeRelative(nested.relativePath, "residual nested session", nested.path ?? sourceDirRaw);
      }
      if (typeof nested.path === "string" && nested.path.length > 0) {
        const nestedResolved = resolvePath(nested.path);
        if (!isPathWithin(resolvedSessions, nestedResolved)) {
          unsafe(`unsafe residual nested session path escapes sessionsDir: ${nested.path}`, [nested.path]);
        }
        if (!isPathWithin(sourceDir, nestedResolved)) {
          unsafe(`unsafe residual nested session path escapes source dir: ${nested.path}`, [nested.path]);
        }
        if (nested.relativePath) {
          const expectedNested = resolvePath(join(sourceDir, nested.relativePath));
          if (!pathsEqual(expectedNested, nestedResolved)) {
            unsafe(`unsafe residual nested session path does not match relativePath: ${nested.path}`, [nested.path]);
          }
        }
        rejectSymlinkComponents(sessionsDir, nested.path, "residual nested session");
      }
      if (
        nested.parentRef === "parent-moved" &&
        typeof nested.parentSession?.to === "string" &&
        nested.parentSession.to &&
        nested.parentSession.to !== nested.parentSession.from
      ) {
        const parentToResolved = resolvePath(nested.parentSession.to);
        const withinTargetDir = isPathWithin(targetDir, parentToResolved);
        const isDeclaredParent =
          typeof repair.parentSessionPath === "string" &&
          pathsEqual(parentToResolved, resolvePath(repair.parentSessionPath));
        if (!withinTargetDir && !isDeclaredParent) {
          unsafe(`unsafe residual nested parentSession target escapes target dir: ${nested.parentSession.to}`, [
            nested.parentSession.to,
          ]);
        }
        rejectSymlinkComponents(sessionsDir, nested.parentSession.to, "residual nested parentSession target");
      }
    }
  }

  const moveTargetBuckets = new Set(
    (plan.items ?? [])
      .filter((item) => item.status === "move" && typeof item.targetPath === "string")
      .map((item) => basename(dirname(item.targetPath))),
  );
  for (const entry of plan.artifactsByBucket ?? []) {
    if (entry.sourceArtifacts) {
      const sourceArtifacts = assertBucketChild(entry.sourceArtifacts, "artifacts source dir", {
        bucketName: entry.bucket ?? null,
      });
      if (basename(sourceArtifacts) !== "subagent-artifacts") {
        unsafe(`unsafe artifacts source dir name: ${entry.sourceArtifacts}`, [entry.sourceArtifacts]);
      }
      rejectSymlinkComponents(sessionsDir, entry.sourceArtifacts, "artifacts source dir");
      if (existsSync(entry.sourceArtifacts)) {
        const artStat = lstatSync(entry.sourceArtifacts);
        if (artStat.isSymbolicLink()) {
          throw new RehomeError(`refusing symlink artifacts dir: ${entry.sourceArtifacts}`, {
            exitCode: 2,
            code: "symlink-unsafe",
            details: [entry.sourceArtifacts],
          });
        }
        if (!artStat.isDirectory()) {
          throw new RehomeError(`artifacts source is not a directory: ${entry.sourceArtifacts}`, {
            exitCode: 2,
            code: "unsafe-path",
            details: [entry.sourceArtifacts],
          });
        }
        assertNoSymlinksInTree(entry.sourceArtifacts);
      }
    }
    if (entry.targetArtifacts) {
      if (typeof entry.targetBucket !== "string" || !moveTargetBuckets.has(entry.targetBucket)) {
        unsafe(
          `unsafe artifacts target bucket: ${entry.targetBucket ?? "null"} is not a target bucket of any move item`,
          [entry.targetArtifacts],
        );
      }
      const expectedTargetBuckets = new Set();
      for (const item of plan.items ?? []) {
        if (item.status !== "move") continue;
        if (typeof item.sourcePath !== "string" || typeof item.targetPath !== "string") continue;
        if (basename(dirname(item.sourcePath)) !== entry.bucket) continue;
        expectedTargetBuckets.add(basename(dirname(item.targetPath)));
      }
      if (expectedTargetBuckets.size === 0) {
        unsafe(
          `unsafe artifacts target: no move item originates from source bucket ${entry.bucket ?? "null"}`,
          [entry.targetArtifacts],
        );
      }
      if (expectedTargetBuckets.size > 1) {
        unsafe(
          `unsafe artifacts target: move items from source bucket ${entry.bucket} span multiple target buckets`,
          [entry.targetArtifacts],
        );
      }
      const expectedBucket = [...expectedTargetBuckets][0];
      if (entry.targetBucket !== expectedBucket) {
        unsafe(
          `unsafe artifacts target bucket: ${entry.targetBucket} != expected ${expectedBucket} for source bucket ${entry.bucket}`,
          [entry.targetArtifacts],
        );
      }
      const expectedTargetArtifacts = resolvePath(join(resolvedSessions, expectedBucket, "subagent-artifacts"));
      if (!pathsEqual(resolvePath(entry.targetArtifacts), expectedTargetArtifacts)) {
        unsafe(
          `unsafe artifacts target dir: ${entry.targetArtifacts} != ${expectedTargetArtifacts}`,
          [entry.targetArtifacts],
        );
      }
      const targetArtifacts = assertBucketChild(entry.targetArtifacts, "artifacts target dir", {
        bucketName: entry.targetBucket,
      });
      if (basename(targetArtifacts) !== "subagent-artifacts") {
        unsafe(`unsafe artifacts target dir name: ${entry.targetArtifacts}`, [entry.targetArtifacts]);
      }
      rejectSymlinkComponents(sessionsDir, entry.targetArtifacts, "artifacts target dir");
      if (existsSync(entry.targetArtifacts)) {
        let artStat = null;
        try {
          artStat = lstatSync(entry.targetArtifacts);
        } catch {
          artStat = null;
        }
        if (artStat && artStat.isSymbolicLink()) {
          throw new RehomeError(`refusing symlink artifacts target dir: ${entry.targetArtifacts}`, {
            exitCode: 2,
            code: "symlink-unsafe",
            details: [entry.targetArtifacts],
          });
        }
      }
    }
    for (const m of entry.manifest ?? []) {
      assertSafeRelative(m.relativePath, "artifacts manifest", entry.sourceArtifacts ?? entry.bucket);
    }
  }
}

function isInplaceRepair(repair) {
  return Boolean(repair && (repair.inplace === true || repair.class === "nested-inplace-rewrite"));
}

export function isBlockingConflict(conflict) {
  if (!conflict || typeof conflict !== "object" || conflict.advisory === true) return false;
  return conflict.blocking === true || BLOCKING_APPLY_CONFLICTS.has(conflict.class);
}

export function findBlockingApplyConflicts(plan) {
  return (plan.conflicts ?? []).filter(isBlockingConflict);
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
  for (const repair of plan.residualRepairs ?? []) {
    const targetDir = repair.targetDir ?? repair.companionDir?.to ?? null;
    if (targetDir && existsSync(targetDir)) {
      conflicts.push({
        class: "target-companion-exists",
        sessionId: repair.sessionId ?? null,
        path: targetDir,
        residualId: repair.residualId ?? null,
        detail: "target companion dir exists; refusing to overwrite",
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
  for (const repair of plan.residualRepairs ?? []) {
    if (isInplaceRepair(repair)) {
      bytes += repair.sourceSize ?? 0;
      continue;
    }
    const manifest = repair.companionDir?.manifest ?? repair.manifest;
    if (!Array.isArray(manifest)) continue;
    for (const f of manifest) bytes += f.size ?? 0;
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
  const sourceStats = statSync(srcPath);
  if (sourceStats.size !== sourceSize) {
    throw new RehomeError(`source size drift before write for ${srcPath}: expected ${sourceSize}, got ${sourceStats.size}`, {
      exitCode: 5,
      code: "plan-drift",
      details: [{ sourcePath: srcPath, expectedSize: sourceSize, actualSize: sourceStats.size }],
    });
  }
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
    // Preserve source timestamps: hub uses session file mtime as updatedAt/order.
    futimesSync(fdOut, sourceStats.atime, sourceStats.mtime);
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
  if (nested.rewriteEligible === false) return rewrite;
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
        return `pid=${entry.pid} cwd=${entry.cwd ?? "null"} cmdline=${JSON.stringify(entry.cmdline ?? "")} (${entry.class}${entry.scope ? `, scope=${entry.scope}` : ""})`;
      }
      return `${entry.class}: ${entry.detail ?? ""}`;
    })
    .join(" | ");
}

function runApplyPreflight(plan, paths) {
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

  validateOperationsSafety(plan, paths.sessionsDir);

  const drift = checkDrift(plan);
  if (drift.length > 0) {
    throw new RehomeError(
      `plan drift detected on ${drift.length} path(s); re-run plan: ${drift
        .map((d) => d.sourcePath ?? d.bucketPath ?? d.companionDir ?? "unknown")
        .join(", ")}`,
      { exitCode: 5, code: "plan-drift", details: drift },
    );
  }

  const targetBucketDrift = checkTargetBucketDrift(plan);
  if (targetBucketDrift.length > 0) {
    throw new RehomeError(
      `target bucket directory changed since plan; re-run plan: ${targetBucketDrift
        .map((d) => `${d.bucketPath} (${d.diffs.join(", ")})`)
        .join("; ")}`,
      { exitCode: 5, code: "target-bucket-drift", details: targetBucketDrift },
    );
  }

  const targetConflicts = recheckTargetConflicts(plan, paths.sessionsDir);
  if (targetConflicts.length > 0) {
    throw new RehomeError(
      `target conflict detected: ${targetConflicts.map((c) => c.class).join(", ")}`,
      { exitCode: 3, code: "conflict", details: targetConflicts },
    );
  }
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

  const dirConsistency = validateDirsConsistency({
    agentDir: paths.agentDir,
    sessionsDir: paths.sessionsDir,
    allowMismatchedDirs: Boolean(options.allowMismatchedDirs),
  });
  const dirWarnings = [];
  if (dirConsistency?.warning) dirWarnings.push(`dirs-consistency: ${dirConsistency.warning}`);
  if (realpathDiffersFromLexical(paths.sessionsDir)) {
    dirWarnings.push(
      `sessionsDir-symlink: sessionsDir ${resolvePath(paths.sessionsDir)} resolves to ${canonicalizePath(resolvePath(paths.sessionsDir))}`,
    );
  }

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
    const warnings = [
      ...dirWarnings,
      ...nonBlockingLivenessWarnings(plan.liveness?.live ?? []),
    ];
    return {
      exitCode: blocking.length > 0 ? 3 : 0,
      result: {
        schema: "pi-session-rehome.apply/v1",
        dryRun: true,
        txid: null,
        status: blocking.length > 0 ? "conflicts" : "dry-run",
        plan,
        conflicts: blocking,
        warnings,
        rollbackWindow: ROLLBACK_WINDOW_LINE,
      },
    };
  }

  if (options.planFile) {
    // Fail fast on reviewed-plan tamper/drift/conflicts before creating lock/tx state.
    const earlyPlan = loadPlanFile(options.planFile, { verifyChecksum: true });
    runApplyPreflight(earlyPlan, paths);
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
    const recovered = recoverUnfinished(stateDir, { sessionsDir: paths.sessionsDir });
    const plan = loadPlan();
    runApplyPreflight(plan, paths);

    const moveItems = (plan.items ?? []).filter((it) => it.status === "move");
    const residualRepairs = plan.residualRepairs ?? [];
    if (moveItems.length === 0 && residualRepairs.length === 0) {
      return {
        exitCode: 0,
        result: {
          schema: "pi-session-rehome.apply/v1",
          dryRun: false,
          txid: null,
          status: "nothing-to-do",
          recovered,
          applied: [],
          warnings: [...dirWarnings, ...nonBlockingLivenessWarnings(plan.liveness?.live ?? [])],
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
      sessionIds: [
        ...moveItems.map((it) => it.sessionId).filter(Boolean),
        ...residualRepairs.map((repair) => repair.sessionId).filter(Boolean),
      ],
      sessionPaths: [
        ...moveItems.map((it) => it.sourcePath),
        ...residualRepairs.map((repair) => repair.parentSessionPath).filter(Boolean),
        ...residualRepairs.map((repair) => repair.sourcePath).filter(Boolean),
        ...residualRepairs.map((repair) => repair.targetPath).filter(Boolean),
        ...residualRepairs.flatMap((repair) => {
          const sourceDir = repair.sourceDir ?? repair.companionDir?.from ?? null;
          const targetDir = repair.targetDir ?? repair.companionDir?.to ?? null;
          const paths = [];
          for (const nested of repair.nestedSessions ?? []) {
            if (!nested) continue;
            if (nested.path) paths.push(nested.path);
            if (!nested.relativePath) continue;
            if (sourceDir) paths.push(join(sourceDir, nested.relativePath));
            if (targetDir) paths.push(join(targetDir, nested.relativePath));
          }
          return paths;
        }),
      ],
      targetSessionPaths: moveItems.map((it) => it.targetPath).filter(Boolean),
      mailboxDir: liveOptions.mailboxDir,
      mailboxDirSource: liveOptions.mailboxDirSource,
      autoStateDir: liveOptions.autoStateDir,
      autoStateDirSource: liveOptions.autoStateDirSource,
      env: liveOptions.env,
      homeDir: liveOptions.homeDir,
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
    const warnings = [...dirWarnings, ...nonBlockingLivenessWarnings(liveness.live)];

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
      orphanCompanions: (plan.conflicts ?? []).filter(
        (c) => c.class === "orphan-companion-dir" && !c.resolvedBy,
      ),
      residualRepairs,
      planMode: plan.mode ?? mode,
      warnings: [...warnings],
    };
    const beginEvent = {
      event: "begin",
      txid,
      sessionsDir: paths.sessionsDir,
      agentDir: paths.agentDir,
      planChecksum: plan.planChecksum ?? null,
      mode,
      backup,
      pid: process.pid,
      starttime: meta.starttime,
    };
    createdTxDir = createTx({ stateDir, txid, meta, beginEvent });
    const journal = new JournalWriter(createdTxDir);

    let headerIndex = 0;
    const applied = [];
    const artifactOps = [];
    const companionOps = [];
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
      if (!existsSync(targetBucketDir)) {
        journal.append({ event: "bucket-created", txid, dir: targetBucketDir });
      }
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
        sourceMtimeMs: Math.round(srcStats.mtimeMs),
        sourceAtimeMs: Math.round(srcStats.atimeMs),
        sourceMode: modeBits,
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
                const nestedSrcStats = statSync(srcPath);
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
                  srcStats: nestedSrcStats,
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
            sourceMtimeMs: Math.round(pending.srcStats.mtimeMs),
            sourceAtimeMs: Math.round(pending.srcStats.atimeMs),
            sourceMode: pending.srcStats.mode & 0o7777,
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

    // ---- Phase 1.5: opt-in residual companion adopt (whole-dir verbatim move) ----
    const residualOps = [];
    for (const [repairIndex, repair] of residualRepairs.entries()) {
      if (isInplaceRepair(repair)) continue;
      const sourceDir = repair.sourceDir ?? repair.companionDir?.from ?? null;
      const targetDir = repair.targetDir ?? repair.companionDir?.to ?? null;
      if (!sourceDir || !targetDir) {
        throw new RehomeError(`residual repair missing source/target dir (residual ${repair.residualId ?? "?"})`, {
          exitCode: 2,
          code: "residual-invalid",
        });
      }
      if (!existsSync(sourceDir)) {
        throw new RehomeError(`residual source dir missing during apply: ${sourceDir}`, {
          exitCode: 5,
          code: "plan-drift",
        });
      }
      if (existsSync(targetDir)) {
        throw new RehomeError(`target companion dir exists: ${targetDir}`, {
          exitCode: 3,
          code: "target-companion-exists",
        });
      }
      const targetBucketDir = dirname(targetDir);
      if (!existsSync(targetBucketDir)) {
        journal.append({ event: "bucket-created", txid, dir: targetBucketDir });
        mkdirSync(targetBucketDir, { recursive: true });
      }
      const stagingDir = join(targetBucketDir, `.rehome-${txid}.residual-${repairIndex}`);
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
      journal.append({
        event: "stage-companion",
        txid,
        sourcePath: repair.parentSessionPath ?? sourceDir,
        sourceDir,
        targetDir,
        stagingDir,
        residualId: repair.residualId ?? null,
      });
      const nestedByRel = new Map(
        (repair.nestedSessions ?? [])
          .filter((nested) => nested && nested.relativePath)
          .map((nested) => [nested.relativePath, nested]),
      );
      const pendingNestedBackups = [];
      copyTreeNoFollow(sourceDir, stagingDir, {
        onFile: ({ srcPath, dstPath, relativePath, mode }) => {
          journal.append({
            event: "companion-file-staged",
            txid,
            stagingDir,
            relativePath,
            targetStagingPath: dstPath,
            residualId: repair.residualId ?? null,
          });
          const nested = nestedByRel.get(relativePath);
          if (nested && nested.isSessionHeader) {
            const rewrite = nestedRewriteForEntry(nested);
            if (Object.keys(rewrite).length > 0) {
              const nestedSrcStats = statSync(srcPath);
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
                srcStats: nestedSrcStats,
              });
              return true;
            }
          }
          return false;
        },
      });
      fsyncTree(stagingDir);
      const nestedRewrites = [];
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
          residualId: repair.residualId ?? null,
          headerByteStart: pending.prep.headerByteStart,
          headerByteEnd: pending.prep.headerByteEnd,
          origHeaderBytesFile: origInfoN.rel,
          origHeaderBytes: backup === "header" ? pending.prep.origHeaderBytes.toString("base64") : null,
          origHeaderBytesEncoding: "base64",
          origHeaderBytesLength: pending.prep.origHeaderBytes.length,
          origHeaderBytesSha256: origInfoN.sha,
          sourceSize: pending.prep.sourceSize,
          sourceMtimeMs: Math.round(pending.srcStats.mtimeMs),
          sourceAtimeMs: Math.round(pending.srcStats.atimeMs),
          sourceMode: pending.srcStats.mode & 0o7777,
          writtenSize: pending.written.writtenSize,
          writtenSha256: pending.written.writtenSha256,
          nonHeaderSha256: pending.written.nonHeaderSha256,
          backup,
        });
        nestedRewrites.push({
          relativePath: pending.nested.relativePath,
          sourcePath: sourceNestedPath,
          targetPath: targetNestedPath,
          sessionId: pending.nested.sessionId ?? null,
          writtenSize: pending.written.writtenSize,
          writtenSha256: pending.written.writtenSha256,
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
        sourcePath: repair.parentSessionPath ?? sourceDir,
        sourceDir,
        targetDir,
        stagingDir,
        residualId: repair.residualId ?? null,
      });
      renameAndFsync(stagingDir, targetDir, targetBucketDir);
      residualOps.push({ repair, sourceDir, targetDir, nestedRewrites });
    }

    // ---- Phase 1.6: opt-in in-place nested header rewrite (MVP-b, target == source) ----
    const inplaceOps = [];
    for (const [inplaceIndex, repair] of residualRepairs.filter(isInplaceRepair).entries()) {
      const sourcePath = repair.sourcePath ?? repair.targetPath;
      const targetPath = repair.targetPath ?? sourcePath;
      const nested = (repair.nestedSessions ?? [])[0] ?? null;
      if (!sourcePath || !targetPath || !nested) {
        throw new RehomeError(`in-place residual repair missing source/target/nested entry (residual ${repair.residualId ?? "?"})`, {
          exitCode: 2,
          code: "residual-invalid",
        });
      }
      let srcSt;
      try {
        srcSt = lstatSync(sourcePath);
      } catch (error) {
        throw new RehomeError(`in-place nested session missing during apply: ${sourcePath}`, {
          exitCode: 5,
          code: "plan-drift",
        });
      }
      if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
        throw new RehomeError(`refusing in-place rewrite of non-regular file: ${sourcePath}`, {
          exitCode: 2,
          code: "symlink-unsafe",
          details: [sourcePath],
        });
      }
      const actualSourceSha = hashFileSha256(sourcePath);
      const expectedSourceSha = nested.hashes?.sourceSha256 ?? repair.hashes?.sourceSha256 ?? null;
      if (expectedSourceSha && actualSourceSha !== expectedSourceSha) {
        throw new RehomeError(
          `in-place nested sourceSha256 drift for ${sourcePath}: expected ${expectedSourceSha}, got ${actualSourceSha}`,
          {
            exitCode: 5,
            code: "plan-drift",
            details: [{ sourcePath, expected: expectedSourceSha, actual: actualSourceSha }],
          },
        );
      }
      const rewrite = nestedRewriteForEntry({ ...nested, rewriteEligible: true });
      if (Object.keys(rewrite).length === 0) {
        throw new RehomeError(`in-place nested repair has no header rewrite target: ${sourcePath}`, {
          exitCode: 5,
          code: "plan-drift",
        });
      }
      const modeBits = srcSt.mode & 0o7777;
      const prepared = computeRewrite(sourcePath, rewrite);
      const tmpPath = join(dirname(sourcePath), `.rehome-${txid}-inplace-${inplaceIndex}.tmp`);
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      journal.append({
        event: "inplace-stage",
        txid,
        sourcePath,
        targetPath,
        tmpPath,
        sessionId: nested.sessionId ?? null,
        residualId: repair.residualId ?? null,
      });
      const written = writeRewrittenFileRaw({
        srcPath: sourcePath,
        dstPath: tmpPath,
        prepared,
        mode: modeBits,
        expectedNonHeaderSha256: nested.hashes?.nonHeaderSha256 ?? null,
      });
      // In-place header backups are mandatory (even with --backup none) so recover/rollback
      // can always restore the original header bytes.
      const origInfo = writeOrigHeader(createdTxDir, headerIndex++, prepared.origHeaderBytes);
      journal.append({
        event: "header-backup",
        txid,
        scope: "nested",
        inplace: true,
        relPath: relative(paths.sessionsDir, targetPath),
        relativePath: nested.relativePath ?? null,
        sourcePath,
        targetPath,
        sessionId: nested.sessionId ?? null,
        residualId: repair.residualId ?? null,
        headerByteStart: prepared.headerByteStart,
        headerByteEnd: prepared.headerByteEnd,
        origHeaderBytesFile: origInfo.rel,
        origHeaderBytes: prepared.origHeaderBytes.toString("base64"),
        origHeaderBytesEncoding: "base64",
        origHeaderBytesLength: prepared.origHeaderBytes.length,
        origHeaderBytesSha256: origInfo.sha,
        sourceSha256: actualSourceSha,
        sourceSize: prepared.sourceSize,
        sourceMtimeMs: Math.round(srcSt.mtimeMs),
        sourceAtimeMs: Math.round(srcSt.atimeMs),
        sourceMode: modeBits,
        writtenSize: written.writtenSize,
        writtenSha256: written.writtenSha256,
        nonHeaderSha256: written.nonHeaderSha256,
        backup: "header",
      });
      journal.append({
        event: "inplace-commit",
        txid,
        sourcePath,
        targetPath,
        tmpPath,
        sessionId: nested.sessionId ?? null,
        residualId: repair.residualId ?? null,
        writtenSize: written.writtenSize,
        writtenSha256: written.writtenSha256,
      });
      renameSync(tmpPath, targetPath);
      fsyncDirSafe(dirname(targetPath));
      inplaceOps.push({ repair, nested, sourcePath, targetPath, written });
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
      const targetBucketDir = dirname(targetDir);
      if (!existsSync(targetBucketDir)) {
        journal.append({ event: "bucket-created", txid, dir: targetBucketDir });
        mkdirSync(targetBucketDir, { recursive: true });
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

    // Test seam: allow a test to inject concurrent source-side writes after all targets are
    // committed and before any source is removed. Never set by the CLI.
    if (typeof options._testHooks?.beforeRemovals === "function") {
      options._testHooks.beforeRemovals({ plan, txid, txDir: createdTxDir, journal, moveItems });
    }

    // ---- Phase 3: isolated, verified source retirement ----
    // Commit-to-remove window (A6): sources may still be appended to / new files may appear
    // until they are actually removed. We therefore atomically rename each source to a hidden
    // same-directory quarantine (WAL: retire-* event before rename), verify the isolated inode
    // against the plan's full source hash / directory manifest, and only delete quarantines
    // after every source has been verified. Any drift restores the quarantines, keeps both
    // source and target, records remove-refused, and exits without destructive deletion.
    const retireOps = [];
    let retireIndex = 0;
    for (const [sourcePath, { item, record }] of itemBySource) {
      retireOps.push({
        kind: "file",
        sourcePath,
        quarantinePath: retiredPathFor(sourcePath, txid, retireIndex++),
        expectedSha256: item.hashes?.sourceSha256 ?? null,
        expectedSize: item.sourceSize ?? null,
        targetPath: record.targetPath,
        retireEvent: {
          event: "retire-source",
          txid,
          sourcePath,
          targetPath: record.targetPath,
          sessionId: item.sessionId ?? null,
        },
        removeEvent: {
          event: "remove-source",
          txid,
          sourcePath,
          targetPath: record.targetPath,
          sessionId: item.sessionId ?? null,
        },
      });
    }
    for (const op of companionOps) {
      retireOps.push({
        kind: "companion",
        sourceDir: op.sourceDir,
        quarantineDir: retiredPathFor(op.sourceDir, txid, retireIndex++),
        manifest: op.item.companionDir?.manifest ?? null,
        targetDir: op.targetDir,
        retireEvent: {
          event: "retire-source-companion",
          txid,
          sourcePath: op.item.sourcePath,
          sourceDir: op.sourceDir,
          targetDir: op.targetDir,
        },
        removeEvent: {
          event: "remove-source-companion",
          txid,
          sourcePath: op.item.sourcePath,
          sourceDir: op.sourceDir,
          targetDir: op.targetDir,
        },
      });
    }
    for (const op of artifactOps) {
      retireOps.push({
        kind: "artifacts",
        sourceDir: op.sourceDir,
        quarantineDir: retiredPathFor(op.sourceDir, txid, retireIndex++),
        manifest: op.entry.manifest ?? null,
        targetDir: op.targetDir,
        retireEvent: {
          event: "retire-source-artifacts",
          txid,
          bucket: op.entry.bucket,
          sourceDir: op.sourceDir,
          targetDir: op.targetDir,
        },
        removeEvent: {
          event: "remove-source-artifacts",
          txid,
          bucket: op.entry.bucket,
          sourceDir: op.sourceDir,
          targetDir: op.targetDir,
        },
      });
    }
    for (const op of residualOps) {
      retireOps.push({
        kind: "companion",
        sourceDir: op.sourceDir,
        quarantineDir: retiredPathFor(op.sourceDir, txid, retireIndex++),
        manifest: op.repair.companionDir?.manifest ?? op.repair.manifest ?? null,
        targetDir: op.targetDir,
        retireEvent: {
          event: "retire-source-companion",
          txid,
          sourcePath: op.repair.parentSessionPath ?? op.sourceDir,
          sourceDir: op.sourceDir,
          targetDir: op.targetDir,
          residualId: op.repair.residualId ?? null,
        },
        removeEvent: {
          event: "remove-source-companion",
          txid,
          sourcePath: op.repair.parentSessionPath ?? op.sourceDir,
          sourceDir: op.sourceDir,
          targetDir: op.targetDir,
          residualId: op.repair.residualId ?? null,
        },
      });
    }

    const retired = [];
    const drifted = [];
    try {
      for (const op of retireOps) {
        const isFile = op.kind === "file";
        const source = isFile ? op.sourcePath : op.sourceDir;
        const quarantine = isFile ? op.quarantinePath : op.quarantineDir;
        if (!existsSync(source)) {
          warnings.push(`source-missing-at-retire: ${source}`);
          continue;
        }
        if (existsSync(quarantine)) {
          throw new RehomeError(`retire quarantine path already exists: ${quarantine}`, {
            exitCode: 6,
            code: "retire-quarantine-exists",
          });
        }
        journal.append({
          ...op.retireEvent,
          ...(isFile ? { quarantinePath: quarantine } : { quarantineDir: quarantine }),
        });
        renameSync(source, quarantine);
        fsyncDirSafe(dirname(source));
        const entry = { op, source, quarantine, isFile };
        retired.push(entry);
        if (typeof options._testHooks?.afterRetire === "function") {
          options._testHooks.afterRetire({ op, source, quarantine, txid, journal });
        }
        const reasons = [];
        if (isFile) {
          try {
            const st = lstatSync(quarantine);
            if (st.isSymbolicLink() || !st.isFile()) reasons.push("retired source is not a regular file");
            else if (typeof op.expectedSize === "number" && st.size !== op.expectedSize) {
              reasons.push(`size ${st.size} != ${op.expectedSize}`);
            }
          } catch (error) {
            reasons.push(`retired source unreadable: ${error.code ?? error.message}`);
          }
          if (op.expectedSha256) {
            let actualSha = null;
            try {
              actualSha = hashFileSha256(quarantine);
            } catch (error) {
              reasons.push(`retired source hash failed: ${error.code ?? error.message}`);
            }
            if (actualSha !== null && actualSha !== op.expectedSha256) {
              reasons.push(`sourceSha256 ${actualSha} != ${op.expectedSha256}`);
            }
          }
        } else {
          reasons.push(...checkRetiredDirDrift(quarantine, op.manifest));
        }
        if (existsSync(source)) {
          reasons.push("source path re-appeared after isolation (new bytes preserved there)");
        }
        if (reasons.length > 0) {
          drifted.push({ ...entry, reasons });
          break;
        }
      }
    } catch (error) {
      // Isolation failed before any remove-* event was journaled: put every retired source
      // back so recoverTx can safely roll back committed targets without losing bytes.
      restoreRetiredOps(retired);
      throw error;
    }

    if (drifted.length > 0) {
      const preserved = restoreRetiredOps(retired);
      const refused = [];
      for (const d of drifted) {
        const stillQuarantined = existsSync(d.quarantine);
        journal.append({
          event: "remove-refused",
          txid,
          sourcePath: d.isFile ? d.source : null,
          sourceDir: d.isFile ? null : d.source,
          targetPath: d.isFile ? d.op.targetPath : d.op.targetDir,
          quarantinePath: d.isFile ? d.quarantine : null,
          quarantineDir: d.isFile ? null : d.quarantine,
          quarantineStillPresent: stillQuarantined,
          reasons: d.reasons,
        });
        refused.push({
          sourcePath: d.isFile ? d.source : null,
          sourceDir: d.isFile ? null : d.source,
          targetPath: d.isFile ? d.op.targetPath : d.op.targetDir,
          quarantine: stillQuarantined ? d.quarantine : null,
          reasons: d.reasons,
        });
      }
      for (const p of preserved) warnings.push(`preserved-quarantine: ${p.quarantine}`);
      updateTxMeta(createdTxDir, {
        status: "removal-refused",
        refusedAt: new Date().toISOString(),
        warnings: [...warnings],
      });
      const err = new RehomeError(
        `source drift detected after target commit; refusing destructive removal (both source and target preserved): ${drifted
          .map((d) => d.source)
          .join(", ")}`,
        {
          exitCode: 6,
          code: "source-drift-after-commit",
          details: { txid, txDir: createdTxDir, refused, preserved },
        },
      );
      err.preserveBothEnds = true;
      err.txid = txid;
      err.txDir = createdTxDir;
      throw err;
    }

    // All isolated sources match the plan snapshot; deleting the hidden quarantines is now
    // safe. Any new file that appeared at the original source path is left untouched.
    for (const entry of retired) {
      const { op, source, quarantine, isFile } = entry;
      journal.append({
        ...op.removeEvent,
        ...(isFile ? { quarantinePath: quarantine } : { quarantineDir: quarantine }),
      });
      if (isFile) {
        try {
          unlinkSync(quarantine);
        } catch (error) {
          if (!error || error.code !== "ENOENT") throw error;
        }
      } else {
        rmSync(quarantine, { recursive: true, force: true });
      }
      fsyncDirSafe(dirname(quarantine));
      if (existsSync(source)) {
        warnings.push(`source-reappeared-after-retire-kept: ${source}`);
      }
    }

    if (options.pruneEmptyBuckets) {
      const bucketsToTry = new Set([
        ...moveItems.map((it) => dirname(it.sourcePath)),
        ...artifactOps.map((op) => dirname(op.sourceDir)),
        ...residualOps.map((op) => dirname(op.sourceDir)),
      ]);
      for (const dir of bucketsToTry) {
        try {
          if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
        } catch {
          // ignore non-empty or race
        }
      }
    }

    journal.append({ event: "done", txid });
    updateTxMeta(createdTxDir, { status: "done", completedAt: new Date().toISOString(), warnings: [...warnings] });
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
        residualRepairs: [
          ...residualOps.map((op) => ({
            residualId: op.repair.residualId ?? null,
            class: op.repair.class ?? null,
            residualClass: op.repair.residualClass ?? null,
            sourceDir: op.sourceDir,
            targetDir: op.targetDir,
            nestedRewrites: op.nestedRewrites ?? [],
          })),
          ...inplaceOps.map((op) => ({
            residualId: op.repair.residualId ?? null,
            class: op.repair.class ?? null,
            residualClass: op.repair.residualClass ?? null,
            sessionId: op.nested.sessionId ?? null,
            sourcePath: op.sourcePath,
            targetPath: op.targetPath,
            sourceDir: null,
            targetDir: null,
            nestedRewrites: [
              {
                relativePath: op.nested.relativePath ?? null,
                sourcePath: op.sourcePath,
                targetPath: op.targetPath,
                sessionId: op.nested.sessionId ?? null,
                writtenSize: op.written.writtenSize,
                writtenSha256: op.written.writtenSha256,
              },
            ],
          })),
        ],
        artifacts: artifactOps.map((op) => ({ bucket: op.entry.bucket, sourceDir: op.sourceDir, targetDir: op.targetDir })),
        warnings,
        rollbackWindow: ROLLBACK_WINDOW_LINE,
      },
    };
  } catch (error) {
    let recovery = null;
    let recoveryError = null;
    if (createdTxDir && error && error.preserveBothEnds) {
      // Post-commit source drift: both source and committed target stay in place, the journal
      // records remove-refused, and meta is already marked removal-refused. Do not auto-rollback
      // or delete anything here; the user/reviewer decides how to reconcile the two copies.
      recovery = {
        action: "none",
        status: "removal-refused",
        preserved: error.details?.preserved ?? [],
        refused: error.details?.refused ?? [],
      };
    } else if (createdTxDir) {
      try {
        recovery = recoverTx(createdTxDir, { txid });
        updateTxMeta(createdTxDir, {
          status:
            recovery.action === "complete" || recovery.action === "none"
              ? "recovered-complete"
              : "recovered-rollback",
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
