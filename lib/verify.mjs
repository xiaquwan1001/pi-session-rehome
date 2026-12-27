/**
 * Read-only verify for a plan, a transaction, or explicit mappings (design §6.9).
 * Six hard rules (V1–V6) plus advisories; never writes anything.
 * Exit contract: 0 all rules pass; 7 precheck/rule failure.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { analyzeHeaderFileBasic, hashRanges } from "./header.mjs";
import { encodeBucketName, isPathWithin, pathsEqual, resolvePath } from "./paths.mjs";
import { buildPlan, verifyPlanChecksum } from "./plan.mjs";
import { listFilesNoFollow, scanSessions } from "./scan.mjs";
import { hashFileSha256, symlinkComponentsWithin } from "./fsutil.mjs";
import { loadTxMeta, txDirFor } from "./tx.mjs";

function failure(rule, path, detail) {
  return { rule, path: path ?? null, detail };
}

function errorResult(schema, code, detail, extra = {}) {
  return {
    exitCode: 7,
    result: {
      schema: "pi-session-rehome.verify/v1",
      ok: false,
      status: "precheck-failed",
      code,
      detail,
      failures: [],
      advisories: [],
      itemsChecked: 0,
      ...extra,
    },
  };
}

function buildSourceFromItems(meta, sessionsDir, agentDir) {
  return {
    schema: "pi-session-rehome.tx-view/v1",
    sessionsDir: meta.sessionsDir ?? sessionsDir,
    agentDir: meta.agentDir ?? agentDir,
    mode: meta.mode ?? "move",
    items: meta.items ?? [],
    artifactsByBucket: meta.artifactsByBucket ?? [],
    orphanCompanions: meta.orphanCompanions ?? [],
    residualRepairs: meta.residualRepairs ?? [],
  };
}

function verifyNestedFile(nestedTarget, nested, fail) {
  if (!existsSync(nestedTarget)) {
    fail("V6", nestedTarget, `nested session missing: ${nested.relativePath}`);
    return;
  }
  let basic;
  try {
    basic = analyzeHeaderFileBasic(nestedTarget);
  } catch (error) {
    fail("V6", nestedTarget, `nested session unreadable: ${error.message}`);
    return;
  }
  if (basic.status !== "header") {
    fail("V6", nestedTarget, `nested file is not a valid session header (${basic.status})`);
    return;
  }
  if (nested.sessionId && basic.sessionId !== nested.sessionId) {
    fail("V6", nestedTarget, `nested header id ${JSON.stringify(basic.sessionId)} != expected ${nested.sessionId}`);
  }
  const expectedCwd = nested.cwd?.to;
  if (expectedCwd !== null && expectedCwd !== undefined) {
    if (!basic.cwdIsString || !pathsEqual(resolvePath(basic.headerCwd), resolvePath(expectedCwd))) {
      fail("V6", nestedTarget, `nested header cwd ${JSON.stringify(basic.headerCwd)} != expected ${expectedCwd}`);
    }
  }
  const expectedParent = nested.parentSession?.to;
  if (typeof expectedParent === "string" && expectedParent) {
    if (basic.parentSession !== expectedParent) {
      fail("V6", nestedTarget, `nested parentSession ${JSON.stringify(basic.parentSession)} != expected ${expectedParent}`);
    }
  }
  if (nested.hashes?.nonHeaderSha256) {
    try {
      const actual = hashRanges(nestedTarget, [{ start: basic.terminatorEnd, end: null }]);
      if (actual !== nested.hashes.nonHeaderSha256) {
        fail("V6", nestedTarget, "nested non-header bytes changed after rewrite");
      }
    } catch (error) {
      fail("V6", nestedTarget, `nested hash error: ${error.message}`);
    }
  }
}

function verifyCompanionDir(targetDir, item, fail) {
  if (!existsSync(targetDir)) {
    fail("V6", targetDir, `paired companion dir missing for session ${item.sessionId ?? item.sourcePath}`);
    return;
  }
  let stat;
  try {
    stat = lstatSync(targetDir);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    fail("V6", targetDir, "companion dir is not a regular directory");
    return;
  }
  const manifest = item.companionDir?.manifest;
  if (Array.isArray(manifest)) {
    const actual = listFilesNoFollow(targetDir);
    const actualMap = new Map(actual.map((f) => [f.relativePath, f]));
    const manifestSet = new Set(manifest.map((m) => m.relativePath));
    for (const entry of manifest) {
      const found = actualMap.get(entry.relativePath);
      if (!found) {
        fail("V6", join(targetDir, entry.relativePath), `companion file missing: ${entry.relativePath}`);
        continue;
      }
      if (entry.symlink) {
        if (!found.symlink) fail("V6", found.path, `companion symlink expected but regular file found: ${entry.relativePath}`);
        continue;
      }
      if (found.symlink) {
        fail("V6", found.path, `companion file is a symlink: ${entry.relativePath}`);
        continue;
      }
      if (entry.kind === "nested-session") {
        const nested = (item.nestedSessions ?? []).find((n) => n.relativePath === entry.relativePath);
        if (!nested) {
          fail("V6", found.path, `manifest marks nested session but plan has no nested entry: ${entry.relativePath}`);
        } else {
          verifyNestedFile(found.path, nested, fail);
        }
      } else if (entry.sha256) {
        try {
          const actualSha = hashFileSha256(found.path);
          if (actualSha !== entry.sha256) {
            fail("V6", found.path, `companion file bytes changed: ${entry.relativePath}`);
          }
        } catch (error) {
          fail("V6", found.path, `companion file unreadable: ${error.message}`);
        }
      }
    }
    for (const f of actual) {
      if (!manifestSet.has(f.relativePath)) {
        fail("V6", f.path, `unexpected extra companion file: ${f.relativePath}`);
      }
    }
  } else {
    for (const nested of item.nestedSessions ?? []) {
      if (!nested.relativePath) continue;
      verifyNestedFile(join(targetDir, nested.relativePath), nested, fail);
    }
  }
}

function verifyArtifacts(entry, fail, advisories) {
  if (!entry.fullyMigrated) {
    advisories.push(`artifact-partial: bucket ${entry.bucket} bucket-level subagent-artifacts left in place`);
    return;
  }
  const targetDir = entry.targetArtifacts;
  if (!targetDir || !existsSync(targetDir)) {
    fail("V6", targetDir ?? entry.bucket, "bucket-level subagent-artifacts target missing");
    return;
  }
  const manifest = entry.manifest;
  if (!Array.isArray(manifest)) return;
  const actual = listFilesNoFollow(targetDir);
  const actualMap = new Map(actual.map((f) => [f.relativePath, f]));
  const manifestSet = new Set(manifest.map((m) => m.relativePath));
  for (const m of manifest) {
    const found = actualMap.get(m.relativePath);
    if (!found) {
      fail("V6", join(targetDir, m.relativePath), `artifacts file missing: ${m.relativePath}`);
      continue;
    }
    if (m.symlink) continue;
    if (found.symlink) {
      fail("V6", found.path, `artifacts file is a symlink: ${m.relativePath}`);
      continue;
    }
    if (m.sha256) {
      try {
        if (hashFileSha256(found.path) !== m.sha256) {
          fail("V6", found.path, `artifacts file bytes changed: ${m.relativePath}`);
        }
      } catch (error) {
        fail("V6", found.path, `artifacts file unreadable: ${error.message}`);
      }
    }
  }
  for (const f of actual) {
    if (!manifestSet.has(f.relativePath)) {
      fail("V6", f.path, `unexpected extra artifacts file: ${f.relativePath}`);
    }
  }
}

function checkV4DuplicateSessionIds({ sessionsDir, mode, fail, advisories }) {
  const files = listFilesNoFollow(sessionsDir).filter((f) => !f.symlink && f.relativePath.endsWith(".jsonl"));
  const byId = new Map();
  for (const f of files) {
    let basic;
    try {
      basic = analyzeHeaderFileBasic(f.path);
    } catch {
      continue;
    }
    if (basic.status !== "header" || !basic.sessionId) continue;
    const list = byId.get(basic.sessionId) ?? [];
    list.push(f.path);
    byId.set(basic.sessionId, list);
  }
  for (const [sessionId, paths] of byId) {
    if (paths.length <= 1) continue;
    if (mode === "copy") {
      advisories.push(`copy-mode-duplicate-id: sessionId ${sessionId} present at ${paths.join(", ")} (copy mode exempts V4)`);
    } else {
      fail("V4", paths[0], `duplicate sessionId ${sessionId} across sessions tree: ${paths.join(", ")}`);
    }
  }
}

export function runVerify({ paths, options = {}, mappings = null, planFile = null, txid = null } = {}) {
  const sessionsDir = resolvePath(paths.sessionsDir);
  const agentDir = paths.agentDir ? resolvePath(paths.agentDir) : null;
  let source;
  let sourceInfo;

  if (txid) {
    const txDir = txDirFor(paths.stateDir, txid);
    if (!existsSync(txDir)) {
      return errorResult("verify", "tx-not-found", `transaction ${txid} not found under ${join(paths.stateDir, "tx")}`);
    }
    const meta = loadTxMeta(txDir);
    if (!meta) {
      return errorResult("verify", "tx-meta-unreadable", `transaction ${txid} has no readable meta.json`);
    }
    source = buildSourceFromItems(meta, sessionsDir, agentDir);
    sourceInfo = { kind: "tx", txid };
  } else if (planFile) {
    let plan;
    try {
      plan = JSON.parse(readFileSync(planFile, "utf8"));
    } catch (error) {
      return errorResult("verify", "plan-unreadable", `cannot read plan file ${planFile}: ${error.message}`);
    }
    if (!plan || typeof plan !== "object" || !Array.isArray(plan.items)) {
      return errorResult("verify", "plan-invalid", `invalid plan file ${planFile}: missing items`);
    }
    if (!verifyPlanChecksum(plan)) {
      return errorResult("verify", "plan-checksum-mismatch", `planChecksum mismatch for ${planFile}`);
    }
    source = plan;
    sourceInfo = { kind: "plan", planFile };
  } else if (mappings && mappings.length > 0) {
    const inventory = scanSessions({ sessionsDir, customSessionDir: paths.customSessionDir ?? null });
    source = buildPlan({
      inventory,
      mappings,
      options: {
        agentDir,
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
        freshWindow: 0,
        mode: options.mode ?? "move",
        allowBucketCollision: Boolean(options.allowBucketCollision),
        includeResiduals: Boolean(options.includeResiduals),
        residualSelection: options.residualSelection ?? null,
      },
    });
    sourceInfo = { kind: "mappings" };
  } else {
    throw new Error("verify requires --tx <id>, --plan <file>, or mapping arguments");
  }

  const effectiveSessionsDir = resolvePath(source.sessionsDir ?? sessionsDir);
  const mode = source.mode ?? options.mode ?? "move";
  const failures = [];
  const advisories = [];
  const fail = (rule, path, detail) => failures.push(failure(rule, path, detail));

  const items = (source.items ?? []).filter((it) => it.status === "move" || it.status === "already-migrated");

  for (const item of source.items ?? []) {
    if (
      item.status === "conflict-target-equals-source" ||
      (item.status === "conflict-already-migrated-unresolved-parent" &&
        item.sourcePath &&
        item.targetPath &&
        pathsEqual(resolvePath(item.targetPath), resolvePath(item.sourcePath)))
    ) {
      fail(
        "V2",
        item.sourcePath ?? item.targetPath ?? null,
        "file needs header cwd rewrite but targetPath equals sourcePath (in-place rewrite unsupported); resolve conflict before verify",
      );
    } else if (item.status === "conflict-move-target-collision") {
      fail(
        "V3",
        item.targetPath ?? item.sourcePath ?? null,
        "move targetPath collision between multiple items; resolve conflict before verify",
      );
    } else if (item.status === "conflict-old-source-and-target-exist" || item.status === "conflict-target-exists") {
      fail(
        "V4",
        item.sourcePath ?? null,
        "old source still exists alongside a target collision; resolve target conflict before verify",
      );
    }
  }

  for (const item of items) {
    const targetPath = item.targetPath ?? (item.status === "already-migrated" ? item.sourcePath : null);
    const newCwd = item.header?.cwd?.to ?? null;
    if (targetPath && Buffer.byteLength(basename(targetPath), "utf8") > 255) {
      fail("V5", targetPath, `target basename exceeds 255 bytes (${Buffer.byteLength(basename(targetPath), "utf8")})`);
    }
    if (!targetPath) {
      fail("V1", item.sourcePath ?? null, "item has no targetPath");
      continue;
    }
    if (!existsSync(targetPath)) {
      fail("V1", targetPath, "target session file missing");
    } else {
      if (newCwd) {
        const expectedDir = join(effectiveSessionsDir, encodeBucketName(newCwd));
        if (!pathsEqual(resolvePath(dirname(targetPath)), resolvePath(expectedDir))) {
          fail("V1", targetPath, `target dir ${dirname(targetPath)} != expected bucket ${expectedDir}`);
        }
      }
      if (!pathsEqual(resolvePath(dirname(dirname(targetPath))), effectiveSessionsDir)) {
        fail("V1", targetPath, `target is not directly inside a bucket under ${effectiveSessionsDir}`);
      }
      const links = symlinkComponentsWithin(effectiveSessionsDir, targetPath);
      for (const link of links) advisories.push(`symlink-intermediate: ${link}`);

      let basic = null;
      try {
        basic = analyzeHeaderFileBasic(targetPath);
      } catch (error) {
        fail("V2", targetPath, `header unreadable: ${error.message}`);
      }
      if (basic) {
        if (basic.status !== "header") {
          fail("V2", targetPath, `target header invalid (${basic.status})`);
        } else {
          if (newCwd && (!basic.cwdIsString || !pathsEqual(resolvePath(basic.headerCwd), resolvePath(newCwd)))) {
            fail("V2", targetPath, `header cwd ${JSON.stringify(basic.headerCwd)} != expected ${newCwd}`);
          }
          if (item.sessionId && basic.sessionId !== item.sessionId) {
            fail("V3", targetPath, `header id ${JSON.stringify(basic.sessionId)} != expected ${item.sessionId}`);
          }
        }
      }
    }
    if (item.sourcePath && targetPath && basename(targetPath) !== basename(item.sourcePath)) {
      fail("V3", targetPath, `basename changed: ${basename(item.sourcePath)} -> ${basename(targetPath)}`);
    }

    if (item.companionDir?.paired) {
      const targetDir = item.companionDir.to ?? join(dirname(targetPath), basename(targetPath).replace(/\.jsonl$/, ""));
      verifyCompanionDir(targetDir, item, fail);
      const sourceCompanion = item.companionDir.from;
      if (
        sourceCompanion &&
        targetDir &&
        !pathsEqual(resolvePath(sourceCompanion), resolvePath(targetDir)) &&
        existsSync(sourceCompanion)
      ) {
        fail("V6", sourceCompanion, "paired companion source dir still exists after move");
      }
    }
  }

  for (const repair of source.residualRepairs ?? []) {
    if (repair.inplace === true || repair.class === "nested-inplace-rewrite") {
      const targetPath = repair.targetPath ?? repair.sourcePath ?? null;
      const nested = (repair.nestedSessions ?? [])[0] ?? null;
      if (!targetPath || !nested) {
        fail("V6", targetPath ?? repair.residualId ?? null, "inplace repair missing targetPath/nested entry");
        continue;
      }
      const resolvedTarget = resolvePath(targetPath);
      if (!isPathWithin(effectiveSessionsDir, resolvedTarget) || pathsEqual(resolvedTarget, effectiveSessionsDir)) {
        fail("V6", targetPath, "inplace repair target escapes sessionsDir");
        continue;
      }
      verifyNestedFile(targetPath, nested, fail);
      const expectedParent = nested.parentSession?.to;
      if (nested.parentRef === "parent-moved" && typeof expectedParent === "string" && expectedParent) {
        if (!existsSync(expectedParent)) {
          fail("V6", expectedParent, `inplace repaired parent target missing: ${expectedParent}`);
        } else {
          let parentBasic = null;
          try {
            parentBasic = analyzeHeaderFileBasic(expectedParent);
          } catch {
            parentBasic = null;
          }
          if (!parentBasic || parentBasic.status !== "header") {
            fail("V6", expectedParent, "inplace repaired parent target header invalid");
          }
        }
      }
      continue;
    }
    const targetDir = repair.targetDir ?? repair.companionDir?.to ?? null;
    const sourceDir = repair.sourceDir ?? repair.companionDir?.from ?? null;
    if (!targetDir) {
      fail("V6", sourceDir ?? repair.residualId ?? null, "residual repair missing targetDir");
      continue;
    }
    const resolvedTarget = resolvePath(targetDir);
    if (
      !isPathWithin(effectiveSessionsDir, resolvedTarget) ||
      pathsEqual(resolvedTarget, effectiveSessionsDir) ||
      !pathsEqual(dirname(dirname(resolvedTarget)), effectiveSessionsDir)
    ) {
      fail("V6", targetDir, "residual repair target is not directly inside a sessions bucket");
      continue;
    }
    if (sourceDir && basename(sourceDir) !== basename(targetDir)) {
      fail(
        "V6",
        targetDir,
        `residual repair target basename ${basename(targetDir)} != source basename ${basename(sourceDir)}`,
      );
    }
    verifyCompanionDir(targetDir, repair, fail);
    for (const nested of repair.nestedSessions ?? []) {
      if (!nested || nested.parentRef !== "parent-moved") continue;
      const expectedParent = nested.parentSession?.to;
      if (typeof expectedParent !== "string" || !expectedParent) continue;
      if (!existsSync(expectedParent)) {
        fail("V6", expectedParent, `repaired nested parent target missing: ${expectedParent}`);
        continue;
      }
      let parentBasic = null;
      try {
        parentBasic = analyzeHeaderFileBasic(expectedParent);
      } catch {
        parentBasic = null;
      }
      if (!parentBasic || parentBasic.status !== "header") {
        fail("V6", expectedParent, "repaired nested parent target header invalid");
      }
    }
    if (sourceDir && existsSync(sourceDir)) {
      fail("V6", sourceDir, "repaired companion source dir still exists");
    }
  }

  checkV4DuplicateSessionIds({ sessionsDir: effectiveSessionsDir, mode, fail, advisories });

  for (const entry of source.artifactsByBucket ?? []) {
    verifyArtifacts(entry, fail, advisories);
  }

  const orphanEntries = (
    source.orphanCompanions ??
    (source.conflicts ?? []).filter((c) => c.class === "orphan-companion-dir")
  ).filter((orphan) => !orphan?.resolvedBy);
  for (const orphan of orphanEntries) {
    if (orphan && orphan.path && !existsSync(orphan.path)) {
      fail("V6", orphan.path, "orphan companion dir is missing (must stay in place, never moved)");
    }
  }

  if (mode === "copy") {
    advisories.push("copy-mode-duplicate-id: verify V4 exempts copy mode; /resume All lists duplicate ids");
  }
  for (const item of source.items ?? []) {
    if (item.parentRef === "parent-dangling" || item.parentRef === "parent-outside-root") {
      advisories.push(`parent-ref-advisory: ${item.sourcePath} parentRef=${item.parentRef}`);
    }
  }

  return {
    exitCode: failures.length > 0 ? 7 : 0,
    result: {
      schema: "pi-session-rehome.verify/v1",
      generatedAt: new Date().toISOString(),
      ok: failures.length === 0,
      source: sourceInfo,
      sessionsDir: effectiveSessionsDir,
      agentDir,
      mode,
      itemsChecked: items.length,
      failures,
      advisories,
    },
  };
}
