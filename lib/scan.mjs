/**
 * Read-only inventory of a pi sessions tree.
 * Never creates, modifies, or deletes any file.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { analyzeHeaderFileBasic } from "./header.mjs";
import { compareCodePoints, encodeBucketName, resolvePath, pathsEqual } from "./paths.mjs";

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isDirEntry(parent, entry) {
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return statSync(join(parent, entry.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function isFileEntry(parent, entry) {
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return statSync(join(parent, entry.name)).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

/** Recursively list entries under dir without following symlinks (D12). */
export function listFilesNoFollow(dir, base = dir, out = []) {
  for (const entry of safeReaddir(dir)) {
    const full = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      out.push({ relativePath: full.slice(base.length + 1), path: full, symlink: true, size: 0 });
      continue;
    }
    if (st.isDirectory()) {
      listFilesNoFollow(full, base, out);
    } else if (st.isFile()) {
      out.push({ relativePath: full.slice(base.length + 1), path: full, symlink: false, size: st.size });
    }
  }
  return out;
}

function summarizeHeaderRecord(filePath, fileName, extra = {}) {
  let basic;
  try {
    basic = analyzeHeaderFileBasic(filePath);
  } catch (error) {
    basic = { status: "unparsable-header", error: error.message };
  }
  return {
    path: filePath,
    fileName,
    ...extra,
    headerStatus: basic.status,
    sessionId: basic.status === "header" ? basic.sessionId : null,
    headerCwd: basic.status === "header" ? basic.headerCwd ?? null : null,
    cwdIsString: basic.status === "header" ? Boolean(basic.cwdIsString) : false,
    missingHeaderCwd: basic.status === "header" ? Boolean(basic.missingHeaderCwd) : false,
    keyAmbiguous: basic.status === "header" ? Boolean(basic.keyAmbiguous) : false,
    ambiguousKeys: basic.status === "header" ? basic.ambiguousKeys ?? [] : [],
    parentSession: basic.status === "header" ? basic.parentSession ?? null : null,
    version: basic.status === "header" ? basic.version ?? null : null,
    hasTrailingNewline: basic.status === "header" ? Boolean(basic.hasTrailingNewline) : null,
    sourceSize: basic.sourceSize ?? basic.fileSize ?? 0,
    sourceMtimeMs: basic.sourceMtimeMs ?? null,
  };
}

