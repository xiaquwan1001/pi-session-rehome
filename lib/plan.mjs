/**
 * Pure read-only plan builder + planChecksum (R12/D7/E2).
 * No file is created, modified, or deleted by this module.
 */
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join, basename, dirname, relative } from "node:path";
import {
  analyzeHeaderFileWithHashes,
  CURRENT_SESSION_VERSION_BASELINE,
  hashRanges,
} from "./header.mjs";
import {
  applyMapping,
  findMapping,
  reverseMap,
  describeMappings,
} from "./mapping.mjs";
import {
  canonPath,
  compareCodePoints,
  encodeBucketName,
  isPathWithin,
  pathsEqual,
  realpathDiffersFromLexical,
  resolvePath,
} from "./paths.mjs";

export { compareCodePoints };
import { buildMismatchGroups, listFilesNoFollow } from "./scan.mjs";
import { collectLiveness } from "./preflight.mjs";
import { snapshotDirListing } from "./snapshot.mjs";
import {
  classifyResiduals,
  normalizeResidualSelection,
  residualToRepair,
  toPublicResidual,
} from "./residual.mjs";

export const PLAN_SCHEMA = "pi-session-rehome.plan/v2";
export const ROLLBACK_WINDOW_LINE =
  "rollback-window: 目标文件被 pi 打开后只能 append 或拒绝；需要长期回滚请用 --keep-source 或 --backup copy";

export function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const keys = Object.keys(value).sort(compareCodePoints);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function planChecksumInput(plan) {
  const mappings = (plan.mappings ?? [])
    .map((m) => ({ from: m.from, to: m.to, mode: m.mode }))
    .sort(
      (a, b) =>
        compareCodePoints(a.from, b.from) ||
        compareCodePoints(a.to, b.to) ||
        compareCodePoints(a.mode, b.mode),
    );
  const items = [...(plan.items ?? [])]
    .sort((a, b) => compareCodePoints(String(a.sourcePath), String(b.sourcePath)))
    .map((item) => ({
      sessionId: item.sessionId ?? null,
      sourcePath: item.sourcePath ?? null,
      targetPath: item.targetPath ?? null,
      status: item.status ?? null,
      sourceSize: item.sourceSize ?? 0,
      sourceMtimeMs: item.sourceMtimeMs ?? 0,
      hashes: {
        sourceSha256: item.hashes?.sourceSha256 ?? null,
        nonHeaderSha256: item.hashes?.nonHeaderSha256 ?? null,
      },
      // Values apply actually writes/uses must be covered by the checksum too.
      header: {
        cwd: { from: item.header?.cwd?.from ?? null, to: item.header?.cwd?.to ?? null },
        parentSession: {
          from: item.header?.parentSession?.from ?? null,
          to: item.header?.parentSession?.to ?? null,
        },
      },
      parentRef: item.parentRef ?? null,
      companionDir: item.companionDir
        ? {
            from: item.companionDir.from ?? null,
            to: item.companionDir.to ?? null,
            paired: Boolean(item.companionDir.paired),
            manifest: [...(item.companionDir.manifest ?? [])]
              .sort((a, b) => compareCodePoints(String(a.relativePath), String(b.relativePath)))
              .map((entry) => ({
                relativePath: entry.relativePath ?? null,
                kind: entry.kind ?? null,
                symlink: Boolean(entry.symlink),
                size: entry.size ?? 0,
                sha256: entry.sha256 ?? null,
              })),
          }
        : null,
      nestedSessions: [...(item.nestedSessions ?? [])]
        .sort((a, b) => compareCodePoints(String(a.relativePath ?? a.path), String(b.relativePath ?? b.path)))
        .map((nested) => ({
          path: nested.path ?? null,
          relativePath: nested.relativePath ?? null,
          sessionId: nested.sessionId ?? null,
          cwd: { from: nested.cwd?.from ?? null, to: nested.cwd?.to ?? null },
          parentSession: {
            from: nested.parentSession?.from ?? null,
            to: nested.parentSession?.to ?? null,
          },
          parentRef: nested.parentRef ?? null,
          hashes: {
            sourceSha256: nested.hashes?.sourceSha256 ?? null,
            nonHeaderSha256: nested.hashes?.nonHeaderSha256 ?? null,
          },
        })),
    }));
  const blockingConflictClasses = new Set([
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
  const blockingConflicts = (plan.conflicts ?? [])
    .filter((c) => c && !c.advisory && (c.blocking === true || blockingConflictClasses.has(c.class)))
    .map((c) => ({
      class: c.class ?? null,
      sessionId: c.sessionId ?? null,
      path: c.path ?? null,
      targetPath: c.targetPath ?? null,
      detail: c.detail ?? null,
    }))
    .sort(
      (a, b) =>
        compareCodePoints(String(a.class), String(b.class)) ||
        compareCodePoints(String(a.path), String(b.path)) ||
        compareCodePoints(String(a.sessionId), String(b.sessionId)) ||
        compareCodePoints(String(a.detail), String(b.detail)),
    );
  const input = {
    schema: plan.schema ?? PLAN_SCHEMA,
    mode: plan.mode ?? "move",
    agentDir: plan.agentDir ?? null,
    sessionsDir: plan.sessionsDir ?? null,
    mappings,
    items,
    blockingConflicts,
    artifactsByBucket: [...(plan.artifactsByBucket ?? [])]
      .sort((a, b) => compareCodePoints(String(a.bucket), String(b.bucket)))
      .map((entry) => ({
        bucket: entry.bucket ?? null,
        fullyMigrated: Boolean(entry.fullyMigrated),
        targetBucket: entry.targetBucket ?? null,
        sourceArtifacts: entry.sourceArtifacts ?? null,
        targetArtifacts: entry.targetArtifacts ?? null,
        manifest: [...(entry.manifest ?? [])]
          .sort((a, b) => compareCodePoints(String(a.relativePath), String(b.relativePath)))
          .map((f) => ({
            relativePath: f.relativePath ?? null,
            symlink: Boolean(f.symlink),
            size: f.size ?? 0,
            sha256: f.sha256 ?? null,
          })),
      })),
    targetBucketSnapshots: [...(plan.targetBucketSnapshots ?? [])]
      .sort((a, b) => compareCodePoints(String(a.bucketPath), String(b.bucketPath)))
      .map((snap) => ({
        bucketPath: snap.bucketPath ?? null,
        exists: Boolean(snap.exists),
        entries: [...(snap.entries ?? [])]
          .sort((a, b) => compareCodePoints(String(a.relativePath), String(b.relativePath)))
          .map((e) => ({
            relativePath: e.relativePath ?? null,
            type: e.type ?? null,
            size: e.size ?? 0,
            sha256: e.sha256 ?? null,
            symlinkTarget: e.symlinkTarget ?? null,
          })),
      })),
  };
  // Opt-in residual selection: only present on plans built with repair flags, so legacy
  // default plans keep their exact checksum input.
  const residualSelection = normalizeResidualSelection(plan.residualSelection);
  if (residualSelection) {
    input.residualSelection = {
      classes: [...residualSelection.classes].sort(compareCodePoints),
      ids: [...residualSelection.ids].sort(compareCodePoints),
      all: Boolean(residualSelection.all),
    };
  }
  const repairs = Array.isArray(plan.residualRepairs) ? plan.residualRepairs : [];
  if (repairs.length > 0) {
    input.residualRepairs = [...repairs]
      .sort((a, b) => compareCodePoints(String(a.residualId), String(b.residualId)))
      .map((repair) => {
        const mapped = {
          residualId: repair.residualId ?? null,
          class: repair.class ?? null,
          residualClass: repair.residualClass ?? null,
          sessionId: repair.sessionId ?? null,
          parentSessionPath: repair.parentSessionPath ?? null,
          sourceDir: repair.sourceDir ?? repair.companionDir?.from ?? null,
          targetDir: repair.targetDir ?? repair.companionDir?.to ?? null,
          companionManifest: [...(repair.companionDir?.manifest ?? repair.manifest ?? [])]
            .sort((a, b) => compareCodePoints(String(a.relativePath), String(b.relativePath)))
            .map((entry) => ({
              relativePath: entry.relativePath ?? null,
              kind: entry.kind ?? null,
              symlink: Boolean(entry.symlink),
              size: entry.size ?? 0,
              sha256: entry.sha256 ?? null,
            })),
          nestedSessions: [...(repair.nestedSessions ?? [])]
            .sort((a, b) => compareCodePoints(String(a.relativePath), String(b.relativePath)))
            .map((nested) => ({
              relativePath: nested.relativePath ?? null,
              sessionId: nested.sessionId ?? null,
              cwd: { from: nested.cwd?.from ?? null, to: nested.cwd?.to ?? null },
              parentSession: { from: nested.parentSession?.from ?? null, to: nested.parentSession?.to ?? null },
              parentRef: nested.parentRef ?? null,
              rewriteEligible: Boolean(nested.rewriteEligible),
              hashes: {
                sourceSha256: nested.hashes?.sourceSha256 ?? null,
                nonHeaderSha256: nested.hashes?.nonHeaderSha256 ?? null,
              },
            })),
        };
        if (repair.inplace || repair.class === "nested-inplace-rewrite") {
          mapped.inplace = Boolean(repair.inplace);
          mapped.sourceDir = null;
          mapped.targetDir = null;
          mapped.sourcePath = repair.sourcePath ?? repair.targetPath ?? null;
          mapped.targetPath = repair.targetPath ?? repair.sourcePath ?? null;
          mapped.sourceSize = repair.sourceSize ?? null;
          mapped.sourceMtimeMs = repair.sourceMtimeMs ?? null;
          mapped.header = {
            cwd: { from: repair.header?.cwd?.from ?? null, to: repair.header?.cwd?.to ?? null },
            parentSession: {
              from: repair.header?.parentSession?.from ?? null,
              to: repair.header?.parentSession?.to ?? null,
            },
          };
          mapped.hashes = {
            sourceSha256: repair.hashes?.sourceSha256 ?? null,
            nonHeaderSha256: repair.hashes?.nonHeaderSha256 ?? null,
          };
        }
        return mapped;
      });
  }
  return input;
}

export function computePlanChecksum(plan) {
  const input = planChecksumInput(plan);
  const hex = createHash("sha256").update(canonicalJson(input)).digest("hex");
  return `sha256:${hex}`;
}

export function verifyPlanChecksum(plan) {
  return plan && typeof plan.planChecksum === "string" && plan.planChecksum === computePlanChecksum(plan);
}

function oldCwdForMapping(mapping, newCwd) {
  const resolved = resolvePath(newCwd);
  if (pathsEqual(resolved, mapping.to)) return mapping.from;
  if (mapping.mode === "subtree" && isPathWithin(mapping.to, resolved)) {
    const rel = relative(mapping.to, resolved);
    return resolvePath(join(mapping.from, rel));
  }
  return null;
}

function detectTargetProjectSessionDir(newCwd, cache) {
  const resolvedCwd = resolvePath(newCwd);
  if (cache.has(resolvedCwd)) return cache.get(resolvedCwd);
  const settingsPath = join(resolvedCwd, ".pi", "settings.json");
  let found = null;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.sessionDir === "string" &&
      parsed.sessionDir.trim()
    ) {
      const sessionDir = parsed.sessionDir.trim();
      found = {
        settingsPath,
        newCwd: resolvedCwd,
        sessionDir,
        resolvedSessionDir: resolvePath(sessionDir, resolvedCwd),
      };
    }
  } catch {
    // Missing/unreadable/invalid JSON settings are advisory-only and must not crash.
    found = null;
  }
  cache.set(resolvedCwd, found);
  return found;
}

