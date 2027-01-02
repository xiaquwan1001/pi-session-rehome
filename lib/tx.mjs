/**
 * Transaction store + write-ahead journal + recovery decision table (design §6.6 / D2).
 *
 * Layout: <state-dir>/tx/<txid>/{meta.json,journal.jsonl,headers/}
 * Every journal record is appended and fsynced BEFORE the filesystem change it describes.
 */
import {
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
  writeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import {
  appendLineFsync,
  fsyncDirSafe,
  hashFileSha256,
  RehomeError,
  writeAll,
  writeReplacedRange,
} from "./fsutil.mjs";
import { pathsEqual, resolvePath } from "./paths.mjs";
import { planMoveRollback } from "./recovery.mjs";

export const TX_SCHEMA = "pi-session-rehome.tx/v1";

export class RecoverDecisionError extends Error {
  constructor(message, { txid = null, journalPath = null } = {}) {
    super(message);
    this.name = "RecoverDecisionError";
    this.exitCode = 6;
    this.code = "recover-cannot-decide";
    this.txid = txid;
    this.journalPath = journalPath;
  }
}

export function createTxId(now = Date.now(), pid = process.pid) {
  return `${new Date(now).toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${pid}-${randomBytes(3).toString("hex")}`;
}

export function txDirFor(stateDir, txid) {
  return join(stateDir, "tx", txid);
}

export function createTx({ stateDir, txid, meta, beginEvent = null }) {
  const txDir = txDirFor(stateDir, txid);
  mkdirSync(join(txDir, "headers"), { recursive: true });
  const metaPath = join(txDir, "meta.json");
  const tmpPath = `${metaPath}.tmp`;
  const fd = openSync(tmpPath, "wx");
  try {
    writeAll(fd, Buffer.from(JSON.stringify({ schema: TX_SCHEMA, txid, ...meta }, null, 2) + "\n", "utf8"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, metaPath);
  fsyncDirSafe(txDir);
  const journalPath = join(txDir, "journal.jsonl");
  const initialLine = beginEvent
    ? `${JSON.stringify({ ...beginEvent, at: new Date().toISOString() })}\n`
    : "";
  const jfd = openSync(journalPath, "wx");
  try {
    if (initialLine) writeAll(jfd, Buffer.from(initialLine, "utf8"));
    fsyncSync(jfd);
  } finally {
    closeSync(jfd);
  }
  fsyncDirSafe(txDir);
  return txDir;
}

export class JournalWriter {
  constructor(txDir) {
    this.txDir = txDir;
    this.journalPath = join(txDir, "journal.jsonl");
  }
  append(event) {
    const record = { ...event, at: new Date().toISOString() };
    appendLineFsync(this.journalPath, JSON.stringify(record) + "\n");
    return record;
  }
}

export function readJournal(txDir) {
  const journalPath = join(txDir, "journal.jsonl");
  let text = "";
  try {
    text = readFileSync(journalPath, "utf8");
  } catch {
    return { events: [], torn: true, tornLine: 1, missing: true, journalPath };
  }
  const events = [];
  let torn = false;
  let tornLine = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || typeof parsed.event !== "string") {
        torn = true;
        tornLine = i + 1;
        break;
      }
      events.push(parsed);
    } catch {
      torn = true;
      tornLine = i + 1;
      break;
    }
  }
  return { events, torn, tornLine, missing: false, journalPath };
}

export function loadTxMeta(txDir) {
  try {
    return JSON.parse(readFileSync(join(txDir, "meta.json"), "utf8"));
  } catch {
    return null;
  }
}

