import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { runApply } from "../lib/apply.mjs";
import { parseCliMappings } from "../lib/mapping.mjs";
import { readJournal, recoverTx, txDirFor } from "../lib/tx.mjs";
import { diffSnapshots, snapshotTree } from "../lib/snapshot.mjs";

function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-removal-window-"));
  const fx = buildMigrateFixture(root, options);
  const paths = { agentDir: fx.agentDir, sessionsDir: fx.sessionsDir, stateDir: fx.stateDir, customSessionDir: null };
  const liveOptions = {
    env: {},
    homeDir: fx.home,
    procDir: fx.noProcDir,
    hubDir: fx.noHubDir,
    piWebDir: fx.noWebDir,
    panSyncDir: fx.noPanDir,
  };
  const mappings = parseCliMappings([{ from: fx.oldCwd, to: fx.newCwd, mode: "exact" }]);
  return { root, fx, paths, liveOptions, mappings };
}

function applyWithHooks(fx, paths, liveOptions, mappings, hooks = {}, extra = {}) {
  return runApply({
    options: {
      yes: true,
      ignoreFresh: true,
      mode: "move",
      backup: "header",
      _testHooks: hooks,
      ...extra,
    },
    paths,
    liveOptions,
    mappings,
  });
}

function applyExpectingDrift(fx, paths, liveOptions, mappings, hooks, extra = {}) {
  let error = null;
  let outcome = null;
  try {
    outcome = applyWithHooks(fx, paths, liveOptions, mappings, hooks, extra);
  } catch (e) {
    error = e;
  }
  assert.ok(error, `expected apply to refuse destructive removal (outcome=${JSON.stringify(outcome?.result?.status ?? null)})`);
  assert.equal(error.exitCode, 6, `${error.message}`);
  assert.equal(error.code, "source-drift-after-commit", `${error.message}`);
  assert.ok(error.txid, "drift error reports txid");
  return error;
}

function targetPaths(fx) {
  return {
    top: join(fx.sessionsDir, fx.newBucket, fx.parentFileName),
    companion: join(fx.sessionsDir, fx.newBucket, "2026-01-01T00-00-00-000Z_sess-parent"),
    artifacts: join(fx.sessionsDir, fx.newBucket, "subagent-artifacts"),
  };
}

function hiddenLeftovers(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith(".rehome-"));
}