function scanTailLines(filePath, startOffset) {
  // Count malformed non-empty lines after the header and detect a torn tail.
  let malformed = 0;
  let tornTail = false;
  let hasTailBytes = false;
  try {
    const stats = statSync(filePath);
    if (startOffset >= stats.size) return { malformed: 0, tornTail: false, hasTailBytes: false };
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      const decoder = new StringDecoder("utf8");
      let pending = "";
      let pos = startOffset;
      while (pos < stats.size) {
        const toRead = Math.min(buf.length, stats.size - pos);
        const bytesRead = readSync(fd, buf, 0, toRead, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        const text = pending + decoder.write(buf.subarray(0, bytesRead));
        const lines = text.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          hasTailBytes = true;
          if (!line.trim()) continue;
          try {
            JSON.parse(line);
          } catch {
            malformed += 1;
          }
        }
      }
      pending += decoder.end();
      if (pending.length > 0) {
        hasTailBytes = true;
        if (pending.trim()) {
          try {
            JSON.parse(pending);
          } catch {
            malformed += 1;
            tornTail = true;
          }
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // ignore unreadable tail; hashes will already surface it
  }
  return { malformed, tornTail, hasTailBytes };
}

function hashFileSha256(filePath) {
  try {
    return hashRanges(filePath, [{ start: 0, end: null }]);
  } catch {
    return null;
  }
}

export function buildPlan({ inventory, mappings, options = {} }) {
  const sessionsDir = inventory.sessionsDir;
  const agentDir = options.agentDir ?? null;
  const recordByPath = new Map(inventory.sessions.map((r) => [r.path, r]));
  const conflicts = [];
  const items = [];
  const targetBucketsUsed = new Map(); // targetBucketPath -> newCwd
  const bucketCollisionReported = new Set();
  const bucketMergeAdvisoryReported = new Set();
  const bucketMergeDuplicateReported = new Set();
  const freshWindow = options.freshWindow ?? 120;

  const addConflict = (entry) => conflicts.push(entry);

  // ---- Pass A: classify top-level session files ----
  for (const rec of inventory.sessions) {
    const item = {
      sessionId: rec.sessionId,
      status: "skip-unmapped",
      moveMapSource: null,
      sourcePath: rec.path,
      targetPath: null,
      header: { cwd: { from: rec.headerCwd, to: rec.headerCwd }, parentSession: { from: rec.parentSession, to: rec.parentSession } },
      parentRef: null,
      companionDir: null,
      nestedSessions: [],
      sourceSize: rec.sourceSize ?? 0,
      sourceMtimeMs: rec.sourceMtimeMs ?? 0,
      hashes: { sourceSha256: null, nonHeaderSha256: null, plannedTargetSha256: null },
      warnings: [],
      _rec: rec,
      _expectedOldPath: null,
      _newCwd: rec.headerCwd ?? null,
    };
    items.push(item);

    if (rec.headerStatus === "empty-file") {
      item.status = "empty-file";
      item.warnings.push("empty-file");
      addConflict({ class: "empty-file", sessionId: null, path: rec.path, detail: "0-byte session file skipped" });
      continue;
    }
    if (rec.headerStatus === "header-scan-limit") {
      item.status = "skip-unparsed";
      item.warnings.push("header-scan-limit");
      addConflict({ class: "header-scan-limit", path: rec.path, detail: "header search exceeded 1 MiB scan limit" });
      continue;
    }
    if (rec.headerStatus !== "header") {
      item.status = "skip-unparsed";
      item.warnings.push("unparsable-header");
      addConflict({ class: "unparsable-header", path: rec.path, detail: "first parseable entry is not a valid session header" });
      continue;
    }
    if (rec.keyAmbiguous) {
      item.status = "conflict-header-key-ambiguous";
      item.warnings.push("header-key-ambiguous");
      addConflict({
        class: "header-key-ambiguous",
        sessionId: rec.sessionId,
        path: rec.path,
        detail: `ambiguous top-level header key(s): ${rec.ambiguousKeys.join(", ")}`,
      });
      continue;
    }
    if (rec.missingHeaderCwd) {
      item.status = "conflict-missing-header-cwd";
      item.warnings.push("missing-header-cwd");
      addConflict({
        class: "missing-header-cwd",
        sessionId: rec.sessionId,
        path: rec.path,
        detail: "valid session header has no top-level string cwd",
      });
      continue;
    }

    const cwd = rec.headerCwd;
    const mapping = findMapping(mappings, cwd);
    if (mapping) {
      const newCwd = applyMapping(mapping, cwd);
      const targetBucket = encodeBucketName(newCwd);
      const fileName = rec.fileName;
      const targetPath = join(sessionsDir, targetBucket, fileName);
      item._newCwd = newCwd;
      item.header.cwd = { from: cwd, to: newCwd };
      const sameCwd = pathsEqual(resolvePath(cwd), resolvePath(newCwd));
      const atTarget = rec.bucket === targetBucket;
      if (sameCwd && atTarget) {
        item.status = "already-migrated";
        item.sourcePath = rec.path;
        item.targetPath = rec.path;
        const oldCwd = oldCwdForMapping(mapping, newCwd);
        item._expectedOldPath = oldCwd ? join(sessionsDir, encodeBucketName(oldCwd), fileName) : null;
        const oldExists = item._expectedOldPath && inventory.allPaths.has(item._expectedOldPath);
        item.moveMapSource = oldExists ? "mapping-derived" : "scanned-target";
      } else {
        item.status = "move";
        item.moveMapSource = "mapping-derived";
        item.targetPath = targetPath;
      }
    } else {
      const reverse = reverseMap(mappings, cwd);
      if (reverse) {
        const targetBucket = encodeBucketName(cwd);
        const atTarget = rec.bucket === targetBucket;
        item._newCwd = cwd;
        item.header.cwd = { from: cwd, to: cwd };
        const expectedOldPath = join(sessionsDir, encodeBucketName(reverse.oldCwd), rec.fileName);
        item._expectedOldPath = expectedOldPath;
        if (atTarget) {
          item.status = "already-migrated";
          item.sourcePath = rec.path;
          item.targetPath = rec.path;
          const oldExists = inventory.allPaths.has(expectedOldPath);
          item.moveMapSource = oldExists ? "mapping-derived" : "scanned-target";
        } else {
          item.status = "move";
          item.moveMapSource = "mapping-derived";
          item.targetPath = join(sessionsDir, targetBucket, rec.fileName);
        }
      } else {
        item.status = "skip-unmapped";
        item.warnings.push("header-cwd-unmapped");
        continue;
      }
    }

    // Warnings independent of rewrite
    if (!rec.bucketMatchesCwd) item.warnings.push("bucket-mismatch");
    if (rec.hasTrailingNewline === false) item.warnings.push("no-trailing-newline");
    if (rec.version !== null && rec.version < CURRENT_SESSION_VERSION_BASELINE) {
      item.warnings.push("old-version-header");
    }
    if (rec.hasCompanion) item.warnings.push("has-companion-dir");
  }

  // Custom session dir files are always skipped in MVP-0 (only reported).
  if (inventory.customSessionDir) {
    for (const f of inventory.customSessionDir.files ?? []) {
      const item = {
        sessionId: f.sessionId,
        status: "skip-custom-session-dir",
        moveMapSource: null,
        sourcePath: f.path,
        targetPath: null,
        header: { cwd: { from: f.headerCwd, to: f.headerCwd }, parentSession: { from: f.parentSession, to: f.parentSession } },
        parentRef: null,
        companionDir: null,
        nestedSessions: [],
        sourceSize: f.sourceSize ?? 0,
        sourceMtimeMs: f.sourceMtimeMs ?? 0,
        hashes: { sourceSha256: null, nonHeaderSha256: null, plannedTargetSha256: null },
        warnings: ["custom-session-dir"],
        _rec: f,
        _expectedOldPath: null,
        _newCwd: f.headerCwd ?? null,
      };
      items.push(item);
      addConflict({
        class: "custom-session-dir",
        sessionId: f.sessionId ?? null,
        path: f.path,
        detail: "file lives in custom session dir; skipped by default",
      });
    }
  }

  const itemBySourcePath = new Map(items.map((it) => [it.sourcePath, it]));

  // ---- E2: already-migrated target resolution (mapping-inferable old->new) ----
  // If a target file exists (same name / same bucket as a mapping target) but its
  // header cannot confirm the new cwd (unparsable, missing cwd, other cwd), the
  // reverse old->new mapping cannot be trusted for parentSession rewrites: report
  // `already-migrated-unresolved-parent` and leave it out of moveMap.
  const unresolvedTargets = new Set();
  const reportUnresolvedTarget = (rec, expectedOldPath, expectedNewCwd, reason) => {
    if (unresolvedTargets.has(rec.path)) return;
    unresolvedTargets.add(rec.path);
    addConflict({
      class: "already-migrated-unresolved-parent",
      sessionId: rec.sessionId ?? null,
      path: rec.path,
      expectedOldPath,
      expectedNewCwd,
      detail: `target file exists (${rec.path}) but header cannot confirm expected new cwd: ${reason}; not adding ${expectedOldPath} -> ${rec.path} to moveMap (children keep their original parentSession)`,
    });
    const item = itemBySourcePath.get(rec.path);
    if (item) {
      item.warnings.push("already-migrated-unresolved-parent");
      if (
        item.status === "move" &&
        item.targetPath &&
        pathsEqual(resolvePath(item.targetPath), resolvePath(item.sourcePath))
      ) {
        item.status = "conflict-already-migrated-unresolved-parent";
        item.warnings.push("target-equals-source");
        addConflict({
          class: "target-equals-source",
          sessionId: rec.sessionId ?? null,
          path: item.sourcePath,
          detail:
            "file is already in the target bucket but its header cwd still needs rewrite (targetPath equals sourcePath); in-place header rewrite is not supported in MVP-1; refusing to treat this as nothing-to-do",
          blocking: true,
        });
      }
    }
  };
  for (const mapping of mappings) {
    const exactTargetBucket = encodeBucketName(mapping.to);
    for (const rec of inventory.sessions) {
      let expectedNewCwd = null;
      if (rec.bucket === exactTargetBucket) {
        expectedNewCwd = resolvePath(mapping.to);
      } else if (
        mapping.mode === "subtree" &&
        rec.headerStatus === "header" &&
        typeof rec.headerCwd === "string" &&
        !rec.keyAmbiguous &&
        !rec.missingHeaderCwd &&
        isPathWithin(mapping.to, resolvePath(rec.headerCwd))
      ) {
        expectedNewCwd = resolvePath(rec.headerCwd);
      }
      if (!expectedNewCwd) continue;
      const oldCwd = oldCwdForMapping(mapping, expectedNewCwd);
      if (!oldCwd) continue;
      const expectedOldPath = join(sessionsDir, encodeBucketName(oldCwd), rec.fileName);
      if (pathsEqual(expectedOldPath, rec.path)) continue;
      if (inventory.allPaths.has(expectedOldPath) || existsSync(expectedOldPath)) continue;
      let reason = null;
      if (rec.headerStatus !== "header") reason = `unparsable-header (${rec.headerStatus})`;
      else if (rec.keyAmbiguous) reason = "header-key-ambiguous";
      else if (rec.missingHeaderCwd) reason = "missing-header-cwd";
      else if (
        typeof rec.headerCwd !== "string" ||
        !pathsEqual(resolvePath(rec.headerCwd), resolvePath(expectedNewCwd))
      ) {
        reason = `non-new header cwd (${rec.headerCwd})`;
      }
      if (!reason) continue;
      reportUnresolvedTarget(rec, expectedOldPath, expectedNewCwd, reason);
    }
  }

  // ---- P2 advisories: cwd symlink (realpath != lexical) + target project sessionDir ----
  const projectSessionDirCache = new Map();
  const projectSessionDirReported = new Set();
  for (const item of items) {
    const rec = item._rec;
    if (!rec) continue;
    const cwdCandidates = new Set();
    if (rec.headerStatus === "header" && typeof rec.headerCwd === "string") {
      cwdCandidates.add(resolvePath(rec.headerCwd));
    }
    if ((item.status === "move" || item.status === "already-migrated") && item.header.cwd.to) {
      cwdCandidates.add(resolvePath(item.header.cwd.to));
    }
    for (const cwd of cwdCandidates) {
      if (realpathDiffersFromLexical(cwd)) {
        item.warnings.push(`cwd-realpath-differs:${cwd}`);
      }
    }
    if (item.status === "move" && item._newCwd) {
      const found = detectTargetProjectSessionDir(item._newCwd, projectSessionDirCache);
      if (found) {
        item.warnings.push("target-has-project-sessiondir");
        if (!projectSessionDirReported.has(found.settingsPath)) {
          projectSessionDirReported.add(found.settingsPath);
          addConflict({
            class: "target-has-project-sessiondir",
            sessionId: item.sessionId ?? null,
            path: found.settingsPath,
            advisory: true,
            detail: `advisory (MVP-0, report only; non-blocking): target project ${found.newCwd} .pi/settings.json sets sessionDir="${found.sessionDir}" (resolved ${found.resolvedSessionDir}); migrating into the default bucket would not be found by pi (Phase 2 will block)`,
          });
        }
      }
    }
  }

  // ---- Pass C0: source hashes + drift basis (needed by target idempotency) ----
  for (const item of items) {
    if (item.status !== "move" && item.status !== "already-migrated") continue;
    let analysis;
    try {
      analysis = analyzeHeaderFileWithHashes(item.sourcePath, {});
    } catch (error) {
      item.warnings.push(`hash-error:${error.message}`);
      continue;
    }
    if (analysis.hashes) {
      item.hashes.sourceSha256 = analysis.hashes.sourceSha256;
      item.hashes.nonHeaderSha256 = analysis.hashes.nonHeaderSha256;
      item.hashes.plannedTargetSha256 = analysis.hashes.sourceSha256;
    }
    const tail = scanTailLines(item.sourcePath, analysis.terminatorEnd ?? 0);
    if (tail.malformed > 0) item.warnings.push(`malformed-line:${tail.malformed}`);
    if (tail.tornTail) item.warnings.push("torn-tail");
    item.sourceSize = analysis.sourceSize ?? item.sourceSize;
    item.sourceMtimeMs = analysis.sourceMtimeMs ?? item.sourceMtimeMs;
  }

  // ---- Pass D: target collision checks ----
  for (const item of items) {
    if (item.status !== "move") continue;
    const targetPath = item.targetPath;
    if (!targetPath) continue;
    if (pathsEqual(resolvePath(targetPath), resolvePath(item.sourcePath))) {
      item.status = "conflict-target-equals-source";
      item.warnings.push("target-equals-source");
      addConflict({
        class: "target-equals-source",
        sessionId: item.sessionId,
        path: item.sourcePath,
        detail:
          "move targetPath equals sourcePath (bucket encoding collision or file already in target bucket with old header cwd); in-place header rewrite is not supported in MVP-1; refusing to treat this as nothing-to-do",
        blocking: true,
      });
      continue;
    }
    const targetExists = existsSync(targetPath);
    if (targetExists) {
      const targetRec = recordByPath.get(targetPath);
      let idempotent = false;
      if (targetRec && targetRec.sessionId === item.sessionId && targetRec.headerCwd && pathsEqual(resolvePath(targetRec.headerCwd), resolvePath(item._newCwd))) {
        try {
          const targetAnalysis = analyzeHeaderFileWithHashes(targetPath, {});
          if (targetAnalysis.hashes && targetAnalysis.hashes.nonHeaderSha256 === item.hashes.nonHeaderSha256) {
            idempotent = true;
          }
        } catch {
          idempotent = false;
        }
      }
      if (idempotent) {
        // Old source still exists alongside an identical target. Silently keeping both would
        // leave duplicate sessionIds (verify V4 red), so report an explicit blocking conflict.
        item.status = "conflict-old-source-and-target-exist";
        item.warnings.push("old-source-and-target-exist");
        addConflict({
          class: "old-source-and-target-exist",
          sessionId: item.sessionId,
          path: item.sourcePath,
          targetPath,
          detail:
            "old source still exists alongside an identical target; refusing to leave duplicate sessionId (verify V4 would fail); remove the old source manually or reconcile before apply",
          blocking: true,
        });
      } else {
        item.status = "conflict-target-exists";
        item.warnings.push("target-exists-session-id");
        addConflict({
          class: "target-exists-session-id",
          sessionId: item.sessionId,
          path: targetPath,
          detail: `target file already exists (${targetRec ? `sessionId=${targetRec.sessionId}` : "non-session or unparsed"}); refusing to overwrite`,
        });
      }
    }
    // Bucket name byte-length limit (ENAMETOOLONG #9836)
    const targetBucketName = basename(dirname(targetPath));
    if (Buffer.byteLength(targetBucketName, "utf8") > 255) {
      item.warnings.push("target-bucket-name-too-long");
      addConflict({
        class: "target-bucket-name-too-long",
        sessionId: item.sessionId,
        path: targetPath,
        detail: `encoded bucket name exceeds 255 bytes (${Buffer.byteLength(targetBucketName, "utf8")})`,
      });
    }
    // Bucket collision: target bucket already hosts other cwds
    const targetBucketDir = dirname(targetPath);
    const collisionKey = targetBucketDir;
    const existingBucket = inventory.buckets.find((b) => b.path === targetBucketDir);
    // Also detect two mappings whose distinct target cwds share one encoded bucket name
    // (e.g. /a/b and /a-b) even when that bucket does not exist on disk yet.
    const previousNewCwd = targetBucketsUsed.get(targetBucketDir);
    if (
      previousNewCwd !== undefined &&
      !pathsEqual(resolvePath(previousNewCwd), resolvePath(item._newCwd)) &&
      !bucketCollisionReported.has(collisionKey) &&
      !options.allowBucketCollision
    ) {
      bucketCollisionReported.add(collisionKey);
      addConflict({
        class: "target-bucket-other-cwd",
        sessionId: item.sessionId,
        path: targetBucketDir,
        detail: `multiple target cwds encode to the same bucket name: ${previousNewCwd} and ${item._newCwd}; pass --allow-bucket-collision to accept`,
      });
    } else if (previousNewCwd === undefined) {
      targetBucketsUsed.set(targetBucketDir, item._newCwd);
    }
    if (existingBucket && !bucketCollisionReported.has(collisionKey) && !options.allowBucketCollision) {
      const otherCwds = existingBucket.files
        .filter((f) => f.headerStatus === "header" && f.headerCwd && !pathsEqual(resolvePath(f.headerCwd), resolvePath(item._newCwd)))
        .map((f) => resolvePath(f.headerCwd));
      // Encoding collision detection: target bucket name equals encode(newCwd) by construction.
      // If sessions in that bucket have header cwd != newCwd they share the bucket due to encoding collision/mix.
      if (otherCwds.length > 0) {
        bucketCollisionReported.add(collisionKey);
        addConflict({
          class: "target-bucket-other-cwd",
          sessionId: item.sessionId,
          path: targetBucketDir,
          detail: `target bucket already contains sessions with other cwd(s): ${[...new Set(otherCwds)].join(", ")}; merged bucket makes /resume Current scope list foreign cwd sessions (list() has no header cwd filter); pass --allow-bucket-collision to accept`,
        });
      }
    }
    // Rename/merge case: target bucket already hosts sessions whose header cwd is the new cwd.
    // Merging is allowed, but report a non-blocking advisory with count/examples; duplicate
    // sessionId stays blocking (verify V4 would fail after moving).
    if (existingBucket) {
      const sameNewCwdSessions = existingBucket.files.filter(
        (f) =>
          f.headerStatus === "header" &&
          f.headerCwd &&
          pathsEqual(resolvePath(f.headerCwd), resolvePath(item._newCwd)),
      );
      if (sameNewCwdSessions.length > 0) {
        const duplicateSessions = sameNewCwdSessions.filter(
          (f) => f.sessionId && item.sessionId && f.sessionId === item.sessionId,
        );
        if (duplicateSessions.length > 0) {
          const dupKey = `${targetBucketDir}:${item.sessionId}`;
          if (!bucketMergeDuplicateReported.has(dupKey)) {
            bucketMergeDuplicateReported.add(dupKey);
            addConflict({
              class: "target-bucket-duplicate-session-id",
              sessionId: item.sessionId,
              path: targetBucketDir,
              blocking: true,
              detail: `target bucket already contains sessionId ${item.sessionId} (${duplicateSessions
                .map((f) => f.path)
                .join(", ")}); merging would create duplicate sessionId (verify V4 remains blocking)`,
            });
          }
        }
        if (!bucketMergeAdvisoryReported.has(targetBucketDir)) {
          bucketMergeAdvisoryReported.add(targetBucketDir);
          const examples = sameNewCwdSessions.slice(0, 3).map((f) => f.path);
          addConflict({
            class: "target-bucket-has-new-cwd-sessions",
            sessionId: item.sessionId,
            path: targetBucketDir,
            advisory: true,
            count: sameNewCwdSessions.length,
            examples,
            detail: `advisory (non-blocking): target bucket already has ${sameNewCwdSessions.length} session(s) with header cwd=${item._newCwd} (e.g. ${examples.join(", ")}); merging is allowed, duplicate sessionId remains blocking (V4)`,
          });
        }
      }
    }
  }

  // ---- Pass D2: two move items targeting the same path collide ----
  const moveTargetGroups = new Map();
  for (const item of items) {
    if (item.status !== "move" || !item.targetPath) continue;
    const key = resolvePath(item.targetPath);
    const list = moveTargetGroups.get(key) ?? [];
    list.push(item);
    moveTargetGroups.set(key, list);
  }
  for (const [targetKey, group] of moveTargetGroups) {
    if (group.length <= 1) continue;
    for (const item of group) {
      item.status = "conflict-move-target-collision";
      item.warnings.push("move-target-collision");
    }
    addConflict({
      class: "move-target-collision",
      path: targetKey,
      sessionIds: group.map((it) => it.sessionId ?? null),
      sourcePaths: group.map((it) => it.sourcePath),
      detail: `${group.length} move items share the same targetPath ${targetKey}; refusing to let apply fail mid-transaction`,
      blocking: true,
    });
  }

  // ---- Pass B: moveMap from all move / already-migrated items ----
  const moveMap = new Map();
  const oldPathAbsent = (oldPath) => Boolean(oldPath) && !inventory.allPaths.has(oldPath) && !existsSync(oldPath);
  for (const item of items) {
    if (item.status === "move") {
      moveMap.set(canonPath(item.sourcePath), item.targetPath);
      if (item._expectedOldPath && oldPathAbsent(item._expectedOldPath)) {
        moveMap.set(canonPath(item._expectedOldPath), item.targetPath);
      }
    } else if (item.status === "already-migrated") {
      // Only infer old -> target when the old source path is truly absent (both inventory
      // and disk agree); otherwise a child pointing at the old path would be rewritten to
      // an unrelated/duplicated file.
      if (item._expectedOldPath && oldPathAbsent(item._expectedOldPath)) {
        moveMap.set(canonPath(item._expectedOldPath), item.targetPath);
      }
      moveMap.set(canonPath(item.sourcePath), item.targetPath);
    }
  }
  // Nested sessions inside companion dirs follow their parent: include old nested
  // path -> target nested path so nested->nested parentSession refs resolve too.
  // For already-migrated items there is no source-path move; the old nested path is
  // inferred from _expectedOldPath's companion dir (P2).
  for (const item of items) {
    if (item.status !== "move" && item.status !== "already-migrated") continue;
    const rec = item._rec;
    if (!rec || !item.targetPath) continue;
    const targetCompanionDir = join(
      dirname(item.targetPath),
      rec.stem ?? basename(item.targetPath).replace(/\.jsonl$/, ""),
    );
    let oldCompanionDir = null;
    if (item.status === "move") {
      oldCompanionDir = rec.companionDir ?? null;
    } else if (item._expectedOldPath) {
      const oldStem = basename(item._expectedOldPath).replace(/\.jsonl$/, "");
      oldCompanionDir = join(dirname(item._expectedOldPath), oldStem);
    }
    for (const nested of rec.nestedSessions ?? []) {
      if (!nested.path || !nested.relativePath) continue;
      const targetNestedPath = join(targetCompanionDir, nested.relativePath);
      moveMap.set(canonPath(nested.path), targetNestedPath);
      if (item.status === "already-migrated" && oldCompanionDir) {
        const oldNestedPath = join(oldCompanionDir, nested.relativePath);
        if (
          !pathsEqual(resolvePath(oldNestedPath), resolvePath(nested.path)) &&
          !inventory.allPaths.has(oldNestedPath) &&
          !existsSync(oldNestedPath)
        ) {
          moveMap.set(canonPath(oldNestedPath), targetNestedPath);
        }
      }
    }
  }

  const classifyParent = (parentSession) => {
    if (typeof parentSession !== "string" || !parentSession) return { ref: null, to: parentSession };
    const key = canonPath(parentSession);
    if (moveMap.has(key)) return { ref: "parent-moved", to: moveMap.get(key) };
    if (moveMap.has(resolvePath(parentSession))) return { ref: "parent-moved", to: moveMap.get(resolvePath(parentSession)) };
    const resolvedParent = resolvePath(parentSession);
    const dirResolved = resolvePath(sessionsDir);
    const within = isPathWithin(dirResolved, resolvedParent) || isPathWithin(canonPath(sessionsDir), canonPath(parentSession));
    if (!within) return { ref: "parent-outside-root", to: parentSession };
    if (existsSync(parentSession)) return { ref: "parent-stays", to: parentSession };
    return { ref: "parent-dangling", to: parentSession };
  };

  const parentRefs = {
    "parent-moved": 0,
    "parent-stays": 0,
    "parent-dangling": 0,
    "parent-outside-root": 0,
    childrenLosingParent: [],
  };

  // Nested header conflicts are reported alongside top-level conflict classes.
  const nestedConflictSeen = new Set();
  for (const item of items) {
    const rec = item._rec;
    if (!rec || !rec.nestedSessions?.length) continue;
    for (const nested of rec.nestedSessions) {
      const hierarchy = `nested session under ${item.sourcePath} (relativePath=${nested.relativePath ?? "?"})`;
      if (nested.keyAmbiguous) {
        const key = `ambiguous:${nested.path}`;
        if (!nestedConflictSeen.has(key)) {
          nestedConflictSeen.add(key);
          addConflict({
            class: "header-key-ambiguous",
            sessionId: nested.sessionId ?? null,
            path: nested.path,
            parentSessionPath: item.sourcePath,
            relativePath: nested.relativePath ?? null,
            nested: true,
            detail: `${hierarchy}: ambiguous top-level header key(s): ${(nested.ambiguousKeys ?? []).join(", ")}`,
          });
        }
      }
      if (nested.missingHeaderCwd) {
        const key = `missing:${nested.path}`;
        if (!nestedConflictSeen.has(key)) {
          nestedConflictSeen.add(key);
          addConflict({
            class: "missing-header-cwd",
            sessionId: nested.sessionId ?? null,
            path: nested.path,
            parentSessionPath: item.sourcePath,
            relativePath: nested.relativePath ?? null,
            nested: true,
            detail: `${hierarchy}: valid session header has no top-level string cwd`,
          });
        }
      }
    }
  }

  for (const item of items) {
    const rec = item._rec;
    if (item.status === "skip-custom-session-dir") continue;
    if (rec && rec.parentSession) {
      const cls = classifyParent(rec.parentSession);
      item.parentRef = cls.ref;
      const rewriteParent = (item.status === "move" || item.status === "already-migrated") && cls.ref === "parent-moved";
      item.header.parentSession = { from: rec.parentSession, to: rewriteParent ? cls.to : rec.parentSession };
      if (cls.ref) parentRefs[cls.ref] += 1;
    }
    if (rec && (item.status === "move" || item.status === "already-migrated")) {
      // nested sessions
      for (const nested of rec.nestedSessions ?? []) {
        const nestedRec = nested;
        let nestedTo = nestedRec.headerCwd ?? null;
        if (nestedRec.headerCwd && !nestedRec.keyAmbiguous && !nestedRec.missingHeaderCwd) {
          const nm = findMapping(mappings, nestedRec.headerCwd);
          if (nm) nestedTo = applyMapping(nm, nestedRec.headerCwd);
        }
        let nestedParentTo = nestedRec.parentSession ?? null;
        let nestedParentRef = null;
        if (nestedRec.parentSession) {
          const cls = classifyParent(nestedRec.parentSession);
          nestedParentRef = cls.ref;
          nestedParentTo = cls.to;
        }
        let nestedHashes = null;
        if (!nestedRec.keyAmbiguous && !nestedRec.missingHeaderCwd) {
          try {
            const nestedAnalysis = analyzeHeaderFileWithHashes(nestedRec.path, {});
            if (nestedAnalysis.hashes) {
              nestedHashes = {
                sourceSha256: nestedAnalysis.hashes.sourceSha256,
                nonHeaderSha256: nestedAnalysis.hashes.nonHeaderSha256,
              };
            }
          } catch {
            nestedHashes = null;
          }
        }
        item.nestedSessions.push({
          path: nestedRec.path,
          relativePath: nestedRec.relativePath ?? null,
          isSessionHeader: true,
          sessionId: nestedRec.sessionId,
          cwd: { from: nestedRec.headerCwd ?? null, to: nestedTo },
          parentSession: { from: nestedRec.parentSession ?? null, to: nestedParentTo },
          parentRef: nestedParentRef,
          keyAmbiguous: Boolean(nestedRec.keyAmbiguous),
          missingHeaderCwd: Boolean(nestedRec.missingHeaderCwd),
          hashes: nestedHashes,
        });
      }
      // companion dir
      if (rec.hasCompanion && rec.companionDir) {
        const nestedRelSet = new Set((rec.nestedSessions ?? []).map((n) => n.relativePath ?? "").filter(Boolean));
        const manifest = listFilesNoFollow(rec.companionDir).map((f) => {
          if (f.symlink) {
            return { relativePath: f.relativePath, kind: "symlink", symlink: true, size: 0, sha256: null };
          }
          const kind = nestedRelSet.has(f.relativePath)
            ? "nested-session"
            : f.relativePath.endsWith(".jsonl")
              ? "transcript"
              : "file";
          return {
            relativePath: f.relativePath,
            kind,
            symlink: false,
            size: f.size,
            sha256: hashFileSha256(f.path),
          };
        });
        manifest.sort((a, b) => compareCodePoints(a.relativePath, b.relativePath));
        if (item.status === "move") {
          const compTo = join(dirname(item.targetPath), rec.stem);
          item.companionDir = { from: rec.companionDir, to: compTo, paired: true, manifest };
          if (existsSync(compTo) && compTo !== rec.companionDir) {
            addConflict({
              class: "target-companion-exists",
              sessionId: item.sessionId,
              path: compTo,
              detail: `target companion dir already exists: ${compTo}`,
            });
          }
        } else {
          item.companionDir = { from: rec.companionDir, to: rec.companionDir, paired: true, manifest };
        }
      }
    }
  }

  // ---- Pass C1: rewrite plan hashes (after moveMap / parentRefs are fixed) ----
  for (const item of items) {
    if (item.status !== "move" && item.status !== "already-migrated") continue;
    const rewrite = {};
    if (item.status === "move") {
      if (item.header.cwd.from !== null && item.header.cwd.to !== null && !pathsEqual(resolvePath(item.header.cwd.from), resolvePath(item.header.cwd.to))) {
        rewrite.newCwd = item.header.cwd.to;
      }
      if (item.parentRef === "parent-moved" && item.header.parentSession.to !== item.header.parentSession.from) {
        rewrite.newParentSession = item.header.parentSession.to;
      }
    }
    let analysis;
    try {
      analysis = analyzeHeaderFileWithHashes(item.sourcePath, rewrite);
    } catch (error) {
      item.warnings.push(`hash-error:${error.message}`);
      continue;
    }
    if (analysis.hashes) {
      item.hashes = {
        ...item.hashes,
        ...analysis.hashes,
      };
    } else if (analysis.rewriteError) {
      item.warnings.push(`rewrite-error:${analysis.rewriteError}`);
    }
  }

  // ---- Pass E: orphan companions / artifacts / reverse edges ----
  for (const orphan of inventory.orphanCompanionDirs) {
    addConflict({
      class: "orphan-companion-dir",
      path: orphan.path,
      detail: `companion dir "${orphan.name}" in bucket "${orphan.bucket}" has no paired top-level .jsonl; not moved, report only`,
    });
  }

  let artifactsDirs = 0;
  const artifactsByBucket = [];
  for (const bucket of inventory.buckets) {
    if (!bucket.hasArtifacts) continue;
    const bucketMoveItems = items.filter((it) => it._rec && it._rec.bucket === bucket.name && (it.status === "move" || it.status === "already-migrated"));
    const targetBuckets = new Set(bucketMoveItems.map((it) => basename(dirname(it.targetPath))));
    const skippedInBucket = items.filter(
      (it) => it._rec && it._rec.bucket === bucket.name && it.status !== "move" && it.status !== "already-migrated",
    );
    const fullyMigrated =
      bucket.files.length > 0 &&
      skippedInBucket.length === 0 &&
      bucketMoveItems.length === bucket.files.length &&
      [...targetBuckets].length === 1 &&
      bucketMoveItems[0]?.status === "move";
    const sourceArtifacts = join(bucket.path, "subagent-artifacts");
    const targetBucketName = fullyMigrated ? [...targetBuckets][0] : null;
    const targetArtifacts = targetBucketName ? join(sessionsDir, targetBucketName, "subagent-artifacts") : null;
    let artifactsManifest = null;
    if (fullyMigrated) {
      artifactsDirs += 1;
      artifactsManifest = listFilesNoFollow(sourceArtifacts)
        .map((f) => ({
          relativePath: f.relativePath,
          symlink: f.symlink,
          size: f.size,
          sha256: f.symlink ? null : hashFileSha256(f.path),
        }))
        .sort((a, b) => compareCodePoints(a.relativePath, b.relativePath));
      if (existsSync(targetArtifacts)) {
        addConflict({
          class: "target-artifacts-exists",
          path: targetArtifacts,
          detail: "bucket-level subagent-artifacts target already exists; refusing to overwrite",
        });
      }
    }
    artifactsByBucket.push({
      bucket: bucket.name,
      fullyMigrated,
      targetBucket: targetBucketName,
      sourceArtifacts,
      targetArtifacts,
      manifest: artifactsManifest,
    });
    if (!fullyMigrated) {
      addConflict({
        class: "artifact-partial",
        path: join(bucket.path, "subagent-artifacts"),
        detail: `bucket "${bucket.name}" is not migrated as a whole; bucket-level subagent-artifacts stays in place (stale refs reported)`,
      });
    }
  }

  // Child-not-moved-parent-moved (R2): reverse edges over all top-level sessions
  for (const item of items) {
    if (!item._rec || !item._rec.parentSession) continue;
    if (item.status === "move" || item.status === "already-migrated") continue;
    const key = canonPath(item._rec.parentSession);
    if (moveMap.has(key)) {
      const entry = {
        sessionPath: item.sourcePath,
        sessionId: item.sessionId,
        parentSession: item._rec.parentSession,
        parentTargetPath: moveMap.get(key),
        reason: item.status,
      };
      parentRefs.childrenLosingParent.push(entry);
      addConflict({
        class: "child-not-moved-parent-moved",
        sessionId: item.sessionId,
        path: item.sourcePath,
        detail: `parent moves to ${entry.parentTargetPath} but child stays (${item.status}); child will silently become a root in /resume tree`,
      });
    }
  }
  parentRefs.childrenLosingParent.sort((a, b) => compareCodePoints(a.sessionPath, b.sessionPath));

  if (options.mode === "copy") {
    for (const item of items) {
      if (item.status === "move") item.warnings.push("copy-mode-duplicate-id");
    }
    addConflict({
      class: "copy-mode-duplicate-id",
      detail: "--mode copy leaves source and target with the same sessionId; /resume All will list duplicate ids; verify V4 exempts copy mode",
      requiresPlanConfirmation: true,
    });
  }

  // ---- Residual report + opt-in residualRepairs selection ----
  const residualSelection = normalizeResidualSelection(options.residualSelection);
  const includeResiduals = Boolean(options.includeResiduals) || residualSelection !== null;
  let residuals = [];
  let residualRepairs = [];
  if (includeResiduals) {
    residuals = classifyResiduals({ inventory, mappings, artifactsByBucket });
  }
  if (residualSelection) {
    const explicitRequest = residualSelection.classes.length > 0 || residualSelection.ids.length > 0;
    const matchedIds = new Set();
    const residualById = new Map(residuals.map((residual) => [residual.residualId, residual]));
    const queueRepair = (repairResidual) => {
      if (repairResidual.repairClass === "nested-inplace-rewrite") {
        if (repairResidual.blockedBy) return false;
        const repair = residualToRepair(repairResidual);
        if (!repair) return false;
        if (!residualRepairs.some((existing) => existing.residualId === repair.residualId)) {
          residualRepairs.push(repair);
        }
        matchedIds.add(repairResidual.residualId);
        return true;
      }
      if (repairResidual.class !== "orphan-companion-dir" || repairResidual.repairClass !== "orphan-companion-adopt") {
        return false;
      }
      if (repairResidual.blockedBy === "target-companion-exists") {
        addConflict({
          class: "target-companion-exists",
          sessionId: repairResidual.sessionId ?? null,
          path: repairResidual.candidateTarget ?? repairResidual.path,
          residualId: repairResidual.residualId,
          blocking: true,
          detail: `target companion dir already exists: ${repairResidual.candidateTarget}; refusing to overwrite (residual ${repairResidual.residualId})`,
        });
        return true;
      }
      const repair = residualToRepair(repairResidual);
      if (!repair) return false;
      if (!residualRepairs.some((existing) => existing.residualId === repair.residualId)) {
        residualRepairs.push(repair);
      }
      matchedIds.add(repairResidual.residualId);
      return true;
    };
    for (const residual of residuals) {
      const matchedByAll = residualSelection.all && residual.repairClass !== null;
      const matchedByClass =
        residualSelection.classes.includes(residual.class) ||
        (residual.repairClass !== null && residualSelection.classes.includes(residual.repairClass));
      const matchedById = residualSelection.ids.includes(residual.residualId);
      if (!matchedByAll && !matchedByClass && !matchedById) continue;
      matchedIds.add(residual.residualId);
      // A repairable nested-parent-dangling residual inside an adoptable orphan dir is
      // repaired by the owning orphan-companion-adopt transaction.
      let candidate = residual;
      if (
        residual.class === "nested-parent-dangling" &&
        residual.repairClass === "orphan-companion-adopt" &&
        residual.ownerResidualId
      ) {
        const owner = residualById.get(residual.ownerResidualId);
        if (!owner) {
          if (explicitRequest) {
            addConflict({
              class: "residual-not-repairable",
              path: residual.path,
              residualId: residual.residualId,
              advisory: true,
              detail: `residual ${residual.residualId} (${residual.class}) is report-only in MVP: ${residual.reason}`,
            });
          }
          continue;
        }
        candidate = owner;
      }
      if (queueRepair(candidate)) continue;
      if (explicitRequest) {
        addConflict({
          class: "residual-not-repairable",
          path: residual.path,
          residualId: residual.residualId,
          advisory: true,
          detail: `residual ${residual.residualId} (${residual.class}) is report-only in MVP: ${residual.reason}`,
        });
      }
    }
    for (const id of residualSelection.ids) {
      if (!matchedIds.has(id)) {
        addConflict({
          class: "residual-selection-unknown",
          residualId: id,
          advisory: true,
          detail: `--repair-id ${id} matches no residual in this plan`,
        });
      }
    }
    residualRepairs.sort((a, b) => compareCodePoints(String(a.residualId), String(b.residualId)));
    for (const conflict of conflicts) {
      if (conflict.class !== "orphan-companion-dir" || conflict.resolvedBy) continue;
      const match = residualRepairs.find((repair) => repair.sourceDir === conflict.path);
      if (match) conflict.resolvedBy = match.residualId;
    }
  }

  // ---- Freshness + liveness ----
  const now = options.now ?? Date.now();
  const freshnessEntries = [];
  for (const item of items) {
    if (item.status !== "move") continue;
    if (typeof item.sourceMtimeMs === "number" && item.sourceMtimeMs > 0) {
      const ageMs = Math.max(0, now - item.sourceMtimeMs);
      if (ageMs <= freshWindow * 1000) {
        freshnessEntries.push({
          path: item.sourcePath,
          cwd: item._rec?.headerCwd ?? null,
          ageSeconds: Math.round(ageMs / 1000),
          windowSeconds: freshWindow,
        });
      }
    }
  }
  const residualNestedPaths = [];
  for (const repair of residualRepairs) {
    const sourceDir = repair.sourceDir ?? repair.companionDir?.from ?? null;
    const targetDir = repair.targetDir ?? repair.companionDir?.to ?? null;
    if (repair.sourcePath) residualNestedPaths.push(repair.sourcePath);
    if (repair.targetPath) residualNestedPaths.push(repair.targetPath);
    for (const nested of repair.nestedSessions ?? []) {
      if (!nested) continue;
      if (nested.path) residualNestedPaths.push(nested.path);
      if (nested.relativePath && sourceDir) residualNestedPaths.push(join(sourceDir, nested.relativePath));
      if (nested.relativePath && targetDir) residualNestedPaths.push(join(targetDir, nested.relativePath));
    }
  }
  const liveness = collectLiveness({
    agentDir,
    sessionsDir,
    mappings,
    sessionIds: items.filter((it) => it.status === "move").map((it) => it.sessionId).filter(Boolean),
    sessionPaths: [
      ...items.filter((it) => it.status === "move").map((it) => it.sourcePath),
      ...residualNestedPaths,
    ],
    targetSessionPaths: items
      .filter((it) => it.status === "move" && it.targetPath)
      .map((it) => it.targetPath),
    sessionCwds: inventory.sessions.map((r) => r.headerCwd).filter(Boolean),
    mailboxDir: options.mailboxDir,
    mailboxDirSource: options.mailboxDirSource,
    autoStateDir: options.autoStateDir,
    autoStateDirSource: options.autoStateDirSource,
    env: options.env,
    homeDir: options.homeDir,
    procDir: options.procDir,
    hubDir: options.hubDir,
    piWebDir: options.piWebDir,
    panSyncDir: options.panSyncDir,
    freshnessEntries,
  });
  for (const advisory of liveness.advisories ?? []) {
    addConflict({
      class: advisory.class,
      path: advisory.path,
      cwd: advisory.cwd ?? null,
      advisory: true,
      detail: advisory.detail,
    });
  }

  // ---- Target bucket directory snapshots (P2-11 apply drift basis) ----
  const targetBucketDirs = new Set();
  for (const item of items) {
    if (item.status === "move" && item.targetPath) targetBucketDirs.add(dirname(item.targetPath));
  }
  for (const entry of artifactsByBucket) {
    if (entry.fullyMigrated && entry.targetArtifacts) targetBucketDirs.add(dirname(entry.targetArtifacts));
  }
  for (const repair of residualRepairs) {
    if (repair.targetDir) targetBucketDirs.add(dirname(repair.targetDir));
  }
  const targetBucketSnapshots = [...targetBucketDirs]
    .sort(compareCodePoints)
    .map((bucketPath) => ({ bucketPath, ...snapshotDirListing(bucketPath) }));

  // ---- Summary ----
  const summary = {
    sessions: items.length,
    moveable: items.filter((it) => it.status === "move").length,
    alreadyMigrated: items.filter((it) => it.status === "already-migrated").length,
    skipped: items.filter((it) => it.status.startsWith("skip") || it.status.startsWith("conflict") || it.status === "empty-file").length,
    companions: items.filter((it) => it.companionDir && it.companionDir.paired && it.status === "move").length,
    orphanCompanions: inventory.orphanCompanionDirs.length,
    artifactsDirs,
    conflicts: conflicts.length,
    bytes: items.filter((it) => it.status === "move").reduce((acc, it) => acc + (it.sourceSize || 0), 0),
    noTrailingNewline: items.filter((it) => it.warnings.includes("no-trailing-newline")).length,
    oldVersionHeader: items.filter((it) => it.warnings.includes("old-version-header")).length,
    transcriptsUntouched: items
      .filter((it) => it.status === "move" || it.status === "already-migrated")
      .reduce((acc, it) => acc + (it._rec?.transcriptCount ?? 0), 0),
  };

  items.sort((a, b) => compareCodePoints(String(a.sourcePath), String(b.sourcePath)));

  // strip internal fields before output
  const publicItems = items.map((it) => {
    const { _rec, _expectedOldPath, _newCwd, ...rest } = it;
    return rest;
  });

  const plan = {
    schema: PLAN_SCHEMA,
    generatedAt: new Date().toISOString(),
    agentDir,
    sessionsDir,
    mappings: describeMappings(mappings),
    summary,
    liveness,
    items: publicItems,
    parentRefs,
    mismatchGroups: buildMismatchGroups(inventory.sessions),
    conflicts,
    artifactsByBucket,
    targetBucketSnapshots,
    mode: options.mode ?? "move",
  };
  if (options.includeResiduals) plan.residuals = residuals.map(toPublicResidual);
  if (residualSelection) {
    plan.residualSelection = residualSelection;
    plan.residualRepairs = residualRepairs;
  }
  plan.planChecksum = computePlanChecksum(plan);
  return plan;
}
