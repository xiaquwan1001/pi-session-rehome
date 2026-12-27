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
 * MVP repair scope covers two deterministic operations:
 *   - `orphan-companion-adopt`: when the orphan dir's stem is unique across the whole tree,
 *     its parent session is already migrated to the mapped target bucket, and no target
 *     companion dir exists, the whole directory can be moved; nested session headers inside it
 *     are rewritten token-level (cwd/parentSession) only when all targets are deterministic.
 *   - `nested-inplace-rewrite` (MVP-b): a dangling nested header whose file location is already
 *     stable (paired companion of an already-migrated parent, or orphan dir already in the
 *     mapped target bucket) is rewritten in place (target == source) when its cwd/parent targets
 *     are deterministic.
 */
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

export const REPAIR_CLASSES = new Set(["orphan-companion-adopt", "nested-inplace-rewrite"]);

export const NESTED_INPLACE_RISK =
  "原地改写嵌套会话 header 的 cwd/parentSession（token 级字节替换）；文件位置/mode/mtime 保留，原始 header 存入 tx headers/*.orig 与 journal；仅 clean/append 可 rollback，其它状态拒绝且零写盘。";
export const ORPHAN_ADOPT_RISK =
  "整目录搬迁到映射目标桶；目录内 header 干净且目标父会话/映射确定的 nested session 会做 token 级 cwd/parentSession 改写（header-backup scope=nested 保存原字节），其余文件字节不变；不确定的 nested 保持原样只报告；采纳后旧桶不再保留副本，仅目标目录未被修改（或仅 append）时 rollback clean/append 可恢复。";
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

function bucketHasForeignCwd(bucketName, newCwd, inventory) {
  const bucket = (inventory.buckets ?? []).find((b) => b.name === bucketName);
  if (!bucket) return false;
  return (bucket.files ?? []).some(
    (f) =>
      f.headerStatus === "header" &&
      typeof f.headerCwd === "string" &&
      !pathsEqual(resolvePath(f.headerCwd), resolvePath(newCwd)),
  );
}

function cleanHeaderAt(filePath) {
  try {
    const basic = analyzeHeaderFileBasic(filePath);
    if (!basic || basic.status !== "header") return null;
    if (basic.keyAmbiguous || basic.missingHeaderCwd || !basic.cwdIsString) return null;
    return basic;
  } catch {
    return null;
  }
}

/**
 * Derive the target path of a dangling top-level parentSession from mappings.
 * Every ambiguity (multiple stems, unmapped source bucket, encoding collision,
 * missing/unclean target) returns { ok: false, reason } so callers stay report-only.
 */
function deriveDanglingParentTarget(parentSession, { sessionsDir, inventory, mappings, recsByStem }) {
  if (typeof parentSession !== "string" || !parentSession) return { ok: false, reason: "parent-missing" };
  const parentBase = basename(parentSession);
  const stem = parentBase.replace(/\.jsonl$/, "");
  const matches = recsByStem.get(stem) ?? [];
  if (matches.length === 0) return { ok: false, reason: "parent-target-missing" };
  if (matches.length > 1) return { ok: false, reason: "parent-stem-ambiguous" };
  const rec = matches[0];
  if (rec.fileName && rec.fileName !== parentBase) return { ok: false, reason: "parent-basename-ambiguous" };
  if (rec.headerStatus !== "header" || rec.keyAmbiguous || rec.missingHeaderCwd || !rec.cwdIsString) {
    return { ok: false, reason: "parent-header-not-clean" };
  }
  const migrated = resolveAlreadyMigrated(rec, mappings);
  if (!migrated) return { ok: false, reason: "parent-not-migrated" };
  const oldBucket = encodeBucketName(migrated.oldCwd);
  if (!pathsEqual(resolvePath(dirname(parentSession)), resolvePath(join(sessionsDir, oldBucket)))) {
    return { ok: false, reason: "parent-source-bucket-unmapped" };
  }
  if (bucketHasForeignCwd(migrated.targetBucket, migrated.newCwd, inventory)) {
    return { ok: false, reason: "bucket-encoding-collision" };
  }
  const candidate = join(sessionsDir, migrated.targetBucket, parentBase);
  if (!existsSync(candidate)) return { ok: false, reason: "parent-target-missing" };
  const basic = cleanHeaderAt(candidate);
  if (!basic || !pathsEqual(resolvePath(basic.headerCwd), resolvePath(migrated.newCwd))) {
    return { ok: false, reason: "parent-target-header-unclean" };
  }
  return { ok: true, candidate, migrated, parentRec: rec };
}

