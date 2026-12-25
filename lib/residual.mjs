/**
 * Read-only residual classification (opt-in repair component).
 * Never creates, modifies, or deletes any file.
 *
 * Residuals are leftovers that the normal top-level session move path deliberately skips:
 *   - orphan companion dirs whose top-level .jsonl is missing / already migrated
 *   - top-level session files whose header cannot be parsed
 *   - nested sessions inside companion dirs whose parentSession path is dangling
 *   - bucket-level subagent-artifacts in buckets that do not migrate as a whole
 *
 * MVP repair scope is limited to `orphan-companion-adopt`: when the orphan dir's stem is
 * unique across the whole tree, its parent session is already migrated to the mapped target
 * bucket, and no target companion dir exists, the whole directory can be moved verbatim.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { analyzeHeaderFileBasic, analyzeHeaderFileWithHashes } from "./header.mjs";
import { applyMapping, findMapping, reverseMap } from "./mapping.mjs";
import { compareCodePoints, encodeBucketName, isPathWithin, pathsEqual, resolvePath } from "./paths.mjs";
import { listFilesNoFollow } from "./scan.mjs";
import { hashFileSha256 } from "./fsutil.mjs";

export const RESIDUAL_CLASSES = new Set([
  "orphan-companion-dir",
  "unparsable-header",
  "nested-parent-dangling",
  "artifact-partial",
]);

export const REPAIR_CLASSES = new Set(["orphan-companion-adopt"]);

export const ORPHAN_ADOPT_RISK =
  "整目录原样搬迁（不改任何文件字节）；采纳后旧桶不再保留副本，仅目标目录未被修改时 rollback clean 可恢复；目录内 nested session 的 parentSession 仍指向旧路径（本修复不改写，/resume 树可能仍显示旧链）。";
export const REPORT_ONLY_RISK = "仅报告，不执行任何写入。";

function residualIdFor(cls, path) {
  const hex = createHash("sha256").update(`${cls}\u0000${path}`).digest("hex");
  return `res-${hex.slice(0, 16)}`;
}

function safeHashFile(filePath) {
  try {
    return hashFileSha256(filePath);
  } catch {
    return null;
  }
}

function buildCompanionManifest(dir) {
  const manifest = [];
  const nestedSessions = [];
  let files = [];
  try {
    files = listFilesNoFollow(dir);
  } catch {
    files = [];
  }
  files.sort((a, b) => compareCodePoints(a.relativePath, b.relativePath));
  for (const f of files) {
    if (f.symlink) {
      manifest.push({ relativePath: f.relativePath, kind: "symlink", symlink: true, size: 0, sha256: null });
      continue;
    }
    if (f.relativePath.endsWith(".jsonl")) {
      let basic = null;
      try {
        basic = analyzeHeaderFileBasic(f.path);
      } catch {
        basic = null;
      }
      if (basic && basic.status === "header") {
        let hashes = null;
        try {
          const analysis = analyzeHeaderFileWithHashes(f.path, {});
          if (analysis.hashes) {
            hashes = {
              sourceSha256: analysis.hashes.sourceSha256,
              nonHeaderSha256: analysis.hashes.nonHeaderSha256,
            };
          }
        } catch {
          hashes = null;
        }
        nestedSessions.push({
          path: f.path,
          relativePath: f.relativePath,
          isSessionHeader: true,
          sessionId: basic.sessionId ?? null,
          cwd: { from: basic.headerCwd ?? null, to: null },
          parentSession: { from: basic.parentSession ?? null, to: null },
          parentRef: null,
          keyAmbiguous: Boolean(basic.keyAmbiguous),
          missingHeaderCwd: Boolean(basic.missingHeaderCwd),
          hashes,
        });
        manifest.push({
          relativePath: f.relativePath,
          kind: "nested-session",
          symlink: false,
          size: f.size,
          sha256: safeHashFile(f.path),
        });
        continue;
      }
      manifest.push({
        relativePath: f.relativePath,
        kind: "transcript",
        symlink: false,
        size: f.size,
        sha256: safeHashFile(f.path),
      });
      continue;
    }
    manifest.push({
      relativePath: f.relativePath,
      kind: "file",
      symlink: false,
      size: f.size,
      sha256: safeHashFile(f.path),
    });
  }
  return { manifest, nestedSessions };
}

function oldCwdForMapping(mapping, newCwd) {
  const resolved = resolvePath(newCwd);
  if (pathsEqual(resolved, mapping.to)) return mapping.from;
  if (mapping.mode === "subtree" && isPathWithin(mapping.to, resolved)) {
    const rel = resolved.slice(mapping.to.length).replace(/^\/+/, "");
    return resolvePath(join(mapping.from, rel));
  }
  return null;
}

function resolveAlreadyMigrated(rec, mappings) {
  if (
    !rec ||
    rec.headerStatus !== "header" ||
    rec.keyAmbiguous ||
    rec.missingHeaderCwd ||
    typeof rec.headerCwd !== "string"
  ) {
    return null;
  }
  const mapping = findMapping(mappings, rec.headerCwd);
  if (mapping) {
    const newCwd = applyMapping(mapping, rec.headerCwd);
    const oldCwd = oldCwdForMapping(mapping, newCwd);
    const targetBucket = encodeBucketName(newCwd);
    if (pathsEqual(resolvePath(rec.headerCwd), resolvePath(newCwd)) && rec.bucket === targetBucket && oldCwd) {
      return { oldCwd, newCwd, targetBucket, via: "mapping" };
    }
    return null;
  }
  const reverse = reverseMap(mappings, rec.headerCwd);
  if (reverse && rec.bucket === encodeBucketName(rec.headerCwd)) {
    return {
      oldCwd: reverse.oldCwd,
      newCwd: rec.headerCwd,
      targetBucket: encodeBucketName(rec.headerCwd),
      via: "reverse",
    };
  }
  return null;
}

function bucketFullyMigrates(bucket, mappings) {
  if (!bucket.files || bucket.files.length === 0) return false;
  const targetBuckets = new Set();
  for (const rec of bucket.files) {
    if (
      rec.headerStatus !== "header" ||
      rec.keyAmbiguous ||
      rec.missingHeaderCwd ||
      typeof rec.headerCwd !== "string"
    ) {
      return false;
    }
    const mapping = findMapping(mappings, rec.headerCwd);
    if (!mapping) return false;
    const newCwd = applyMapping(mapping, rec.headerCwd);
    if (pathsEqual(resolvePath(rec.headerCwd), resolvePath(newCwd))) return false;
    targetBuckets.add(encodeBucketName(newCwd));
  }
  return targetBuckets.size === 1;
}

function makeResidual({
  class: cls,
  path,
  bucket = null,
  reason,
  candidateTarget = null,
  repairable = false,
  repairClass = null,
  blockedBy = null,
  risk = "low",
  riskDetail = "",
  lossBoundary = REPORT_ONLY_RISK,
  extra = {},
}) {
  return {
    residualId: residualIdFor(cls, path),
    class: cls,
    path,
    bucket,
    reason,
    candidateTarget,
    repairable,
    repairClass,
    blockedBy,
    risk,
    riskDetail,
    lossBoundary,
    ...extra,
  };
}

function parentIsDangling(parentSession, sessionsDir, allPaths) {
  if (typeof parentSession !== "string" || parentSession.length === 0) return false;
  if (allPaths.has(parentSession)) return false;
  const resolved = resolvePath(parentSession);
  if (allPaths.has(resolved)) return false;
  if (!isPathWithin(resolvePath(sessionsDir), resolved)) return false;
  return !existsSync(parentSession) && !existsSync(resolved);
}

/**
 * Classify residuals deterministically from a read-only scan inventory.
 * @param {object} args
 * @param {object} args.inventory scanSessions() inventory
 * @param {Array} [args.mappings] parsed mappings (empty => mapping-derived fields unavailable)
 * @param {Array|null} [args.artifactsByBucket] plan artifacts entries (optional; derived otherwise)
 * @returns {Array} residual entries sorted by (class, path, residualId)
 */