// Interrupt the writer, not a reconstructed journal. Snapshot after fault injection,
// before apply's catch (including any attempt to undo retirement) and the next apply.
const delta = '{"type":"message","text":"only-after-commit"}\n';
function interrupted(t, { change, copies = 0, retire = false, reverse = false, backup = "header" } = {}) {
  const { root, fx, paths, liveOptions, mappings } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (reverse) renameSync(fx.childPath, join(fx.sessionsDir, fx.oldBucket, "0_child.jsonl"));
  const rel = join("run-0", "J.jsonl");
  const verbatimBytes = JSON.stringify({ type: "session", id: "J", cwd: fx.staysCwd }) + "\n";
  writeFileSync(join(fx.companionDir, rel), verbatimBytes);
  const targets = targetPaths(fx);
  const sessions = () => snapshotTree(fx.sessionsDir);
  const tx = () => snapshotTree(join(fx.stateDir, "tx"));
  const count = () => Object.entries(snapshotTree(root)).filter(([p, e]) =>
    e.type === "file" && readFileSync(join(root, p)).includes(delta)).length;
  const original = sessions();
  let before;
  const interrupt = ({ journal, op, quarantine }) => {
    if (retire && op.kind !== "artifacts") return;
    const { events, torn } = readJournal(journal.txDir);
    assert.equal(torn, false);
    assert.equal(events.at(-1).event, retire ? "retire-source-artifacts" : "commit-artifacts");
    const files = events.filter((e) => e.event === "commit-file");
    const ids = ["sess-parent", "sess-child"];
    assert.deepEqual(files.map((e) => e.sessionId), reverse ? ids.reverse() : ids);
    const nested = join(targets.companion, "run-0", "session.jsonl");
    const verbatim = join(targets.companion, rel);
    const artifact = join(targets.artifacts, "run-0_worker_output.md");
    const backups = events.filter((e) => e.event === "header-backup");
    assert.ok(backups.some((e) => e.scope === "top" && e.targetPath === targets.top && e.writtenSha256));
    assert.ok(backups.some((e) => e.scope === "nested" && e.targetPath === nested && e.writtenSha256));
    assert.ok(!backups.some((e) => e.targetPath === verbatim));
    assert.equal(readFileSync(verbatim, "utf8"), verbatimBytes);
    assert.ok(readFileSync(nested, "utf8").includes(fx.newCwd));
    assert.ok(existsSync(artifact));
    assert.equal(count(), 0);
    change?.({ ...targets, nested, verbatim, artifact, files, fx, quarantine });
    assert.equal(count(), copies);
    before = { sessions: sessions(), tx: tx(), txDir: journal.txDir };
    throw new Error("interrupt after commit");
  };
  let error;
  try {
    applyWithHooks(fx, paths, liveOptions, mappings, retire ? { afterRetire: interrupt } : { beforeRemovals: interrupt }, { backup });
  } catch (e) { error = e; }
  assert.ok(before, error?.message ?? "did not reach interruption");
  assert.equal(error.exitCode, 6);
  if (!change) {
    assert.equal(error.recovery?.action, "rollback", error.recoveryError?.message);
    assert.deepEqual(diffSnapshots(original, sessions()), []);
    assert.equal(recoverTx(before.txDir).status, "done");
    assert.equal(applyWithHooks(fx, paths, liveOptions, mappings).result.status, "applied");
    return;
  }
  const preserved = () => {
    assert.equal(count(), copies, "unique delta preserved");
    assert.deepEqual(sessions(), before.sessions);
    assert.deepEqual(tx(), before.tx);
  };
  preserved();
  assert.equal(error.recoveryError?.code, "recover-cannot-decide");
  assert.throws(() => recoverTx(before.txDir), { code: "recover-cannot-decide", exitCode: 6 });
  preserved();
  assert.throws(() => applyWithHooks(fx, paths, liveOptions, mappings), { code: "recover-cannot-decide", exitCode: 6 });
  preserved();
}

for (const retire of [false, true]) {
  for (const backup of ["header", "none"]) {
    test(`WAL clean real recovery: retire=${retire}, backup=${backup}`, (t) => interrupted(t, { retire, backup }));
  }
  for (const key of ["top", "verbatim", "nested", "artifact"]) {
    test(`WAL preserve real ${key} append: retire=${retire}`, (t) => interrupted(t, {
      retire, copies: 1, change: (paths) => appendFileSync(paths[key], delta),
    }));
  }
}
for (const [name, change, copies = 0] of [
  ["new file", ({ companion }) => writeFileSync(join(companion, "unique.dat"), delta), 1],
  ["new empty dir", ({ artifacts }) => mkdirSync(join(artifacts, "empty"))],
  ["lost nested file", ({ nested }) => unlinkSync(nested)],
  ["changed same size", ({ artifact }) => writeFileSync(artifact, "# change\n")],
  ["replaced by dir", ({ verbatim }) => { unlinkSync(verbatim); mkdirSync(verbatim); }],
  ["replaced by link", ({ verbatim, fx }) => { unlinkSync(verbatim); symlinkSync(join(fx.companionDir, "run-0", "J.jsonl"), verbatim); }],
  ["missing source companion", ({ fx }) => rmSync(fx.companionDir, { recursive: true })],
  ["changed source artifact", ({ fx }) => writeFileSync(join(fx.artifactsDir, "run-0_worker_output.md"), "# change\n")],
]) {
  test(`WAL refuse real directory drift: ${name}`, (t) => interrupted(t, { change, copies, backup: "none" }));
}
for (const reverse of [false, true]) {
  for (const missing of [0, 1]) {
    for (const copies of [0, 1]) {
      test(`WAL missing source: reverse=${reverse}, index=${missing}, peer append=${copies}`, (t) => interrupted(t, {
        reverse, copies, change: ({ files }) => {
          unlinkSync(files[missing].sourcePath);
          if (copies) appendFileSync(files[1 - missing].targetPath, delta);
        },
      }));
    }
  }
}