export function scanSessions({ sessionsDir, customSessionDir = null }) {
  const inventory = {
    sessionsDir,
    buckets: [],
    sessions: [],
    orphanCompanionDirs: [],
    strayFiles: [],
    customSessionDir: null,
    allPaths: new Set(),
  };

  const rootExists = existsSync(sessionsDir);
  inventory.sessionsDirExists = rootExists;
  if (!rootExists) {
    if (customSessionDir) inventory.customSessionDir = scanCustomSessionDir(customSessionDir);
    return inventory;
  }

  const rootEntries = safeReaddir(sessionsDir);
  const dirEntries = rootEntries.filter((e) => isDirEntry(sessionsDir, e)).sort((a, b) => compareCodePoints(a.name, b.name));
  const rootFileEntries = rootEntries.filter((e) => isFileEntry(sessionsDir, e));

  for (const entry of rootFileEntries) {
    if (!entry.name.endsWith(".jsonl")) continue;
    const fullPath = join(sessionsDir, entry.name);
    inventory.strayFiles.push(summarizeHeaderRecord(fullPath, entry.name, { stray: true }));
  }

  for (const bucketEntry of dirEntries) {
    const bucketPath = join(sessionsDir, bucketEntry.name);
    const children = safeReaddir(bucketPath);
    const fileNames = new Set(children.filter((e) => isFileEntry(bucketPath, e)).map((e) => e.name));
    const dirNames = children.filter((e) => isDirEntry(bucketPath, e)).map((e) => e.name);

    const bucket = {
      name: bucketEntry.name,
      path: bucketPath,
      files: [],
      companionDirs: [],
      orphanCompanionDirs: [],
      hasArtifacts: dirNames.includes("subagent-artifacts"),
    };

    for (const dirName of [...dirNames].sort(compareCodePoints)) {
      if (dirName === "subagent-artifacts") continue;
      if (fileNames.has(`${dirName}.jsonl`)) {
        bucket.companionDirs.push(dirName);
      } else {
        const orphanPath = join(bucketPath, dirName);
        bucket.orphanCompanionDirs.push(dirName);
        inventory.orphanCompanionDirs.push({ bucket: bucketEntry.name, name: dirName, path: orphanPath });
      }
    }

    for (const fileName of [...fileNames].filter((n) => n.endsWith(".jsonl")).sort(compareCodePoints)) {
      const fullPath = join(bucketPath, fileName);
      const stem = fileName.slice(0, -".jsonl".length);
      const record = summarizeHeaderRecord(fullPath, fileName, {
        bucket: bucketEntry.name,
        bucketPath,
        stem,
        hasCompanion: bucket.companionDirs.includes(stem),
      });
      if (record.headerStatus === "header" && record.headerCwd) {
        record.bucketMatchesCwd = pathsEqual(encodeBucketName(record.headerCwd), bucketEntry.name);
      } else {
        record.bucketMatchesCwd = null;
      }
      record.companionDir = null;
      record.nestedSessions = [];
      record.transcriptCount = 0;
      record.nonJsonlFiles = 0;
      if (record.hasCompanion) {
        const companionPath = join(bucketPath, stem);
        record.companionDir = companionPath;
        const nestedFiles = listFilesNoFollow(companionPath);
        for (const f of nestedFiles) {
          if (f.symlink) continue;
          if (f.relativePath.endsWith(".jsonl")) {
            const nested = summarizeHeaderRecord(f.path, basename(f.path), {
              relativePath: f.relativePath,
              companionOf: stem,
            });
            if (nested.headerStatus === "header") {
              record.nestedSessions.push(nested);
            } else {
              // Non-session .jsonl (e.g. *_transcript.jsonl): copied verbatim, no warning (R4).
              record.transcriptCount += 1;
            }
          } else {
            record.nonJsonlFiles += 1;
          }
        }
      }
      bucket.files.push(record);
      inventory.sessions.push(record);
      inventory.allPaths.add(fullPath);
    }
    inventory.buckets.push(bucket);
  }

  if (customSessionDir) {
    inventory.customSessionDir = scanCustomSessionDir(customSessionDir);
  }
  return inventory;
}

function scanCustomSessionDir(dir) {
  const exists = existsSync(dir);
  const files = [];
  if (exists) {
    // Custom session dirs are reported only. Walk recursively (without following
    // symlinks) so bucket-looking subdirs inside a custom dir are still classified
    // as custom/skip and never enter the move plan.
    const nested = listFilesNoFollow(dir)
      .filter((f) => !f.symlink && f.relativePath.endsWith(".jsonl"))
      .sort((a, b) => compareCodePoints(a.relativePath, b.relativePath));
    for (const f of nested) {
      files.push(
        summarizeHeaderRecord(f.path, basename(f.path), {
          customSessionDir: true,
          relativePath: f.relativePath,
        }),
      );
    }
  }
  return { path: dir, exists, files };
}

export function buildMismatchGroups(records) {
  const groups = new Map();
  for (const rec of records) {
    if (rec.headerStatus !== "header" || !rec.headerCwd) continue;
    if (rec.bucketMatchesCwd !== false) continue;
    const claimed = resolvePath(rec.headerCwd);
    let g = groups.get(claimed);
    if (!g) {
      g = { claimedCwd: claimed, count: 0, currentBuckets: new Set() };
      groups.set(claimed, g);
    }
    g.count += 1;
    g.currentBuckets.add(rec.bucket);
  }
  return [...groups.values()]
    .map((g) => ({ claimedCwd: g.claimedCwd, count: g.count, currentBuckets: [...g.currentBuckets].sort(compareCodePoints) }))
    .sort((a, b) => b.count - a.count || compareCodePoints(a.claimedCwd, b.claimedCwd));
}

