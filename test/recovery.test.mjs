// No header parser: exercise recovery directly, including the v1 WAL-before-rename window.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotTree } from "../lib/snapshot.mjs";
import { createTx, JournalWriter, readJournal, recoverTx, RecoverDecisionError } from "../lib/tx.mjs";

const delta = '{"type":"message","text":"only-after-commit"}\n';
const sha = (data) => createHash("sha256").update(data).digest("hex");

function fixture(t, order = "A", { stageOnly, pending, retire, noBackup, mismatch } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rehome-wal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  const src = join(sessionsDir, "--a--");
  const dst = join(sessionsDir, "--new-a--");
  mkdirSync(src, { recursive: true });
  mkdirSync(dst);
  const txid = "wal";
  const paths = {};
  const items = [...order].map((sessionId, i) => {
    const body = '\n{"type":"message","text":"original"}\n';
    const original = JSON.stringify({ type: "session", id: sessionId, cwd: "/a" }) + body;
    const written = original.replace('"/a"', '"/new-a"');
    const sourcePath = join(src, `${sessionId}.jsonl`);
    const targetPath = join(dst, `${sessionId}.jsonl`);
    const tmpPath = join(dst, `.rehome-${txid}-${i}.tmp`);
    const quarantinePath = join(src, `.rehome-${txid}.retired-${i}`);
    paths[sessionId] = { sourcePath, targetPath, tmpPath, quarantinePath, original, written };
    writeFileSync(sourcePath, original);
    return {
      status: "move", sessionId, sourcePath, targetPath, sourceSize: original.length,
      hashes: { sourceSha256: sha(original), plannedTargetSha256: sha(written) },
    };
  });
  const txDir = createTx({
    stateDir: join(root, "state"), txid, meta: { sessionsDir, items },
    beginEvent: { event: "begin", txid, sessionsDir },
  });
  const journal = new JournalWriter(txDir);
  for (const sessionId of order) {
    const { sourcePath, targetPath, tmpPath, original, written } = paths[sessionId];
    const file = { txid, sessionId, sourcePath, targetPath, tmpPath };
    journal.append({ event: "stage", ...file });
    writeFileSync(tmpPath, written);
    if (stageOnly === sessionId) continue;
    if (!noBackup) journal.append({
      event: "header-backup", scope: "top", txid, sessionId, sourcePath, targetPath,
      writtenSha256: sha(written), writtenSize: written.length, sourceSize: original.length,
    });
    journal.append({ event: "commit-file", ...file, ...(mismatch ? { writtenSha256: sha(original) } : {}) });
    if (pending !== sessionId) renameSync(tmpPath, targetPath);
  }
  if (retire) {
    const { sourcePath, targetPath, quarantinePath } = paths[retire];
    journal.append({ event: "retire-source", txid, sourcePath, targetPath, quarantinePath, sessionId: retire });
    renameSync(sourcePath, quarantinePath);
  }
  return { root, txDir, journal, ...paths };
}

function unchanged(f, copies = 0) {
  const before = snapshotTree(f.root);
  const count = () => Object.entries(snapshotTree(f.root)).filter(([path, info]) =>
    info.type === "file" && readFileSync(join(f.root, path)).includes(delta)).length;
  assert.equal(count(), copies);
  for (let attempt = 0; attempt < 2; attempt++) {
    let error;
    try { recoverTx(f.txDir); } catch (e) { error = e; }
    assert.equal(count(), copies, "unique delta preserved");
    assert.deepEqual(snapshotTree(f.root), before, "no source, quarantine, target, tmp or tx changes");
    assert.ok(error instanceof RecoverDecisionError, String(error));
    assert.equal(error.exitCode, 6);
  }
}

for (const opts of [{}, { stageOnly: "A" }, { pending: "A" }, { retire: "A" }]) {
  test(`recover clean WAL and retry: ${JSON.stringify(opts)}`, (t) => {
    const f = fixture(t, "A", opts);
    const result = recoverTx(f.txDir);
    assert.equal(result.action, "rollback");
    assert.ok(result.branches.includes(opts.stageOnly ? "stage-without-commit-file" : "commit-file-without-remove-source"));
    if (opts.retire) assert.ok(result.branches.includes("retire-source-without-remove-source"));
    assert.equal(readFileSync(f.A.sourcePath, "utf8"), f.A.original);
    for (const path of [f.A.tmpPath, f.A.quarantinePath, f.A.targetPath]) assert.ok(!existsSync(path));
    assert.deepEqual(readJournal(f.txDir).events.slice(-2).map((e) => e.event), ["recovered", "done"]);
    const before = snapshotTree(f.root);
    assert.equal(recoverTx(f.txDir).action, "none");
    assert.deepEqual(snapshotTree(f.root), before);
  });
}

