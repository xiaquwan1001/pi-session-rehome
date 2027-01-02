/** Read-only evidence checks for rollback of an unfinished move. No session parser needed. */
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { hashFileSha256 } from "./fsutil.mjs";
import { pathsEqual, resolvePath } from "./paths.mjs";

// Shared with the writer: only these nested files have a different output digest.
export function nestedRewriteForEntry(nested) {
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

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

function verifyFile(path, size, digest) {
  const st = stat(path);
  check(st?.isFile() && st.size === size && hashFileSha256(path) === digest, `missing or modified file: ${path}`);
}

// The plan lists files, not directories. Only their ancestors are proved; an unlisted
// empty directory is not safe to remove. Unlike scan, traversal errors must propagate.
function verifyTree(root, expected, partial = false) {
  const dirs = new Set();
  for (const rel of expected.keys()) {
    check(rel && relative(root, join(root, rel)) === rel && !rel.startsWith("../") && rel !== "..", `invalid manifest path: ${rel}`);
    for (let dir = dirname(rel); dir !== "."; dir = dirname(dir)) dirs.add(dir);
  }
  let count = 0;
  function walk(dir) {
    check(stat(dir)?.isDirectory(), `missing or unsafe directory: ${dir}`);
    for (const name of readdirSync(dir, { encoding: "buffer" })) {
      check(name.equals(Buffer.from(name.toString())), `invalid filename in ${dir}`);
      const path = join(dir, name.toString());
      const rel = relative(root, path);
      if (dirs.has(rel)) walk(path);
      else {
        const file = expected.get(rel);
        check(file, `unexpected entry: ${path}`);
        verifyFile(path, file.size, file.sha256);
        count++;
      }
    }
  }
  walk(root);
  check(partial || count === expected.size, `incomplete directory: ${root}`);
}

function plansBySource(meta, txid) {
  const plans = new Map();
  const add = (kind, source, target, tmpName, owner, manifest) => {
    check(!plans.has(source), `ambiguous plan for ${source}`);
    plans.set(source, { kind, target, tmp: join(dirname(target), `.rehome-${txid}${tmpName}`), owner, manifest });
  };
  const moves = meta.items.filter((item) => item.status === "move");
  for (const [i, item] of moves.entries()) {
    add("file", item.sourcePath, item.targetPath, `-${i}.tmp`, item);
    const dir = item.companionDir;
    if (dir?.paired && dir.from !== dir.to) add("companion", dir.from, dir.to, `.companion-${i}`, item, dir.manifest);
  }
  for (const [i, repair] of (meta.residualRepairs ?? []).entries()) {
    if (repair.inplace || repair.class === "nested-inplace-rewrite") continue;
    const dir = repair.companionDir;
    add("companion", repair.sourceDir ?? dir.from, repair.targetDir ?? dir.to, `.residual-${i}`, repair, dir?.manifest ?? repair.manifest);
  }
  for (const [i, entry] of (meta.artifactsByBucket ?? []).entries()) {
    if (entry.fullyMigrated) add("artifacts", entry.sourceArtifacts, entry.targetArtifacts, `.artifacts-${i}`, entry, entry.manifest);
  }
  return plans;
}

/** Resolve WAL intent against the tx snapshot and disk before authorizing ANY rename or removal. */
export function planMoveRollback({ meta, txid, events, files, companions, artifacts, createdBuckets, inplaceOps }) {
  const positions = new Map(events.map((e, i) => [e, i]));
  const backups = new Map();
  const staged = new Map();
  for (const e of events) {
    if (e.event === "header-backup" && !e.inplace) {
      check(!backups.has(e.sourcePath), `duplicate backup: ${e.sourcePath}`);
      backups.set(e.sourcePath, e);
    } else if (e.event === "companion-file-staged" || e.event === "artifact-file-staged") {
      check(!staged.has(e.targetStagingPath), `duplicate staging entry: ${e.targetStagingPath}`);
      staged.set(e.targetStagingPath, e);
    }
  }
  if (!(files.size || companions.size || artifacts.size || createdBuckets.size || backups.size || staged.size)) return [];
  const begin = events[0];
  const root = meta?.sessionsDir;
  check(begin.event === "begin" && meta?.txid === txid && events.every((e, i) => e.txid === txid && (!i || e.event !== "begin")) &&
    root && begin.sessionsDir === root && begin.planChecksum === meta.planChecksum && root === resolve(root) && stat(root)?.isDirectory(),
  "missing or conflicting transaction ownership");
  const plans = plansBySource(meta, txid);
  const buckets = new Set([...plans.values()].map((plan) => dirname(plan.target)));
  for (const dir of createdBuckets) {
    check(buckets.has(dir) && dirname(dir) === root && !stat(dir)?.isSymbolicLink(), `unowned bucket: ${dir}`);
  }
  const paths = new Set();
  const actions = [];
  function plan(kind, source, stage, commit, retire) {
    const spec = plans.get(source);
    check(spec?.kind === kind, `unplanned ${kind}: ${source}`);
    const { target, tmp, owner, manifest } = spec;
    const file = kind === "file";
    const quarantine = file ? retire?.quarantinePath : retire?.quarantineDir;
    // Adoption logs the migrated parent, not the orphan directory (repair.sourcePath).
    const ownerPath = owner.class === "orphan-companion-adopt" ? owner.parentSessionPath ?? source : owner.sourcePath;
    for (const e of [stage, commit, retire].filter(Boolean)) {
      const sameOwner = file ? e.sessionId === owner.sessionId :
        kind === "companion" ? e.sourcePath === ownerPath : e.bucket === owner.bucket;
      check(sameOwner && e.residualId === owner.residualId && (file ? e.targetPath : e.targetDir) === target &&
        (e === retire || (file ? e.tmpPath : e.stagingDir) === tmp), `inconsistent ${e.event}: ${source}`);
    }
    if (quarantine) check(dirname(quarantine) === dirname(source) && basename(quarantine).startsWith(`.rehome-${txid}.retired-`),
      `unowned quarantine: ${quarantine}`);
    for (const path of [source, target, tmp, quarantine].filter(Boolean)) {
      check(path === resolve(path) && dirname(dirname(path)) === root && !paths.has(path) && !stat(dirname(path))?.isSymbolicLink(),
        `unsafe or overlapping path: ${path}`);
      paths.add(path);
    }
    const isolated = quarantine && stat(quarantine);
    check(Boolean(stat(source)) !== Boolean(isolated), `missing or ambiguous source: ${source}`);
    const original = isolated ? quarantine : source;
    // A file occupying the new bucket can make mkdir fail just after stage.
    // No child can exist there; do not stat children (ENOTDIR) or unlink the blocker.
    const blocked = !commit && stat(dirname(target))?.isFile();
    const dest = !blocked && stat(target);
    const scratch = !blocked && stat(tmp);
    // commit precedes rename: exactly one location is possible. Never delete both.
    check(commit ? Boolean(dest) !== Boolean(scratch) : !dest, `ambiguous target or staging: ${target}`);
    const output = dest ? target : scratch ? tmp : null;
    const between = (e) => positions.get(e) > positions.get(stage) && (!commit || positions.get(e) < positions.get(commit));
    function backupFor(src, dst, info, size, rel) {
      const b = backups.get(src);
      if (!b && !commit) return null;
      check(b && between(b) && b.targetPath === dst && b.scope === (file ? "top" : "nested") && b.relativePath === rel &&
        b.sessionId === info.sessionId && b.sourceSize === size && b.residualId === owner.residualId &&
        (b.relPath === undefined || b.relPath === relative(root, dst)) && b.writtenSha256 && Number.isSafeInteger(b.writtenSize),
      `missing or conflicting write evidence: ${dst}`);
      backups.delete(src);
      return b;
    }
    if (file) {
      const { sourceSize, hashes } = owner;
      verifyFile(original, sourceSize, hashes.sourceSha256);
      const b = backupFor(source, target, owner, sourceSize);
      const digest = b?.writtenSha256 ?? hashes.plannedTargetSha256;
      check(!hashes.plannedTargetSha256 || hashes.plannedTargetSha256 === digest, `conflicting planned output: ${target}`);
      for (const e of [stage, commit].filter(Boolean)) {
        check((e.writtenSha256 === undefined || e.writtenSha256 === digest) &&
          (e.writtenSize === undefined || e.writtenSize === b?.writtenSize), `conflicting output hashes: ${target}`);
      }
      if (output) verifyFile(output, b?.writtenSize ?? stat(output).size, digest);
    } else {
      const entries = new Map(manifest.map((m) => [m.relativePath, m]));
      check(entries.size === manifest.length, `duplicate manifest path: ${source}`);
      verifyTree(original, entries);
      const nested = new Map();
      for (const n of owner.nestedSessions ?? []) {
        const m = entries.get(n.relativePath);
        check(m && !nested.has(n.relativePath) && (!n.hashes?.sourceSha256 || n.hashes.sourceSha256 === m.sha256),
          `inconsistent nested manifest: ${n.relativePath}`);
        nested.set(n.relativePath, n);
      }
      const expected = new Map();
      for (const [rel, m] of entries) {
        const path = join(tmp, rel);
        const e = staged.get(path);
        if (!commit && !e) continue;
        check(e && between(e) && e.relativePath === rel && e.stagingDir === tmp && e.residualId === owner.residualId &&
          e.event === (kind === "companion" ? "companion-file-staged" : "artifact-file-staged"), `missing or conflicting stage: ${path}`);
        staged.delete(path);
        const n = nested.get(rel);
        const rewrite = n?.isSessionHeader && Object.keys(nestedRewriteForEntry(n)).length > 0;
        const b = rewrite && backupFor(join(source, rel), join(target, rel), n, m.size, rel);
        expected.set(rel, b ? { size: b.writtenSize, sha256: b.writtenSha256 } : m);
      }
      if (output) verifyTree(output, expected, !commit);
    }
    actions.push({ kind, source, restore: isolated ? quarantine : null, output, committed: Boolean(dest) });
  }
  for (const [src, s] of files) plan("file", src, s.stage, s.commitFile, s.retire);
  for (const [src, s] of companions) plan("companion", src, s.stageCompanion, s.commitCompanion, s.retire);
  for (const [src, s] of artifacts) plan("artifacts", src, s.stageArtifacts, s.commitArtifacts, s.retire);
  check(!backups.size && !staged.size, "unmatched backup or staging evidence");
  for (const [src, s] of inplaceOps) {
    for (const path of [src, s.stage.tmpPath]) {
      for (let p = path; p !== dirname(p); p = dirname(p)) check(!paths.has(p), `overlapping in-place path: ${path}`);
    }
  }
  return actions;
}