function deriveNestedCwdTarget(cwdFrom, { mappings, inventory }) {
  if (typeof cwdFrom !== "string" || !cwdFrom) return { ok: false, reason: "missing-header-cwd" };
  const mapping = findMapping(mappings, cwdFrom);
  if (mapping) {
    const newCwd = applyMapping(mapping, cwdFrom);
    const oldCwd = oldCwdForMapping(mapping, newCwd);
    if (!oldCwd) return { ok: false, reason: "cwd-mapping-ambiguous" };
    if (bucketHasForeignCwd(encodeBucketName(newCwd), newCwd, inventory)) {
      return { ok: false, reason: "bucket-encoding-collision" };
    }
    return { ok: true, newCwd, oldCwd, via: "mapping" };
  }
  const reverse = reverseMap(mappings, cwdFrom);
  if (reverse) {
    if (bucketHasForeignCwd(encodeBucketName(cwdFrom), cwdFrom, inventory)) {
      return { ok: false, reason: "bucket-encoding-collision" };
    }
    return { ok: true, newCwd: cwdFrom, oldCwd: reverse.oldCwd, via: "reverse" };
  }
  return { ok: false, reason: "cwd-unmapped" };
}

/**
 * Annotate a nested session inside an adoptable orphan companion dir with its
 * rewrite targets. Ineligible entries keep from==to and expose reportOnlyReason.
 */
function deriveNestedRewrite(nested, ctx) {
  const cwdFrom = nested.cwd?.from ?? nested.headerCwd ?? null;
  const parentFrom = nested.parentSession?.from ?? nested.parentSession ?? null;
  const base = {
    ...nested,
    cwd: { from: cwdFrom ?? null, to: cwdFrom ?? null },
    parentSession: { from: parentFrom ?? null, to: parentFrom ?? null },
    parentRef: null,
    rewriteEligible: false,
    reportOnlyReason: null,
    candidateTarget: null,
  };
  if (nested.keyAmbiguous || nested.missingHeaderCwd || typeof cwdFrom !== "string") {
    return {
      ...base,
      reportOnlyReason: nested.keyAmbiguous ? "header-key-ambiguous" : "missing-header-cwd",
    };
  }
  const cwdDerived = deriveNestedCwdTarget(cwdFrom, ctx);
  if (!cwdDerived.ok) return { ...base, reportOnlyReason: cwdDerived.reason };
  if (typeof parentFrom === "string" && parentFrom) {
    const parentResolved = resolvePath(parentFrom);
    const sourceDirResolved = resolvePath(ctx.orphan.path);
    if (isPathWithin(sourceDirResolved, parentResolved) && !pathsEqual(sourceDirResolved, parentResolved)) {
      const rel = parentResolved.slice(sourceDirResolved.length).replace(/^\/+/, "");
      if (!existsSync(join(ctx.orphan.path, rel))) {
        return { ...base, reportOnlyReason: "parent-target-missing" };
      }
      base.parentSession = { from: parentFrom, to: join(ctx.targetDir, rel) };
      base.parentRef = "parent-moved";
    } else if (!parentIsDangling(parentFrom, ctx.sessionsDir, ctx.allPaths)) {
      base.parentSession = { from: parentFrom, to: parentFrom };
      base.parentRef = "parent-stays";
    } else {
      const parentDerived = deriveDanglingParentTarget(parentFrom, ctx);
      if (!parentDerived.ok) return { ...base, reportOnlyReason: parentDerived.reason };
      base.parentSession = { from: parentFrom, to: parentDerived.candidate };
      base.parentRef = "parent-moved";
    }
  }
  base.cwd = { from: cwdFrom, to: cwdDerived.newCwd };
  base.rewriteEligible = true;
  base.candidateTarget = join(ctx.targetDir, nested.relativePath);
  return base;
}