export function classifyResiduals({ inventory, mappings = [], artifactsByBucket = null } = {}) {
  if (!inventory) return [];
  const sessionsDir = inventory.sessionsDir;
  const allPaths = inventory.allPaths ?? new Set((inventory.sessions ?? []).map((r) => r.path));
  const residuals = [];
  const nestedDanglingSeen = new Set();

  const addNestedDangling = (nested, ownerBucket) => {
    if (!nested || !nested.path) return;
    const parentSession =
      typeof nested.parentSession === "string" ? nested.parentSession : nested.parentSession?.from ?? null;
    if (!parentIsDangling(parentSession, sessionsDir, allPaths)) return;
    if (nestedDanglingSeen.has(nested.path)) return;
    nestedDanglingSeen.add(nested.path);
    residuals.push(
      makeResidual({
        class: "nested-parent-dangling",
        path: nested.path,
        bucket: ownerBucket,
        reason: `nested session parentSession is dangling: ${parentSession}`,
        risk: "medium",
        riskDetail: "嵌套会话的 parentSession 指向不存在的路径；MVP 残差修复不改写嵌套头部（后续需要新事务操作类型）。",
        extra: {
          sessionId: nested.sessionId ?? null,
          parentSession: parentSession ?? null,
          relativePath: nested.relativePath ?? null,
        },
      }),
    );
  };

  // Cross-bucket top-level stem index.
  const recsByStem = new Map();
  for (const rec of inventory.sessions ?? []) {
    const stem = rec.stem ?? String(rec.fileName ?? "").replace(/\.jsonl$/, "");
    if (!stem) continue;
    const list = recsByStem.get(stem) ?? [];
    list.push(rec);
    recsByStem.set(stem, list);
  }

  // Paired companion nested dangling parents.
  for (const rec of inventory.sessions ?? []) {
    for (const nested of rec.nestedSessions ?? []) {
      addNestedDangling(nested, rec.bucket ?? null);
    }
  }

  // Orphan companion dirs (including nested dangling parents inside them).
  for (const orphan of inventory.orphanCompanionDirs ?? []) {
    const { manifest, nestedSessions } = buildCompanionManifest(orphan.path);
    for (const nested of nestedSessions) addNestedDangling(nested, orphan.bucket ?? null);

    const matches = recsByStem.get(orphan.name) ?? [];
    const baseExtra = {
      sessionId: null,
      parentSessionPath: null,
      targetBucket: null,
      manifest,
      nestedSessions,
    };

    if (matches.length > 1) {
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          reason: `stem-ambiguous: ${matches.length} top-level sessions share stem "${orphan.name}"`,
          risk: "high",
          riskDetail: "跨桶 stem 不唯一，无法确定应采纳到哪个目标桶；只报告不修复。",
          extra: baseExtra,
        }),
      );
      continue;
    }
    if (matches.length === 0) {
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          reason: `no top-level session with stem "${orphan.name}" exists anywhere in the sessions tree`,
          risk: "medium",
          riskDetail: "找不到父顶层会话，只报告不修复。",
          extra: baseExtra,
        }),
      );
      continue;
    }

    const rec = matches[0];
    const migrated = resolveAlreadyMigrated(rec, mappings);
    if (!migrated) {
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          reason: "parent session is not already-migrated into a mapped target bucket (only already-migrated parents are adoptable in MVP)",
          risk: "medium",
          riskDetail: "父会话尚未迁移到目标桶（或缺少映射），本 MVP 只采纳已迁移父会话的孤儿伴随目录。",
          extra: { ...baseExtra, sessionId: rec.sessionId ?? null, parentSessionPath: rec.path ?? null },
        }),
      );
      continue;
    }

    const expectedOldBucket = encodeBucketName(migrated.oldCwd);
    if (expectedOldBucket !== orphan.bucket) {
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          reason: `source bucket unmapped: orphan bucket ${orphan.bucket} != mapping-derived old bucket ${expectedOldBucket}`,
          risk: "high",
          riskDetail: "无法由 mappings 唯一推出目标桶（源桶与映射推导不一致）；只报告不修复。",
          extra: { ...baseExtra, sessionId: rec.sessionId ?? null, parentSessionPath: rec.path ?? null },
        }),
      );
      continue;
    }

    const candidateTarget = join(sessionsDir, migrated.targetBucket, orphan.name);
    const extra = {
      ...baseExtra,
      sessionId: rec.sessionId ?? null,
      parentSessionPath: rec.path ?? null,
      targetBucket: migrated.targetBucket,
    };
    if (pathsEqual(resolvePath(candidateTarget), resolvePath(orphan.path))) {
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          candidateTarget,
          reason: "orphan companion dir is already in the mapped target bucket",
          risk: "low",
          riskDetail: "已在目标桶，无需搬迁；只报告。",
          extra,
        }),
      );
      continue;
    }
    const targetExists = existsSync(candidateTarget);
    residuals.push(
      makeResidual({
        class: "orphan-companion-dir",
        path: orphan.path,
        bucket: orphan.bucket,
        candidateTarget,
        repairable: !targetExists,
        repairClass: "orphan-companion-adopt",
        blockedBy: targetExists ? "target-companion-exists" : null,
        reason: targetExists
          ? `target-companion-exists: target companion dir already exists (${candidateTarget}); refusing to overwrite`
          : "cross-bucket stem unique; parent session already migrated to mapped target bucket; whole-dir adopt eligible (no byte changes)",
        risk: "medium",
        riskDetail: targetExists
          ? "目标同名目录已存在；选择修复会被 target-companion-exists 阻断，不覆盖。"
          : ORPHAN_ADOPT_RISK,
        lossBoundary: ORPHAN_ADOPT_RISK,
        extra,
      }),
    );
  }

  // Unparsable top-level session headers (report only).
  for (const rec of inventory.sessions ?? []) {
    if (rec.headerStatus === "header" || rec.headerStatus === "empty-file") continue;
    residuals.push(
      makeResidual({
        class: "unparsable-header",
        path: rec.path,
        bucket: rec.bucket ?? null,
        reason: `top-level session header status: ${rec.headerStatus}`,
        risk: "high",
        riskDetail: "头部不可解析；MVP 不自动搬移或改写。",
        extra: { sessionId: rec.sessionId ?? null },
      }),
    );
  }

  // Bucket-level artifacts left behind in partially migrated buckets.
  let artifactEntries = artifactsByBucket;
  if (!Array.isArray(artifactEntries)) {
    artifactEntries = [];
    for (const bucket of inventory.buckets ?? []) {
      if (!bucket.hasArtifacts) continue;
      artifactEntries.push({
        bucket: bucket.name,
        fullyMigrated: bucketFullyMigrates(bucket, mappings),
        sourceArtifacts: join(bucket.path, "subagent-artifacts"),
      });
    }
  }
  for (const entry of artifactEntries) {
    if (!entry || entry.fullyMigrated) continue;
    const path = entry.sourceArtifacts ?? join(sessionsDir, entry.bucket, "subagent-artifacts");
    residuals.push(
      makeResidual({
        class: "artifact-partial",
        path,
        bucket: entry.bucket ?? null,
        reason: `bucket "${entry.bucket}" is not migrated as a whole; bucket-level subagent-artifacts stays in place`,
        risk: "medium",
        riskDetail: "桶未整体迁移，桶级 subagent-artifacts 留原位（旧引用可能失效）；只报告。",
        extra: {},
      }),
    );
  }

  residuals.sort(
    (a, b) =>
      compareCodePoints(a.class, b.class) ||
      compareCodePoints(String(a.path), String(b.path)) ||
      compareCodePoints(a.residualId, b.residualId),
  );
  return residuals;
}