test("WAL clean orphan adoption uses the already-migrated parent as owner", (t) => {
  const { root, fx, paths, liveOptions, mappings } = setup({
    includeChild: false, includeCompanion: false, includeOrphan: false, includeArtifacts: false,
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(applyWithHooks(fx, paths, liveOptions, mappings).result.status, "applied");
  const dir = join(fx.sessionsDir, fx.oldBucket, fx.parentFileName.slice(0, -6));
  mkdirSync(dir, { recursive: true });
  const header = { type: "session", version: 3, id: "orphan-nested", cwd: fx.oldCwd, parentSession: fx.parentPath };
  writeFileSync(join(dir, "session.jsonl"), JSON.stringify(header) + "\n");
  const before = snapshotTree(fx.sessionsDir);
  let reached = false;
  const hooks = {
    beforeRemovals({ journal }) {
      const commit = readJournal(journal.txDir).events.at(-1);
      assert.equal(commit.event, "commit-companion");
      assert.equal(commit.sourcePath, targetPaths(fx).top);
      assert.equal(commit.sourceDir, dir);
      assert.ok(commit.residualId);
      reached = true;
      throw new Error("interrupt adoption");
    },
  };
  let error;
  try {
    applyWithHooks(fx, paths, liveOptions, mappings, hooks, { residualSelection: { all: true } });
  } catch (e) { error = e; }
  assert.ok(reached, error?.message);
  assert.equal(error.recovery?.action, "rollback", error.recoveryError?.message);
  assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);
});

test("A6 positive control: normal move still works, leaves no quarantine files, and rollback still restores", () => {
  const { root, fx, paths, liveOptions, mappings } = setup();
  try {
    const originalParent = readFileSync(fx.parentPath);
    const out = applyWithHooks(fx, paths, liveOptions, mappings);
    assert.equal(out.exitCode, 0, JSON.stringify(out.result));
    assert.equal(out.result.status, "applied");
    const targets = targetPaths(fx);
    assert.equal(existsSync(fx.parentPath), false, "top source removed");
    assert.equal(existsSync(fx.companionDir), false, "companion source removed");
    assert.equal(existsSync(fx.artifactsDir), false, "artifacts source removed");
    assert.equal(existsSync(targets.top), true, "top target present");
    assert.equal(existsSync(targets.companion), true, "companion target present");
    assert.equal(existsSync(targets.artifacts), true, "artifacts target present");
    assert.deepEqual(hiddenLeftovers(join(fx.sessionsDir, fx.oldBucket)), [], "no hidden quarantine left in source bucket");

    const rb = runCli(["rollback", "--tx", out.result.txid, ...migrateArgs(fx), "--json"], { env: { HOME: fx.home } });
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    assert.equal(JSON.parse(rb.stdout).status, "rolled-back");
    assert.deepEqual(readFileSync(fx.parentPath), originalParent, "rollback restores original top bytes");
    assert.equal(existsSync(targets.top), false, "rollback removes target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6: append to source session after commit is not lost; apply refuses destructive removal, keeps both ends, rollback reports preserved", () => {
  const { root, fx, paths, liveOptions, mappings } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const appended = '\n{"type":"message","id":"late-append"}\n';
    const error = applyExpectingDrift(fx, paths, liveOptions, mappings, {
      beforeRemovals: () => {
        appendFileSync(fx.parentPath, appended);
      },
    });
    const target = targetPaths(fx).top;
    assert.equal(existsSync(fx.parentPath), true, "source still exists");
    const sourceText = readFileSync(fx.parentPath, "utf8");
    assert.ok(sourceText.includes("late-append"), "late appended bytes preserved in source");
    assert.equal(existsSync(target), true, "committed target still exists");
    assert.equal(readFileSync(target, "utf8").includes("late-append"), false, "target is the pre-drift commit");
    assert.deepEqual(hiddenLeftovers(join(fx.sessionsDir, fx.oldBucket)), [], "quarantine restored, no hidden leftovers");

    const txDir = txDirFor(fx.stateDir, error.txid);
    const journal = readFileSync(join(txDir, "journal.jsonl"), "utf8");
    assert.match(journal, /"event":"retire-source"/);
    assert.match(journal, /"event":"remove-refused"/);
    assert.equal(JSON.parse(readFileSync(join(txDir, "meta.json"), "utf8")).status, "removal-refused");

    const rb = runCli(["rollback", "--tx", error.txid, ...migrateArgs(fx), "--json"], { env: { HOME: fx.home } });
    assert.equal(rb.status, 7, rb.stderr + rb.stdout);
    const rbOut = JSON.parse(rb.stdout);
    assert.equal(rbOut.code, "removal-refused-preserved-both");
    assert.equal(existsSync(fx.parentPath), true, "rollback refusal keeps source");
    assert.equal(existsSync(target), true, "rollback refusal keeps target");
    assert.ok(readFileSync(fx.parentPath, "utf8").includes("late-append"), "rollback refusal did not drop appended bytes");

    // Re-running apply/recover must not delete either side: recovery is a no-op and plan conflicts.
    const again = runCli(
      ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--json"],
      { env: { HOME: fx.home } },
    );
    assert.notEqual(again.status, 0, "re-apply must not silently succeed over drifted source");
    assert.equal(existsSync(fx.parentPath), true, "re-apply did not delete drifted source");
    assert.ok(readFileSync(fx.parentPath, "utf8").includes("late-append"), "re-apply preserved appended bytes");
    assert.equal(existsSync(target), true, "re-apply kept committed target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6: new file or appended file in source companion dir after commit is preserved and refuses removal", () => {
  const { root, fx, paths, liveOptions, mappings } = setup({
    includeCompanion: true,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const lateFile = join(fx.companionDir, "run-0", "late.txt");
    const error = applyExpectingDrift(fx, paths, liveOptions, mappings, {
      beforeRemovals: () => {
        writeFileSync(lateFile, "new companion file\n");
        appendFileSync(fx.transcriptPath, '{"version":1,"recordType":"message","text":"late"}\n');
      },
    });
    const targets = targetPaths(fx);
    assert.equal(existsSync(fx.parentPath), true, "top source restored too (nothing destructively deleted)");
    assert.equal(existsSync(fx.companionDir), true, "source companion dir kept");
    assert.equal(readFileSync(lateFile, "utf8"), "new companion file\n", "new companion file preserved");
    assert.ok(readFileSync(fx.transcriptPath, "utf8").includes('"late"'), "appended transcript bytes preserved");
    assert.equal(existsSync(targets.companion), true, "committed companion target kept");
    assert.deepEqual(hiddenLeftovers(join(fx.sessionsDir, fx.oldBucket)), [], "quarantine restored cleanly");
    const journal = readFileSync(join(txDirFor(fx.stateDir, error.txid), "journal.jsonl"), "utf8");
    assert.match(journal, /unexpected file run-0\/late\.txt/);
    assert.match(journal, /sha256 mismatch \(run-0\/subagent-artifacts\/run-0_worker_transcript\.jsonl\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6: new file in source bucket-level artifacts dir after commit is preserved and refuses removal", () => {
  const { root, fx, paths, liveOptions, mappings } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: true,
    includeOrphan: false,
  });
  try {
    const lateArtifact = join(fx.artifactsDir, "late-output.md");
    applyExpectingDrift(fx, paths, liveOptions, mappings, {
      beforeRemovals: () => {
        writeFileSync(lateArtifact, "# late artifact\n");
      },
    });
    const targets = targetPaths(fx);
    assert.equal(existsSync(fx.artifactsDir), true, "source artifacts dir kept");
    assert.equal(readFileSync(lateArtifact, "utf8"), "# late artifact\n", "late artifact preserved");
    assert.equal(existsSync(targets.artifacts), true, "committed artifacts target kept");
    assert.equal(existsSync(fx.parentPath), true, "top source restored");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 backup policy: source re-created after isolation is kept together with preserved quarantine (nothing deleted)", () => {
  const { root, fx, paths, liveOptions, mappings } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const error = applyExpectingDrift(
      fx,
      paths,
      liveOptions,
      mappings,
      {
        afterRetire: ({ op, source }) => {
          if (op.kind === "file") writeFileSync(source, "reappeared new session bytes\n");
        },
      },
      { backup: "none" },
    );
    const preserved = readdirSync(join(fx.sessionsDir, fx.oldBucket)).filter((n) => n.startsWith(".rehome-"));
    assert.equal(preserved.length, 1, "preserved quarantine retained for manual reconciliation");
    const quarantine = join(fx.sessionsDir, fx.oldBucket, preserved[0]);
    assert.deepEqual(readFileSync(quarantine), fx.parentOriginalBytes, "quarantine keeps original source bytes");
    assert.equal(readFileSync(fx.parentPath, "utf8"), "reappeared new session bytes\n", "new source file kept");
    assert.equal(existsSync(targetPaths(fx).top), true, "target kept");
    const journal = readFileSync(join(txDirFor(fx.stateDir, error.txid), "journal.jsonl"), "utf8");
    assert.match(journal, /source path re-appeared after isolation/);
    assert.match(journal, /"quarantineStillPresent":true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 interruption: failure after atomic retire restores source and rolls back committed target", () => {
  const { root, fx, paths, liveOptions, mappings } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const originalParent = readFileSync(fx.parentPath);
    let error = null;
    try {
      applyWithHooks(fx, paths, liveOptions, mappings, {
        afterRetire: () => {
          throw new Error("simulated crash after retire");
        },
      });
    } catch (e) {
      error = e;
    }
    assert.ok(error, "apply failed");
    assert.equal(error.exitCode, 6);
    assert.ok(error.recovery, "auto recovery ran");
    assert.equal(error.recovery.action, "rollback");
    assert.deepEqual(readFileSync(fx.parentPath), originalParent, "source bytes restored");
    assert.equal(existsSync(targetPaths(fx).top), false, "committed target rolled back");
    assert.deepEqual(hiddenLeftovers(join(fx.sessionsDir, fx.oldBucket)), [], "no quarantine leftovers");
    const journal = readFileSync(join(txDirFor(fx.stateDir, error.txid), "journal.jsonl"), "utf8");
    assert.match(journal, /"event":"retire-source"/);
    assert.match(journal, /"action":"rollback"/);
    assert.match(journal, /"event":"done"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 recover: without a plan, preserve both the retired source and the unverified target", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-retire-"));
  try {
    const txDir = join(root, "tx", "r1");
    mkdirSync(join(txDir, "headers"), { recursive: true });
    const src = join(root, "src", "s.jsonl");
    const tgt = join(root, "dst", "s.jsonl");
    const q = join(root, "src", ".rehome-r1.retired-0");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "dst"), { recursive: true });
    writeFileSync(q, "original source\n");
    writeFileSync(tgt, "committed target\n");
    writeFileSync(join(txDir, "meta.json"), JSON.stringify({ txid: "r1" }));
    writeFileSync(
      join(txDir, "journal.jsonl"),
      [
        { event: "begin", txid: "r1" },
        { event: "stage", txid: "r1", sourcePath: src, targetPath: tgt, tmpPath: join(root, "dst", ".tmp") },
        { event: "commit-file", txid: "r1", sourcePath: src, targetPath: tgt, tmpPath: join(root, "dst", ".tmp") },
        { event: "retire-source", txid: "r1", sourcePath: src, targetPath: tgt, quarantinePath: q },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    const before = snapshotTree(root);
    assert.throws(() => recoverTx(txDir), { code: "recover-cannot-decide", exitCode: 6 });
    assert.deepEqual(snapshotTree(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 recover: complete branch deletes only verified quarantine and never deletes a new source file/dir", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-complete-"));
  try {
    const txDir = join(root, "tx", "r2");
    mkdirSync(join(txDir, "headers"), { recursive: true });
    const src = join(root, "src", "s.jsonl");
    const tgt = join(root, "dst", "s.jsonl");
    const tmp = join(root, "dst", ".rehome-r2.tmp");
    const q = join(root, "src", ".rehome-r2.retired-0");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "dst"), { recursive: true });
    writeFileSync(q, "verified old source\n");
    writeFileSync(src, "new file created at source path\n");
    writeFileSync(tgt, "target\n");
    const compSrc = join(root, "src", "comp");
    const compTgt = join(root, "dst", "comp");
    const compQ = join(root, "src", ".rehome-r2.retired-1");
    writeFileSync(join(txDir, "meta.json"), JSON.stringify({ txid: "r2" }));
    writeFileSync(
      join(txDir, "journal.jsonl"),
      [
        { event: "begin", txid: "r2" },
        { event: "stage", txid: "r2", sourcePath: src, targetPath: tgt, tmpPath: tmp },
        { event: "commit-file", txid: "r2", sourcePath: src, targetPath: tgt, tmpPath: tmp },
        { event: "retire-source", txid: "r2", sourcePath: src, targetPath: tgt, quarantinePath: q },
        { event: "remove-source", txid: "r2", sourcePath: src, targetPath: tgt, quarantinePath: q },
        { event: "stage-companion", txid: "r2", sourceDir: compSrc, targetDir: compTgt, stagingDir: join(root, "dst", ".stage") },
        { event: "commit-companion", txid: "r2", sourceDir: compSrc, targetDir: compTgt, stagingDir: join(root, "dst", ".stage") },
        { event: "retire-source-companion", txid: "r2", sourceDir: compSrc, targetDir: compTgt, quarantineDir: compQ },
        { event: "remove-source-companion", txid: "r2", sourceDir: compSrc, targetDir: compTgt, quarantineDir: compQ },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    mkdirSync(compQ, { recursive: true });
    writeFileSync(join(compQ, "old.txt"), "old comp\n");
    mkdirSync(compTgt, { recursive: true });
    writeFileSync(join(compTgt, "old.txt"), "old comp\n");
    mkdirSync(compSrc, { recursive: true });
    writeFileSync(join(compSrc, "new.txt"), "new comp file\n");

    const res = recoverTx(txDir, { txid: "r2" });
    assert.equal(res.action, "complete");
    assert.equal(existsSync(q), false, "verified quarantine deleted");
    assert.equal(existsSync(compQ), false, "verified companion quarantine deleted");
    assert.equal(readFileSync(src, "utf8"), "new file created at source path\n", "new source file never deleted");
    assert.equal(readFileSync(join(compSrc, "new.txt"), "utf8"), "new comp file\n", "new source dir never deleted");
    assert.equal(existsSync(tgt), true, "committed target kept");
    assert.equal(existsSync(compTgt), true, "committed companion target kept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 docs: rollbackWindow no longer advertises unimplemented --keep-source/--backup copy; CLI rejects both", () => {
  const { root, fx } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const plan = runCli(
      ["plan", "--json", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--fresh-window", "0"],
      { env: { HOME: fx.home } },
    );
    assert.equal(plan.status, 0, plan.stderr);
    assert.match(plan.stderr, /尚未实现/);
    assert.ok(!plan.stderr.includes("请用 --keep-source"), "no promise of unimplemented option");
    const dry = runCli(
      ["apply", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--json"],
      { env: { HOME: fx.home } },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const dryOut = JSON.parse(dry.stdout);
    assert.match(dryOut.rollbackWindow, /尚未实现/);
    assert.ok(!dryOut.rollbackWindow.includes("请用 --keep-source"), "no promise of unimplemented option");
    const backupCopy = runCli(
      ["apply", "--yes", "--ignore-fresh", "--backup", "copy", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd],
      { env: { HOME: fx.home } },
    );
    assert.equal(backupCopy.status, 2, backupCopy.stderr);
    assert.match(backupCopy.stderr, /invalid --backup|expected header\|none/);
    const keepSource = runCli(
      ["apply", "--yes", "--ignore-fresh", "--keep-source", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd],
      { env: { HOME: fx.home } },
    );
    assert.equal(keepSource.status, 2, keepSource.stderr);
    assert.match(keepSource.stderr, /unknown option: --keep-source/);
    assert.equal(existsSync(fx.parentPath), true, "rejected options wrote nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("A6 hook seam is inert for normal CLI runs: no hidden quarantine or test hooks invoked", () => {
  const { root, fx } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const r = runCli(
      ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--json"],
      { env: { HOME: fx.home } },
    );
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, "applied");
    assert.deepEqual(hiddenLeftovers(join(fx.sessionsDir, fx.oldBucket)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