function nestedHeaderHashes(filePath) {
  try {
    const analysis = analyzeHeaderFileWithHashes(filePath, {});
    if (analysis.hashes) {
      return {
        sourceSha256: analysis.hashes.sourceSha256,
        nonHeaderSha256: analysis.hashes.nonHeaderSha256,
      };
    }
  } catch {
    // unreadable files stay report-only via missing hashes
  }
  return null;
}

function nestedStatInfo(filePath) {
  try {
    const st = statSync(filePath);
    return { sourceSize: st.size, sourceMtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return { sourceSize: null, sourceMtimeMs: null };
  }
}

/**
 * Derive in-place (target == source) rewrite targets for a dangling nested session
 * whose file location is already stable. Returns { ok: false, reason } on ambiguity.
 */
function deriveInplaceNestedRewrite(nested, ctx) {
  const cwdFrom = nested.cwd?.from ?? nested.headerCwd ?? null;
  const parentFrom = nested.parentSession?.from ?? nested.parentSession ?? null;
  if (nested.keyAmbiguous) return { ok: false, reason: "header-key-ambiguous" };
  if (nested.missingHeaderCwd || typeof cwdFrom !== "string" || !cwdFrom) {
    return { ok: false, reason: "missing-header-cwd" };
  }
  if (typeof parentFrom !== "string" || !parentFrom) return { ok: false, reason: "parent-missing" };
  const parentDerived = deriveDanglingParentTarget(parentFrom, ctx);
  if (!parentDerived.ok) return { ok: false, reason: parentDerived.reason };
  const cwdDerived = deriveNestedCwdTarget(cwdFrom, ctx);
  if (!cwdDerived.ok) return { ok: false, reason: cwdDerived.reason };
  return {
    ok: true,
    cwd: { from: cwdFrom, to: cwdDerived.newCwd },
    parentSession: { from: parentFrom, to: parentDerived.candidate },
    parentRef: "parent-moved",
  };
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

  const addNestedDangling = (nested, ownerBucket, ownerCtx = null) => {
    if (!nested || !nested.path) return;
    const parentSession =
      typeof nested.parentSession === "string" ? nested.parentSession : nested.parentSession?.from ?? null;
    if (!parentIsDangling(parentSession, sessionsDir, allPaths)) return;
    if (nestedDanglingSeen.has(nested.path)) return;
    nestedDanglingSeen.add(nested.path);
    const nestedEligible = Boolean(nested.rewriteEligible);
    const adoptRepairable = Boolean(ownerCtx?.ownerRepairable && nestedEligible && nested.candidateTarget);
    let inplaceInfo = null;
    let reportOnlyReason = nested.reportOnlyReason ?? null;
    if (!adoptRepairable && ownerCtx?.inplaceEligible) {
      const derived = deriveInplaceNestedRewrite(nested, baseCtx);
      if (derived.ok) {
        const statInfo = nestedStatInfo(nested.path);
        inplaceInfo = {
          path: nested.path,
          relativePath: nested.relativePath ?? null,
          sessionId: nested.sessionId ?? null,
          cwd: derived.cwd,
          parentSession: derived.parentSession,
          parentRef: derived.parentRef,
          hashes: nested.hashes ?? nestedHeaderHashes(nested.path),
          sourceSize: nested.sourceSize ?? statInfo.sourceSize,
          sourceMtimeMs: nested.sourceMtimeMs ?? statInfo.sourceMtimeMs,
        };
      } else if (!reportOnlyReason) {
        reportOnlyReason = derived.reason;
      }
    }
    const inplaceRepairable = Boolean(inplaceInfo);
    const repairable = adoptRepairable || inplaceRepairable;
    const repairClass = adoptRepairable
      ? "orphan-companion-adopt"
      : inplaceRepairable
        ? "nested-inplace-rewrite"
        : null;
    const rewriteTarget = adoptRepairable
      ? {
          cwd: nested.cwd ?? null,
          parentSession: nested.parentSession ?? null,
          parentRef: nested.parentRef ?? null,
        }
      : inplaceRepairable
        ? {
            cwd: inplaceInfo.cwd,
            parentSession: inplaceInfo.parentSession,
            parentRef: inplaceInfo.parentRef,
          }
        : null;
    const reason = adoptRepairable
      ? `nested session parentSession is dangling: ${parentSession}; rewrite via orphan-companion-adopt (cwd/parentSession rewritten to mapped target)`
      : inplaceRepairable
        ? `nested session parentSession is dangling: ${parentSession}; rewrite header in place via nested-inplace-rewrite (cwd/parentSession rewritten to mapped target, file stays at the same path)`
        : `nested session parentSession is dangling: ${parentSession}${
            reportOnlyReason ? ` (report-only: ${reportOnlyReason})` : ""
          }`;
    const riskDetail = adoptRepairable
      ? "嵌套会话的 parentSession 悬空；由所属孤儿伴随目录采纳事务一并改写其 cwd/parentSession（token 级字节替换）。"
      : inplaceRepairable
        ? "嵌套会话的 parentSession 悬空且文件位置稳定；原地改写其 cwd/parentSession（token 级字节替换）。"
        : "嵌套会话的 parentSession 指向不存在的路径；目标不确定或缺少归属采纳候选，只报告不改写。";
    residuals.push(
      makeResidual({
        class: "nested-parent-dangling",
        path: nested.path,
        bucket: ownerBucket,
        candidateTarget: adoptRepairable ? nested.candidateTarget : inplaceRepairable ? nested.path : null,
        repairable,
        repairClass,
        blockedBy: ownerCtx?.blockedBy ?? null,
        reason,
        risk: "medium",
        riskDetail,
        lossBoundary: adoptRepairable
          ? ORPHAN_ADOPT_RISK
          : inplaceRepairable
            ? NESTED_INPLACE_RISK
            : REPORT_ONLY_RISK,
        extra: {
          sessionId: nested.sessionId ?? null,
          parentSession: parentSession ?? null,
          relativePath: nested.relativePath ?? null,
          ownerResidualId: ownerCtx?.orphanResidualId ?? null,
          ownerOrphanPath: ownerCtx?.orphanPath ?? null,
          rewriteEligible: adoptRepairable || inplaceRepairable ? true : nestedEligible,
          reportOnlyReason,
          nestedRewrite: rewriteTarget,
          ...(inplaceRepairable ? { inplace: true, nestedInplace: inplaceInfo } : {}),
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

  const baseCtx = { sessionsDir, inventory, mappings, recsByStem, allPaths };

  // Paired companion nested dangling parents. Only a paired companion dir of an
  // already-migrated top-level session is location-stable (no move item moves it), so
  // only those nested headers are eligible for in-place rewrite.
  for (const rec of inventory.sessions ?? []) {
    const stableCompanion = resolveAlreadyMigrated(rec, mappings) !== null;
    for (const nested of rec.nestedSessions ?? []) {
      addNestedDangling(
        nested,
        rec.bucket ?? null,
        stableCompanion ? { inplaceEligible: true } : null,
      );
    }
  }

  // Orphan companion dirs (including nested dangling parents inside them).
  for (const orphan of inventory.orphanCompanionDirs ?? []) {
    const { manifest, nestedSessions: rawNestedSessions } = buildCompanionManifest(orphan.path);
    const matches = recsByStem.get(orphan.name) ?? [];
    const baseExtra = {
      sessionId: null,
      parentSessionPath: null,
      targetBucket: null,
      manifest,
      nestedSessions: rawNestedSessions,
    };
    const ownerResidualId = residualIdFor("orphan-companion-dir", orphan.path);
    const orphanPath = orphan.path;
    const pushNestedDangling = (nestedList, ownerCtx = null) => {
      for (const nested of nestedList) addNestedDangling(nested, orphan.bucket ?? null, ownerCtx);
    };

    if (matches.length > 1) {
      pushNestedDangling(rawNestedSessions);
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
      pushNestedDangling(rawNestedSessions);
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
      pushNestedDangling(rawNestedSessions);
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
      pushNestedDangling(rawNestedSessions);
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
      pushNestedDangling(rawNestedSessions, {
        inplaceEligible: true,
        orphanResidualId: ownerResidualId,
        orphanPath,
      });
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
    const hasSymlink = manifest.some((entry) => entry.symlink);
    if (hasSymlink) {
      pushNestedDangling(rawNestedSessions, {
        ownerRepairable: false,
        blockedBy: "symlink-in-companion-dir",
        orphanResidualId: ownerResidualId,
        orphanPath,
      });
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          candidateTarget,
          repairable: false,
          repairClass: "orphan-companion-adopt",
          blockedBy: "symlink-in-companion-dir",
          reason: `symlink-in-companion-dir: orphan companion dir contains symlink entries; refusing adopt (apply cannot copy symlinks safely)`,
          risk: "medium",
          riskDetail: "孤儿伴随目录含符号链接；apply 安全校验会拒绝，标为只报告。",
          extra,
        }),
      );
      continue;
    }
    const targetExists = existsSync(candidateTarget);
    if (targetExists) {
      pushNestedDangling(rawNestedSessions, {
        ownerRepairable: false,
        blockedBy: "target-companion-exists",
        orphanResidualId: ownerResidualId,
        orphanPath,
      });
      residuals.push(
        makeResidual({
          class: "orphan-companion-dir",
          path: orphan.path,
          bucket: orphan.bucket,
          candidateTarget,
          repairable: false,
          repairClass: "orphan-companion-adopt",
          blockedBy: "target-companion-exists",
          reason: `target-companion-exists: target companion dir already exists (${candidateTarget}); refusing to overwrite`,
          risk: "medium",
          riskDetail: "目标同名目录已存在；选择修复会被 target-companion-exists 阻断，不覆盖。",
          lossBoundary: ORPHAN_ADOPT_RISK,
          extra,
        }),
      );
      continue;
    }

    const nestedCtx = {
      sessionsDir,
      inventory,
      mappings,
      recsByStem,
      allPaths,
      orphan,
      targetDir: candidateTarget,
    };
    const nestedSessions = rawNestedSessions.map((nested) => deriveNestedRewrite(nested, nestedCtx));
    pushNestedDangling(nestedSessions, {
      ownerRepairable: true,
      blockedBy: null,
      orphanResidualId: ownerResidualId,
      orphanPath,
    });
    residuals.push(
      makeResidual({
        class: "orphan-companion-dir",
        path: orphan.path,
        bucket: orphan.bucket,
        candidateTarget,
        repairable: true,
        repairClass: "orphan-companion-adopt",
        blockedBy: null,
        reason:
          "cross-bucket stem unique; parent session already migrated to mapped target bucket; whole-dir adopt eligible (nested headers rewritten when mapping/target parent are deterministic)",
        risk: "medium",
        riskDetail: ORPHAN_ADOPT_RISK,
        lossBoundary: ORPHAN_ADOPT_RISK,
        extra: { ...extra, nestedSessions },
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
  const { manifest, nestedSessions, nestedInplace, ...rest } = residual;
  return {
    ...rest,
    manifestCount: Array.isArray(manifest) ? manifest.length : 0,
  };
}

export function residualToRepair(residual) {
  if (!residual) return null;
  if (residual.repairClass === "nested-inplace-rewrite") {
    if (residual.blockedBy || !residual.repairable) return null;
    const info = residual.nestedInplace ?? null;
    if (!info || !info.path) return null;
    const nestedEntry = {
      path: info.path,
      relativePath: info.relativePath ?? null,
      sessionId: info.sessionId ?? residual.sessionId ?? null,
      cwd: info.cwd ?? { from: null, to: null },
      parentSession: info.parentSession ?? { from: null, to: null },
      parentRef: info.parentRef ?? null,
      rewriteEligible: true,
      inplace: true,
      hashes: info.hashes ?? null,
      sourceSize: info.sourceSize ?? null,
      sourceMtimeMs: info.sourceMtimeMs ?? null,
    };
    return {
      residualId: residual.residualId,
      class: "nested-inplace-rewrite",
      residualClass: residual.class,
      sessionId: nestedEntry.sessionId,
      parentSessionPath: null,
      sourcePath: info.path,
      targetPath: info.path,
      candidateTarget: info.path,
      sourceDir: null,
      targetDir: null,
      inplace: true,
      sourceSize: info.sourceSize ?? null,
      sourceMtimeMs: info.sourceMtimeMs ?? null,
      hashes: info.hashes ?? null,
      header: {
        cwd: nestedEntry.cwd,
        parentSession: nestedEntry.parentSession,
      },
      nestedSessions: [nestedEntry],
      reason: residual.reason,
      risk: residual.risk,
      riskDetail: residual.riskDetail,
      lossBoundary: residual.lossBoundary,
    };
  }
  if (residual.class !== "orphan-companion-dir") return null;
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