export function updateTxMeta(txDir, patch) {
  const metaPath = join(txDir, "meta.json");
  const current = loadTxMeta(txDir);
  if (!current) return null;
  const next = { ...current, ...patch };
  const tmpPath = `${metaPath}.tmp`;
  const fd = openSync(tmpPath, "w");
  try {
    writeAll(fd, Buffer.from(JSON.stringify(next, null, 2) + "\n", "utf8"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, metaPath);
  fsyncDirSafe(txDir);
  return next;
}

export function listTxDirs(stateDir) {
  const txRoot = join(stateDir, "tx");
  let entries;
  try {
    entries = readdirSync(txRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

export function listUnfinishedTx(stateDir) {
  const out = [];
  for (const txid of listTxDirs(stateDir)) {
    const txDir = txDirFor(stateDir, txid);
    const { events, torn, missing, journalPath } = readJournal(txDir);
    const done = events.some((e) => e.event === "done");
    if (!done) out.push({ txid, path: txDir, torn, missing, journalPath });
  }
  return out;
}

const KNOWN_EVENTS = new Set([
  "begin",
  "stage",
  "bucket-created",
  "header-backup",
  "commit-file",
  "stage-companion",
  "companion-file-staged",
  "commit-companion",
  "inplace-stage",
  "inplace-commit",
  "stage-artifacts",
  "artifact-file-staged",
  "commit-artifacts",
  "retire-source",
  "retire-source-companion",
  "retire-source-artifacts",
  "remove-refused",
  "remove-source",
  "remove-source-companion",
  "remove-source-artifacts",
  "done",
  "recovered",
  "rollback-begin",
  "rollback-file",
  "rollback-nested",
  "rollback-inplace",
  "rollback-dir",
  "rollback-done",
  "partial-rollback",
  "rollback-refused",
]);

function origHeaderBytesFor(ev, txDir) {
  let bytes = null;
  if (typeof ev.origHeaderBytes === "string" && ev.origHeaderBytes.length > 0) {
    bytes = Buffer.from(ev.origHeaderBytes, "base64");
  } else if (ev.origHeaderBytesFile) {
    try {
      bytes = readFileSync(join(txDir, ev.origHeaderBytesFile));
    } catch {
      return null;
    }
  }
  if (!bytes) return null;
  if (typeof ev.origHeaderBytesSha256 === "string" && ev.origHeaderBytesSha256) {
    if (createHash("sha256").update(bytes).digest("hex") !== ev.origHeaderBytesSha256) return null;
  }
  return bytes;
}

function removePathSafe(path) {
  if (!path) return;
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
    error.exitCode = 6;
    error.code = "recover-remove-failed";
    throw error;
  }
}

function removeFileSafe(path) {
  if (!path) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
    error.exitCode = 6;
    error.code = "recover-remove-failed";
    throw error;
  }
}

/**
 * Recover an unfinished transaction following the §6.6 decision table:
 *   branches:
 *     commit-file-without-commit-companion : staged/committed file but companion not committed
 *     stage-without-commit-file            : only tmp/staging written, nothing committed
 *     commit-file-without-remove-source    : target committed, source still present
 *     commit-companion-without-remove-source-companion : companion committed, source companion still present
 *     remove-source-without-done           : removals started, done not written
 *     cannot-decide                        : torn journal / missing key events (throws RecoverDecisionError)
 * Policy (deterministic, never guesses):
 *   - no remove-source* event seen yet => preflight the whole tx, restore retired sources, roll back verified outputs
 *   - any remove-source* event seen      => complete pending source removals and write done
 * Every recovery result records the branches it matched for auditability.
 */
export function recoverTx(txDir, { txid = null, cleanup = true } = {}) {
  const resolvedTxid = txid ?? txDir.split("/").pop();
  const { events, torn, tornLine, missing, journalPath } = readJournal(txDir);
  if (torn || missing) {
    throw new RecoverDecisionError(
      `cannot recover tx ${resolvedTxid}: journal is ${missing ? "missing" : `torn at line ${tornLine}`} (${journalPath})`,
      { txid: resolvedTxid, journalPath },
    );
  }
  if (events.some((e) => e.event === "done")) {
    return { txid: resolvedTxid, action: "none", status: "done", branches: [], details: [] };
  }
  if (events.length === 0) {
    throw new RecoverDecisionError(`cannot recover tx ${resolvedTxid}: empty journal (${journalPath})`, {
      txid: resolvedTxid,
      journalPath,
    });
  }
  const refusedEvents = events.filter((e) => e.event === "remove-refused");
  if (refusedEvents.length > 0) {
    // Post-commit source drift was detected: both source and committed target were preserved
    // on purpose. Recovery must never delete either side; surface it for manual reconciliation.
    return {
      txid: resolvedTxid,
      action: "none",
      status: "removal-refused",
      branches: ["remove-refused"],
      details: refusedEvents.map((e) => `remove-refused:${e.sourcePath ?? e.sourceDir ?? "unknown"}`),
    };
  }

  const files = new Map(); // sourcePath -> state
  const companions = new Map(); // sourceDir -> state
  const artifacts = new Map(); // sourceDir -> state
  const stagingDirs = new Set();
  const tmpFiles = new Set();
  const createdBuckets = new Set();
  const inplaceOps = new Map(); // sourcePath -> { stage, commit }
  const inplaceBackups = new Map(); // source/target path -> header-backup event

  const fail = (message) => {
    throw new RecoverDecisionError(`cannot recover tx ${resolvedTxid}: ${message} (${journalPath})`, {
      txid: resolvedTxid,
      journalPath,
      branches: ["cannot-decide"],
    });
  };

  const anyRemoval =
    events.some(
      (e) =>
        e.event === "remove-source" ||
        e.event === "remove-source-companion" ||
        e.event === "remove-source-artifacts",
    );
  const record = (st, key, ev) => {
    if (!anyRemoval && st[key]) fail(`duplicate ${ev.event} event`);
    st[key] = ev;
  };
  for (const ev of events) {
    if (!KNOWN_EVENTS.has(ev.event)) fail(`unknown journal event "${ev.event}"`);
    switch (ev.event) {
      case "begin":
      case "companion-file-staged":
      case "artifact-file-staged":
      case "recovered":
      case "rollback-inplace":
        break;
      case "header-backup": {
        if (ev.inplace) {
          if (ev.sourcePath) inplaceBackups.set(ev.sourcePath, ev);
          if (ev.targetPath) inplaceBackups.set(ev.targetPath, ev);
        }
        break;
      }
      case "inplace-stage": {
        if (!ev.sourcePath || !ev.tmpPath) fail("inplace-stage event missing paths");
        const targetPath = ev.targetPath ?? ev.sourcePath;
        if (targetPath !== ev.sourcePath) {
          fail(`inplace-stage targetPath differs from sourcePath (${ev.sourcePath})`);
        }
        const st = inplaceOps.get(ev.sourcePath) ?? {};
        record(st, "stage", ev);
        inplaceOps.set(ev.sourcePath, st);
        tmpFiles.add(ev.tmpPath);
        break;
      }
      case "inplace-commit": {
        if (!ev.sourcePath) fail("inplace-commit event missing sourcePath");
        const st = inplaceOps.get(ev.sourcePath);
        if (!st || !st.stage) fail(`inplace-commit without inplace-stage for ${ev.sourcePath}`);
        record(st, "commit", ev);
        break;
      }
      case "bucket-created": {
        if (ev.dir) createdBuckets.add(ev.dir);
        break;
      }
      case "stage": {
        if (!ev.sourcePath || !ev.targetPath || !ev.tmpPath) fail("stage event missing paths");
        const st = files.get(ev.sourcePath) ?? {};
        record(st, "stage", ev);
        files.set(ev.sourcePath, st);
        tmpFiles.add(ev.tmpPath);
        break;
      }
      case "retire-source": {
        if (!ev.sourcePath || !ev.targetPath || !ev.quarantinePath) fail("retire-source event missing paths");
        const st = files.get(ev.sourcePath);
        if (!st || !st.commitFile) fail(`retire-source without commit-file for ${ev.sourcePath}`);
        record(st, "retire", ev);
        break;
      }
      case "commit-file": {
        if (!ev.sourcePath || !ev.targetPath) fail("commit-file event missing paths");
        const st = files.get(ev.sourcePath);
        if (!st || !st.stage) fail(`commit-file without stage for ${ev.sourcePath}`);
        record(st, "commitFile", ev);
        break;
      }
      case "remove-source": {
        if (!ev.sourcePath) fail("remove-source event missing sourcePath");
        const st = files.get(ev.sourcePath);
        if (!st || !st.commitFile) fail(`remove-source without commit-file for ${ev.sourcePath}`);
        st.removeSource = ev;
        break;
      }
      case "stage-companion": {
        if (!ev.sourceDir || !ev.targetDir || !ev.stagingDir) fail("stage-companion event missing dirs");
        const st = companions.get(ev.sourceDir) ?? {};
        record(st, "stageCompanion", ev);
        companions.set(ev.sourceDir, st);
        stagingDirs.add(ev.stagingDir);
        break;
      }
      case "retire-source-companion": {
        if (!ev.sourceDir || !ev.targetDir || !ev.quarantineDir) fail("retire-source-companion event missing dirs");
        const st = companions.get(ev.sourceDir);
        if (!st || !st.commitCompanion) fail(`retire-source-companion without commit-companion for ${ev.sourceDir}`);
        record(st, "retire", ev);
        break;
      }
      case "commit-companion": {
        if (!ev.sourceDir || !ev.targetDir) fail("commit-companion event missing dirs");
        const st = companions.get(ev.sourceDir);
        if (!st || !st.stageCompanion) fail(`commit-companion without stage-companion for ${ev.sourceDir}`);
        record(st, "commitCompanion", ev);
        break;
      }
      case "remove-source-companion": {
        if (!ev.sourceDir) fail("remove-source-companion event missing sourceDir");
        const st = companions.get(ev.sourceDir);
        if (!st || !st.commitCompanion) fail(`remove-source-companion without commit-companion for ${ev.sourceDir}`);
        st.removeSourceCompanion = ev;
        break;
      }
      case "stage-artifacts": {
        if (!ev.sourceDir || !ev.targetDir || !ev.stagingDir) fail("stage-artifacts event missing dirs");
        const st = artifacts.get(ev.sourceDir) ?? {};
        record(st, "stageArtifacts", ev);
        artifacts.set(ev.sourceDir, st);
        stagingDirs.add(ev.stagingDir);
        break;
      }
      case "retire-source-artifacts": {
        if (!ev.sourceDir || !ev.targetDir || !ev.quarantineDir) fail("retire-source-artifacts event missing dirs");
        const st = artifacts.get(ev.sourceDir);
        if (!st || !st.commitArtifacts) fail(`retire-source-artifacts without commit-artifacts for ${ev.sourceDir}`);
        record(st, "retire", ev);
        break;
      }
      case "commit-artifacts": {
        if (!ev.sourceDir || !ev.targetDir) fail("commit-artifacts event missing dirs");
        const st = artifacts.get(ev.sourceDir);
        if (!st || !st.stageArtifacts) fail(`commit-artifacts without stage-artifacts for ${ev.sourceDir}`);
        record(st, "commitArtifacts", ev);
        break;
      }
      case "remove-source-artifacts": {
        if (!ev.sourceDir) fail("remove-source-artifacts event missing sourceDir");
        const st = artifacts.get(ev.sourceDir);
        if (!st || !st.commitArtifacts) fail(`remove-source-artifacts without commit-artifacts for ${ev.sourceDir}`);
        st.removeSourceArtifacts = ev;
        break;
      }
      default:
        fail(`unsupported event "${ev.event}" in unfinished journal`);
    }
  }

  const branches = [];
  for (const [, st] of files) {
    if (st.stage && !st.commitFile) branches.push("stage-without-commit-file");
    if (st.commitFile && st.retire && !st.removeSource) branches.push("retire-source-without-remove-source");
    if (st.commitFile && !st.removeSource) branches.push("commit-file-without-remove-source");
  }
  for (const [, st] of companions) {
    if (st.stageCompanion && !st.commitCompanion) {
      branches.push("commit-file-without-commit-companion");
    }
    if (st.commitCompanion && st.retire && !st.removeSourceCompanion) {
      branches.push("retire-companion-without-remove-source-companion");
    }
    if (st.commitCompanion && !st.removeSourceCompanion) {
      branches.push("commit-companion-without-remove-source-companion");
    }
  }
  for (const [, st] of artifacts) {
    if (st.stageArtifacts && !st.commitArtifacts) branches.push("stage-artifacts-without-commit-artifacts");
    if (st.commitArtifacts && !st.removeSourceArtifacts) {
      branches.push("commit-artifacts-without-remove-source-artifacts");
    }
  }
  for (const [, st] of inplaceOps) {
    if (st.stage && !st.commit) branches.push("inplace-stage-without-commit");
    if (st.commit) branches.push("inplace-commit-without-done");
  }

  if (anyRemoval) branches.push("remove-source-without-done");
  const uniqueBranches = [...new Set(branches)];

  const writer = new JournalWriter(txDir);
  const details = [];

  if (!anyRemoval) {
    // No mutation (including restoring quarantines or clearing tmp) until the whole
    // transaction passes. This is not a lock against concurrent external writers.
    let moves;
    try {
      moves = planMoveRollback({
        meta: loadTxMeta(txDir), txid: resolvedTxid, events, files, companions, artifacts, createdBuckets, inplaceOps,
      });
    } catch (error) {
      fail(error.message);
    }
    const inplacePlans = [];
    for (const [sourcePath, st] of inplaceOps) {
      const targetPath = st.stage.targetPath ?? sourcePath;
      const tmpPath = st.stage.tmpPath;
      if (!st.commit) {
        inplacePlans.push({ action: "tmp", sourcePath, targetPath, tmpPath });
        continue;
      }
      const backup = inplaceBackups.get(targetPath) ?? inplaceBackups.get(sourcePath);
      if (!backup) fail(`inplace-commit without header-backup for ${sourcePath}`);
      if (!existsSync(targetPath)) fail(`inplace target missing during recovery: ${targetPath}`);
      const actualSha = hashFileSha256(targetPath);
      if (st.commit.writtenSha256 && backup.writtenSha256 && st.commit.writtenSha256 !== backup.writtenSha256) {
        fail(`conflicting inplace hashes for ${sourcePath}`);
      }
      const expectedWritten = st.commit.writtenSha256 ?? backup.writtenSha256;
      const originalSha = backup.sourceSha256 ?? null;
      if (expectedWritten && actualSha === expectedWritten) {
        const origBytes = origHeaderBytesFor(backup, txDir);
        if (!origBytes) fail(`inplace recovery missing original header bytes for ${sourcePath}`);
        if (
          !Number.isInteger(backup.headerByteStart) ||
          !Number.isInteger(backup.headerByteEnd) ||
          backup.headerByteStart < 0 ||
          backup.headerByteEnd < backup.headerByteStart ||
          backup.headerByteEnd > statSync(targetPath).size
        ) {
          fail(`inplace recovery has corrupt header range for ${sourcePath}`);
        }
        const restoredSize = statSync(targetPath).size - backup.headerByteEnd + backup.headerByteStart + origBytes.length;
        if (typeof backup.sourceSize === "number" && restoredSize !== backup.sourceSize) {
          fail(`inplace recovery restored size mismatch for ${sourcePath}`);
        }
        inplacePlans.push({
          action: "restore",
          sourcePath,
          targetPath,
          tmpPath,
          backup,
          origBytes,
        });
      } else if (originalSha && actualSha === originalSha) {
        // commit event recorded but the rename never happened; original bytes are intact.
        inplacePlans.push({ action: "noop", sourcePath, targetPath, tmpPath });
      } else {
        fail(`inplace target modified after commit (cannot decide): ${targetPath}`);
      }
    }
    let inplaceRestoreIndex = 0;
    for (const plan of inplacePlans) {
      if (plan.action !== "restore") continue;
      plan.restoreTmp = join(dirname(plan.targetPath), `.rehome-recover-${resolvedTxid}-inplace-${inplaceRestoreIndex++}.tmp`);
      if (lstatSync(plan.restoreTmp, { throwIfNoEntry: false })) fail(`inplace restore tmp occupied: ${plan.restoreTmp}`);
    }
    for (const { kind, source, restore } of moves) {
      if (!restore) continue;
      renameSync(restore, source);
      fsyncDirSafe(dirname(source));
      details.push(`restore-retired-${kind}:${source}`);
    }
    for (const { kind, source, output, committed } of moves) {
      if (!output) continue;
      if (!existsSync(source)) fail(`source disappeared during recovery: ${source}`);
      if (kind === "file") removeFileSafe(output);
      else removePathSafe(output);
      if (committed) details.push(`rollback-${kind}:${output}`);
    }
    for (const dir of createdBuckets) {
      try {
        if (existsSync(dir) && readdirSync(dir).length === 0) {
          rmdirSync(dir);
          details.push(`rollback-empty-bucket:${dir}`);
        }
      } catch {
        // best-effort cleanup of empty target bucket
      }
    }
    for (const plan of inplacePlans) {
      if (plan.action === "tmp") {
        removeFileSafe(plan.tmpPath);
        details.push(`rollback-inplace-tmp:${plan.tmpPath}`);
        continue;
      }
      if (plan.action === "noop") {
        details.push(`rollback-inplace-noop:${plan.targetPath}`);
        removeFileSafe(plan.tmpPath);
        continue;
      }
      const { backup, origBytes, targetPath, tmpPath, sourcePath, restoreTmp } = plan;
      const mode = statSync(targetPath).mode & 0o7777;
      writeReplacedRange({
        srcPath: targetPath,
        dstPath: restoreTmp,
        headerStart: backup.headerByteStart,
        headerEnd: backup.headerByteEnd,
        replacementBytes: origBytes,
        mode,
        atimeMs: backup.sourceAtimeMs ?? backup.sourceMtimeMs ?? null,
        mtimeMs: backup.sourceMtimeMs ?? null,
      });
      if (typeof backup.sourceSize === "number" && statSync(restoreTmp).size !== backup.sourceSize) {
        rmSync(restoreTmp, { force: true });
        fail(`inplace recovery restored size mismatch for ${sourcePath}`);
      }
      renameSync(restoreTmp, targetPath);
      fsyncDirSafe(dirname(targetPath));
      details.push(`rollback-inplace:${targetPath}`);
      removeFileSafe(tmpPath);
    }
    writer.append({ event: "recovered", txid: resolvedTxid, action: "rollback", branches: uniqueBranches, details });
    writer.append({ event: "done", txid: resolvedTxid, recovered: true, action: "rollback" });
    return { txid: resolvedTxid, action: "rollback", status: "recovered", branches: uniqueBranches, details };
  }

  // Complete: source removal started; finish all committed targets and pending removals.
  for (const [sourcePath, st] of files) {
    if (!st.commitFile) fail(`remove-source started before all files committed (${sourcePath})`);
    const targetPath = st.commitFile.targetPath ?? st.stage.targetPath;
    if (!existsSync(targetPath)) fail(`committed target missing during complete recovery: ${targetPath}`);
    if (st.retire) {
      const q = st.retire.quarantinePath;
      if (!st.removeSource) {
        writer.append({
          event: "remove-source",
          txid: resolvedTxid,
          sourcePath,
          targetPath,
          quarantinePath: q,
          recovered: true,
        });
      }
      if (q && existsSync(q)) {
        removeFileSafe(q);
        details.push(`complete-remove-retired-file:${q}`);
      }
      // Never delete sourcePath here: after atomic retirement any file at sourcePath is new data.
    } else if (existsSync(sourcePath)) {
      if (!st.removeSource) {
        writer.append({ event: "remove-source", txid: resolvedTxid, sourcePath, targetPath, recovered: true });
      }
      removeFileSafe(sourcePath);
      details.push(`complete-remove-source:${sourcePath}`);
    }
    removeFileSafe(st.stage.tmpPath);
  }
  for (const [sourceDir, st] of companions) {
    if (st.commitCompanion) {
      const targetDir = st.commitCompanion.targetDir;
      if (!existsSync(targetDir)) fail(`committed companion target missing: ${targetDir}`);
      if (st.retire) {
        const q = st.retire.quarantineDir;
        if (!st.removeSourceCompanion) {
          writer.append({
            event: "remove-source-companion",
            txid: resolvedTxid,
            sourceDir,
            targetDir,
            quarantineDir: q,
            recovered: true,
          });
        }
        if (q && existsSync(q)) {
          removePathSafe(q);
          details.push(`complete-remove-retired-companion:${q}`);
        }
      } else if (existsSync(sourceDir)) {
        if (!st.removeSourceCompanion) {
          writer.append({
            event: "remove-source-companion",
            txid: resolvedTxid,
            sourceDir,
            targetDir,
            recovered: true,
          });
        }
        removePathSafe(sourceDir);
        details.push(`complete-remove-source-companion:${sourceDir}`);
      }
    }
    if (st.stageCompanion?.stagingDir) removePathSafe(st.stageCompanion.stagingDir);
  }
  for (const [sourceDir, st] of artifacts) {
    if (st.commitArtifacts) {
      const targetDir = st.commitArtifacts.targetDir;
      if (!existsSync(targetDir)) fail(`committed artifacts target missing: ${targetDir}`);
      if (st.retire) {
        const q = st.retire.quarantineDir;
        if (!st.removeSourceArtifacts) {
          writer.append({
            event: "remove-source-artifacts",
            txid: resolvedTxid,
            sourceDir,
            targetDir,
            quarantineDir: q,
            recovered: true,
          });
        }
        if (q && existsSync(q)) {
          removePathSafe(q);
          details.push(`complete-remove-retired-artifacts:${q}`);
        }
      } else if (existsSync(sourceDir)) {
        if (!st.removeSourceArtifacts) {
          writer.append({
            event: "remove-source-artifacts",
            txid: resolvedTxid,
            sourceDir,
            targetDir,
            recovered: true,
          });
        }
        removePathSafe(sourceDir);
        details.push(`complete-remove-source-artifacts:${sourceDir}`);
      }
    }
    if (st.stageArtifacts?.stagingDir) removePathSafe(st.stageArtifacts.stagingDir);
  }
  for (const [sourcePath, st] of inplaceOps) {
    const targetPath = st.stage.targetPath ?? sourcePath;
    if (st.commit) {
      if (!existsSync(targetPath)) fail(`committed inplace target missing: ${targetPath}`);
      details.push(`complete-inplace:${targetPath}`);
    }
    removeFileSafe(st.stage.tmpPath);
  }
  for (const dir of stagingDirs) removePathSafe(dir);
  for (const tmp of tmpFiles) removeFileSafe(tmp);
  writer.append({ event: "recovered", txid: resolvedTxid, action: "complete", branches: uniqueBranches, details });
  writer.append({ event: "done", txid: resolvedTxid, recovered: true, action: "complete" });
  return { txid: resolvedTxid, action: "complete", status: "recovered", branches: uniqueBranches, details };
}

function txSessionsDir(txDir) {
  const meta = loadTxMeta(txDir);
  if (meta && typeof meta.sessionsDir === "string" && meta.sessionsDir) return meta.sessionsDir;
  const { events } = readJournal(txDir);
  const begin = events.find((e) => e.event === "begin" && typeof e.sessionsDir === "string");
  return begin ? begin.sessionsDir : null;
}

/** Recover every unfinished tx under stateDir. Returns array of results.
 * When `sessionsDir` is supplied, transactions belonging to a different sessions tree
 * (shared stateDir across agent dirs) are skipped. */
export function recoverUnfinished(stateDir, { sessionsDir = null } = {}) {
  const results = [];
  for (const item of listUnfinishedTx(stateDir)) {
    if (sessionsDir) {
      const owner = txSessionsDir(item.path);
      if (owner && !pathsEqual(resolvePath(owner), resolvePath(sessionsDir))) continue;
    }
    const journal = readJournal(item.path);
    if (!journal.torn && !journal.missing && journal.events.length === 0) {
      // A tx directory with an empty journal recorded no filesystem operation yet.
      // Quarantine it instead of blocking every future apply forever.
      const quarantineRoot = join(resolvePath(stateDir), "quarantine");
      mkdirSync(quarantineRoot, { recursive: true });
      const quarantinePath = join(quarantineRoot, `${item.txid}-${Date.now()}`);
      renameSync(item.path, quarantinePath);
      fsyncDirSafe(quarantineRoot);
      results.push({
        txid: item.txid,
        action: "quarantine",
        status: "quarantined",
        branches: ["empty-journal"],
        details: [`quarantined-empty-journal:${quarantinePath}`],
      });
      continue;
    }
    const result = recoverTx(item.path, { txid: item.txid });
    results.push(result);
  }
  return results;
}

export function isTxFinished(txDir) {
  const { events, torn, missing } = readJournal(txDir);
  return !torn && !missing && events.some((e) => e.event === "done");
}