export function normalizeResidualSelection(selection) {
  if (!selection) return null;
  const classes = [
    ...new Set((selection.classes ?? []).filter((v) => typeof v === "string" && v.length > 0)),
  ].sort(compareCodePoints);
  const ids = [...new Set((selection.ids ?? []).filter((v) => typeof v === "string" && v.length > 0))].sort(
    compareCodePoints,
  );
  const all = Boolean(selection.all);
  if (classes.length === 0 && ids.length === 0 && !all) return null;
  return { classes, ids, all };
}

export function toPublicResidual(residual) {
  if (!residual) return residual;
  const { manifest, nestedSessions, ...rest } = residual;
  return {
    ...rest,
    manifestCount: Array.isArray(manifest) ? manifest.length : 0,
  };
}

export function residualToRepair(residual) {
  if (!residual) return null;
  if (residual.repairClass !== "orphan-companion-adopt") return null;
  if (residual.blockedBy || !residual.repairable || !residual.candidateTarget) return null;
  const sourceDir = residual.path;
  const targetDir = residual.candidateTarget;
  return {
    residualId: residual.residualId,
    class: "orphan-companion-adopt",
    residualClass: residual.class,
    sessionId: residual.sessionId ?? null,
    parentSessionPath: residual.parentSessionPath ?? null,
    sourcePath: sourceDir,
    sourceDir,
    candidateTarget: targetDir,
    targetDir,
    companionDir: {
      from: sourceDir,
      to: targetDir,
      paired: true,
      manifest: residual.manifest ?? [],
    },
    nestedSessions: residual.nestedSessions ?? [],
    reason: residual.reason,
    risk: residual.risk,
    riskDetail: residual.riskDetail,
    lossBoundary: residual.lossBoundary,
  };
}