export function summarizeInventory(inventory) {
  const records = inventory.sessions;
  const counts = {
    buckets: inventory.buckets.length,
    topLevelFiles: records.length,
    validHeaders: 0,
    unparsable: 0,
    emptyFiles: 0,
    scanLimit: 0,
    headerKeyAmbiguous: 0,
    missingHeaderCwd: 0,
    nestedSessions: 0,
    transcripts: 0,
    companionDirs: 0,
    orphanCompanionDirs: inventory.orphanCompanionDirs.length,
    artifactsDirs: inventory.buckets.filter((b) => b.hasArtifacts).length,
    strayFiles: inventory.strayFiles.length,
    customSessionDirFiles: inventory.customSessionDir ? inventory.customSessionDir.files.length : 0,
    mismatchedSessions: 0,
    noTrailingNewline: 0,
    oldVersionHeaders: 0,
  };
  for (const rec of records) {
    if (rec.headerStatus === "header") {
      counts.validHeaders += 1;
      if (rec.keyAmbiguous) counts.headerKeyAmbiguous += 1;
      if (rec.missingHeaderCwd) counts.missingHeaderCwd += 1;
      if (rec.bucketMatchesCwd === false) counts.mismatchedSessions += 1;
      if (rec.hasTrailingNewline === false) counts.noTrailingNewline += 1;
      if (rec.version !== null && rec.version < 3) counts.oldVersionHeaders += 1;
      if (rec.hasCompanion) counts.companionDirs += 1;
      counts.nestedSessions += rec.nestedSessions.length;
      counts.transcripts += rec.transcriptCount;
    } else if (rec.headerStatus === "empty-file") {
      counts.emptyFiles += 1;
    } else if (rec.headerStatus === "header-scan-limit") {
      counts.scanLimit += 1;
    } else {
      counts.unparsable += 1;
    }
  }
  return counts;
}

export function scanToJson(inventory, extra = {}) {
  const summary = summarizeInventory(inventory);
  const mismatchGroups = buildMismatchGroups(inventory.sessions);
  return {
    schema: "pi-session-rehome.scan/v1",
    generatedAt: new Date().toISOString(),
    agentDir: extra.agentDir ?? null,
    sessionsDir: inventory.sessionsDir,
    sessionsDirExists: inventory.sessionsDirExists,
    summary,
    mismatchGroups,
    buckets: inventory.buckets.map((b) => ({
      name: b.name,
      path: b.path,
      topLevelFiles: b.files.length,
      companionDirs: b.companionDirs,
      orphanCompanionDirs: b.orphanCompanionDirs,
      hasArtifacts: b.hasArtifacts,
      claimedCwds: [...new Set(b.files.filter((f) => f.headerCwd).map((f) => resolvePath(f.headerCwd)))].sort(compareCodePoints),
    })),
    sessions: inventory.sessions.map((rec) => ({
      sourcePath: rec.path,
      bucket: rec.bucket,
      sessionId: rec.sessionId,
      headerStatus: rec.headerStatus,
      cwd: rec.headerCwd,
      claimedCwd: rec.headerCwd ? resolvePath(rec.headerCwd) : null,
      bucketMatchesCwd: rec.bucketMatchesCwd,
      parentSession: rec.parentSession,
      version: rec.version,
      keyAmbiguous: rec.keyAmbiguous,
      ambiguousKeys: rec.ambiguousKeys,
      missingHeaderCwd: rec.missingHeaderCwd,
      hasTrailingNewline: rec.hasTrailingNewline,
      hasCompanion: rec.hasCompanion,
      companionDir: rec.companionDir,
      nestedSessionCount: rec.nestedSessions.length,
      transcriptCount: rec.transcriptCount,
      nonJsonlFiles: rec.nonJsonlFiles,
      sourceSize: rec.sourceSize,
      sourceMtimeMs: rec.sourceMtimeMs,
    })),
    orphanCompanionDirs: inventory.orphanCompanionDirs,
    strayFiles: inventory.strayFiles.map((rec) => ({
      path: rec.path,
      sessionId: rec.sessionId,
      headerStatus: rec.headerStatus,
      cwd: rec.headerCwd,
    })),
    customSessionDir: inventory.customSessionDir
      ? {
          path: inventory.customSessionDir.path,
          exists: inventory.customSessionDir.exists,
          fileCount: inventory.customSessionDir.files.length,
          files: inventory.customSessionDir.files.map((f) => ({
            path: f.path,
            sessionId: f.sessionId,
            headerStatus: f.headerStatus,
            cwd: f.headerCwd,
          })),
        }
      : null,
  };
}