for (const [name, opts, mutate, copies = 0] of [
  ["actual top backup, no digest on commit", {}, (a) => appendFileSync(a.targetPath, delta), 1],
  ["source replaced at same size", {}, (a) => writeFileSync(a.sourcePath, a.original.replace("original", "modified"))],
  ["unknown legacy output", { noBackup: true }, () => {}],
  ["commit and backup disagree", { mismatch: true }, () => {}],
  ["commit lost both target and tmp", {}, (a) => unlinkSync(a.targetPath)],
  ["unexpected tmp after rename", {}, (a) => writeFileSync(a.tmpPath, delta), 1],
  ["modified pending tmp", { pending: "A" }, (a) => appendFileSync(a.tmpPath, delta), 1],
  ["both source and quarantine", { retire: "A" }, (a) => writeFileSync(a.sourcePath, delta), 1],
  ["modified quarantine", { retire: "A" }, (a) => appendFileSync(a.quarantinePath, delta), 1],
  ["target symlink", {}, (a) => { unlinkSync(a.targetPath); symlinkSync(a.sourcePath, a.targetPath); }],
]) {
  test(`recover refuses: ${name}`, (t) => {
    const f = fixture(t, "A", opts);
    mutate(f.A);
    unchanged(f, copies);
  });
}

for (const order of ["AB", "BA"]) {
  for (const missing of order) {
    test(`recover refuses before touching peers: ${order}, no source ${missing}`, (t) => {
      const f = fixture(t, order);
      unlinkSync(f[missing].sourcePath);
      unchanged(f);
    });
  }
}

for (const opts of [{ retire: "A" }, { pending: "A" }]) {
  test(`late target change preserves earlier quarantine or tmp: ${JSON.stringify(opts)}`, (t) => {
    const f = fixture(t, "AB", opts);
    appendFileSync(f.B.targetPath, delta);
    unchanged(f, 1);
  });
}

// The companion write-ahead record precedes the copy. Check both sides of
// commit-companion without a header parser, including interrupted staging.
function withCompanion(t, committed) {
  const f = fixture(t);
  const metaFile = join(f.txDir, "meta.json");
  const meta = JSON.parse(readFileSync(metaFile));
  const sourceDir = join(meta.sessionsDir, "--a--", "A");
  const targetDir = join(meta.sessionsDir, "--new-a--", "A");
  const stagingDir = join(meta.sessionsDir, "--new-a--", ".rehome-wal.companion-0");
  const relativePath = "keep.txt";
  const bytes = "source companion\n";
  const manifest = [{ relativePath, size: bytes.length, sha256: sha(bytes) }];
  meta.items[0].companionDir = { paired: true, from: sourceDir, to: targetDir, manifest };
  writeFileSync(metaFile, JSON.stringify(meta));
  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, relativePath), bytes);
  const dir = { txid: "wal", sourcePath: f.A.sourcePath, sourceDir, targetDir, stagingDir };
  f.journal.append({ event: "stage-companion", ...dir });
  mkdirSync(stagingDir);
  const targetStagingPath = join(stagingDir, relativePath);
  f.journal.append({ event: "companion-file-staged", txid: "wal", stagingDir, relativePath, targetStagingPath });
  writeFileSync(targetStagingPath, bytes);
  if (committed) {
    f.journal.append({ event: "commit-companion", ...dir });
    renameSync(stagingDir, targetDir);
  }
  return { ...f, sourceDir, stagingDir, targetDir, relativePath, bytes };
}

for (const committed of [false, true]) {
  test(`recover clean companion, committed=${committed}`, (t) => {
    const f = withCompanion(t, committed);
    const result = recoverTx(f.txDir);
    assert.equal(result.action, "rollback");
    assert.ok(result.branches.includes(committed ? "commit-companion-without-remove-source-companion" : "commit-file-without-commit-companion"));
    assert.equal(readFileSync(f.A.sourcePath, "utf8"), f.A.original);
    assert.equal(readFileSync(join(f.sourceDir, f.relativePath), "utf8"), f.bytes);
    for (const path of [f.A.targetPath, f.stagingDir, f.targetDir]) assert.ok(!existsSync(path));
  });
}

test("recover refuses unexpected content during companion staging", (t) => {
  const f = withCompanion(t, false);
  writeFileSync(join(f.stagingDir, "extra"), delta);
  unchanged(f, 1);
});

test("recover refuses a companion committed for a different owner", (t) => {
  const f = withCompanion(t, true);
  const { events, journalPath } = readJournal(f.txDir);
  events.at(-1).sourcePath = f.A.targetPath;
  writeFileSync(journalPath, events.map((e) => JSON.stringify(e) + "\n").join(""));
  unchanged(f);
});

test("remove-source still completes; removal-refused still keeps both ends", (t) => {
  const done = fixture(t);
  done.journal.append({ event: "remove-source", txid: "wal", sourcePath: done.A.sourcePath });
  unlinkSync(done.A.sourcePath);
  assert.equal(recoverTx(done.txDir).action, "complete");
  assert.equal(readFileSync(done.A.targetPath, "utf8"), done.A.written);
  const refused = fixture(t);
  refused.journal.append({ event: "remove-refused", txid: "wal", sourcePath: refused.A.sourcePath });
  const before = snapshotTree(refused.root);
  assert.equal(recoverTx(refused.txDir).status, "removal-refused");
  assert.deepEqual(snapshotTree(refused.root), before);
});
