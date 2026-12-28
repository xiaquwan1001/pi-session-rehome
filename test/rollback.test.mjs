import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { analyzeHeaderFileBasic } from "../lib/header.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-rollback-"));
  const fx = buildMigrateFixture(root, options);
  return { root, fx };
}
function cli(fx, args) {
  return runCli(args, { env: { HOME: fx.home } });
}
function applyOnce(fx) {
  const r = cli(fx, [
    "apply",
    "--yes",
    "--ignore-fresh",
    ...migrateArgs(fx),
    "--from",
    fx.oldCwd,
    "--to",
    fx.newCwd,
    "--json",
  ]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout);
}
function pathsAfter(fx) {
  const newStem = "2026-01-01T00-00-00-000Z_sess-parent";
  return {
    targetTop: join(fx.sessionsDir, fx.newBucket, fx.parentFileName),
    targetCompanion: join(fx.sessionsDir, fx.newBucket, newStem),
    targetNested: join(fx.sessionsDir, fx.newBucket, newStem, "run-0", "session.jsonl"),
    targetTranscript: join(
      fx.sessionsDir,
      fx.newBucket,
      newStem,
      "run-0",
      "subagent-artifacts",
      "run-0_worker_transcript.jsonl",
    ),
    targetArtifacts: join(fx.sessionsDir, fx.newBucket, "subagent-artifacts"),
    targetChild: fx.childPath ? join(fx.sessionsDir, fx.newBucket, basename(fx.childPath)) : null,
  };
}

test("rollback clean: restores original bytes, companion, nested, artifacts; default policy allows clean", () => {
  const { root, fx } = setup();
  try {
    const originalParent = readFileSync(fx.parentPath);
    const originalNested = readFileSync(fx.nestedSessionPath);
    const originalTranscript = readFileSync(fx.transcriptPath);
    const originalArtifactMeta = readFileSync(join(fx.artifactsDir, "run-0_worker_meta.json"));
    const originalChild = readFileSync(fx.childPath);
    const originalTimes = {
      parent: Date.parse("2020-02-01T00:00:00.000Z"),
      child: Date.parse("2020-02-02T00:00:00.000Z"),
      nested: Date.parse("2020-02-03T00:00:00.000Z"),
      transcript: Date.parse("2020-02-04T00:00:00.000Z"),
      artifactMeta: Date.parse("2020-02-05T00:00:00.000Z"),
    };
    const artifactMetaPath = join(fx.artifactsDir, "run-0_worker_meta.json");
    utimesSync(fx.parentPath, new Date(originalTimes.parent), new Date(originalTimes.parent));
    utimesSync(fx.childPath, new Date(originalTimes.child), new Date(originalTimes.child));
    utimesSync(fx.nestedSessionPath, new Date(originalTimes.nested), new Date(originalTimes.nested));
    utimesSync(fx.transcriptPath, new Date(originalTimes.transcript), new Date(originalTimes.transcript));
    utimesSync(artifactMetaPath, new Date(originalTimes.artifactMeta), new Date(originalTimes.artifactMeta));

    const applied = applyOnce(fx);
    const after = pathsAfter(fx);
    assert.equal(existsSync(after.targetTop), true);
    assert.equal(existsSync(fx.parentPath), false);
    assert.equal(Math.round(statSync(after.targetTop).mtimeMs), originalTimes.parent, "apply preserves top mtime");
    assert.equal(Math.round(statSync(after.targetNested).mtimeMs), originalTimes.nested, "apply preserves nested mtime");

    const rb = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    const out = JSON.parse(rb.stdout);
    assert.equal(out.status, "rolled-back");
    assert.equal(out.partial, false);
    assert.ok(out.files.every((f) => f.state === "clean"));

    assert.equal(existsSync(fx.parentPath), true, "source top restored");
    assert.equal(existsSync(after.targetTop), false, "target top removed");
    assert.deepEqual(readFileSync(fx.parentPath), originalParent, "top bytes byte-identical");
    assert.equal(existsSync(fx.childPath), true);
    assert.deepEqual(readFileSync(fx.childPath), originalChild, "child bytes byte-identical");
    assert.equal(existsSync(fx.companionDir), true, "companion dir restored");
    assert.equal(existsSync(after.targetCompanion), false, "target companion removed");
    assert.deepEqual(readFileSync(fx.nestedSessionPath), originalNested, "nested session bytes byte-identical");
    assert.deepEqual(readFileSync(fx.transcriptPath), originalTranscript, "transcript bytes byte-identical");
    assert.equal(existsSync(fx.artifactsDir), true, "artifacts restored");
    assert.equal(existsSync(after.targetArtifacts), false, "target artifacts removed");
    assert.deepEqual(readFileSync(join(fx.artifactsDir, "run-0_worker_meta.json")), originalArtifactMeta);
    assert.equal(Math.round(statSync(fx.parentPath).mtimeMs), originalTimes.parent, "rollback restores top mtime");
    assert.equal(Math.round(statSync(fx.childPath).mtimeMs), originalTimes.child, "rollback restores child mtime");
    assert.equal(Math.round(statSync(fx.nestedSessionPath).mtimeMs), originalTimes.nested, "rollback restores nested mtime");
    assert.equal(Math.round(statSync(fx.transcriptPath).mtimeMs), originalTimes.transcript, "rollback restores transcript mtime");
    assert.equal(Math.round(statSync(join(fx.artifactsDir, "run-0_worker_meta.json")).mtimeMs), originalTimes.artifactMeta, "rollback restores artifact mtime");
    assert.equal(existsSync(fx.orphanDir), true, "orphan untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clean rollback restores read-only top-level and nested session files", () => {
  const { root, fx } = setup();
  try {
    const after = pathsAfter(fx);
    const files = [
      [fx.parentPath, after.targetTop],
      [fx.nestedSessionPath, after.targetNested],
    ].map(([source, target]) => {
      chmodSync(source, 0o400);
      return { source, target, bytes: readFileSync(source) };
    });
    const applied = applyOnce(fx);
    for (const { target } of files) assert.equal(statSync(target).mode & 0o777, 0o400);

    const rb = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    assert.equal(JSON.parse(rb.stdout).status, "rolled-back");
    for (const { source, target, bytes } of files) {
      assert.equal(existsSync(target), false);
      assert.deepEqual(readFileSync(source), bytes);
      assert.equal(statSync(source).mode & 0o777, 0o400);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("E1/D4 append-only golden: default refuses untouched; --rollback-policy append preserves appended bytes and shifts them", () => {
  const { root, fx } = setup();
  try {
    const originalParent = readFileSync(fx.parentPath);
    const originalNested = readFileSync(fx.nestedSessionPath);
    // Fixture itself already has leading blank + malformed line and CRLF before the header.
    const pre = analyzeHeaderFileBasic(fx.parentPath);
    assert.equal(pre.lineStart > 0, true, "fixture has leading bytes before header");
    assert.equal(readFileSync(fx.parentPath).subarray(0, fx.parentOriginalBytes.length).equals(fx.parentOriginalBytes), true);
    const originalParentMtime = Date.parse("2020-03-01T00:00:00.000Z");
    const originalNestedMtime = Date.parse("2020-03-02T00:00:00.000Z");
    utimesSync(fx.parentPath, new Date(originalParentMtime), new Date(originalParentMtime));
    utimesSync(fx.nestedSessionPath, new Date(originalNestedMtime), new Date(originalNestedMtime));

    const applied = applyOnce(fx);
    const after = pathsAfter(fx);
    const writtenAfterApply = readFileSync(after.targetTop);
    const appended = Buffer.from(
      `\n{"type":"message","id":"appended-1","text":"new conversation"}\r\n` +
        `{"type":"message","id":"appended-2","text":"more bytes"}\n`,
      "utf8",
    );
    writeFileSync(after.targetTop, Buffer.concat([writtenAfterApply, appended]));
    const appendedTargetMtimeMs = Math.round(statSync(after.targetTop).mtimeMs);
    assert.ok(appendedTargetMtimeMs > originalParentMtime + 1000, "append advances target mtime");
    const expected = Buffer.concat([originalParent, appended]);

    // default policy refuses (exit 7), lists files, and does not change disk
    const beforeRefuse = snapshotTree(fx.sessionsDir);
    const refused = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(refused.status, 7, refused.stderr + refused.stdout);
    const refusedOut = JSON.parse(refused.stdout);
    assert.equal(refusedOut.status, "refused");
    assert.equal(refusedOut.code, "append-only-needs-policy");
    const topEntry = refusedOut.files.find((f) => f.scope === "top");
    assert.equal(topEntry.state, "append-only");
    assert.equal(topEntry.extraBytes, appended.length);
    assert.deepEqual(diffSnapshots(beforeRefuse, snapshotTree(fx.sessionsDir)), [], "refuse does not touch disk");
    assert.equal(existsSync(fx.parentPath), false, "source not restored on refuse");
    assert.equal(existsSync(after.targetTop), true, "target still present on refuse");

    // --rollback-policy append restores original header region, keeps appended bytes, length = orig + N
    const rb = cli(fx, [
      "rollback",
      "--tx",
      applied.txid,
      "--rollback-policy",
      "append",
      ...migrateArgs(fx),
      "--json",
    ]);
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    const out = JSON.parse(rb.stdout);
    assert.equal(out.status, "partial-rollback");
    assert.equal(out.partial, true);
    assert.ok(out.files.find((f) => f.scope === "top").state === "append-only");
    assert.ok(out.files.find((f) => f.scope === "nested").state === "clean");

    assert.equal(existsSync(fx.parentPath), true);
    assert.equal(existsSync(after.targetTop), false);
    const restored = readFileSync(fx.parentPath);
    assert.equal(restored.length, originalParent.length + appended.length, "file length = original + N");
    assert.deepEqual(restored, expected, "original bytes + appended bytes byte-for-byte");
    const restoredInfo = analyzeHeaderFileBasic(fx.parentPath);
    assert.equal(restoredInfo.headerCwd, fx.oldCwd, "old header cwd restored");
    assert.equal(
      Math.round(statSync(fx.parentPath).mtimeMs),
      appendedTargetMtimeMs,
      "append-only rollback keeps newer/current target mtime (appended content not made older)",
    );
    assert.equal(
      Math.round(statSync(fx.nestedSessionPath).mtimeMs),
      originalNestedMtime,
      "clean nested rollback restores original mtime",
    );
    // nested + companion + artifacts also rolled back
    assert.deepEqual(readFileSync(fx.nestedSessionPath), originalNested);
    assert.equal(existsSync(fx.companionDir), true);
    assert.equal(existsSync(after.targetCompanion), false);
    assert.equal(existsSync(fx.artifactsDir), true);
    assert.equal(existsSync(after.targetArtifacts), false);

    const journal = readFileSync(join(fx.stateDir, "tx", applied.txid, "journal.jsonl"), "utf8");
    assert.ok(journal.includes('"event":"partial-rollback"'));
    assert.ok(journal.includes('"event":"rollback-done"'));
    assert.ok(journal.includes('"state":"append-only"'));

    // second rollback is an idempotent no-op reporting already-rolled-back
    const again = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(again.status, 0, again.stderr + again.stdout);
    assert.equal(JSON.parse(again.stdout).status, "already-rolled-back");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuse state: rewritten/modified target is refused with zero disk changes", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const applied = applyOnce(fx);
    const after = pathsAfter(fx);
    // Simulate pi _rewriteFile (version < 3): whole-file JSON reserialize changes bytes.
    const lines = readFileSync(after.targetTop, "utf8").split("\n");
    const header = JSON.parse(lines[2]);
    header.version = 3;
    header.rewrittenByPi = true;
    lines[2] = JSON.stringify(header);
    writeFileSync(after.targetTop, lines.join("\n"));
    const before = snapshotTree(fx.sessionsDir);
    const rb = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(rb.status, 7, rb.stderr + rb.stdout);
    const out = JSON.parse(rb.stdout);
    assert.equal(out.status, "refused");
    assert.equal(out.code, "rollback-refused");
    assert.ok(out.files.some((f) => f.state === "refuse" && f.reason === "modified-after-apply"));
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "no writes on refuse");
    assert.equal(existsSync(fx.parentPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuse state: same-size body byte tamper is refused; clean sibling does not cause partial write", () => {
  const { root, fx } = setup();
  try {
    const applied = applyOnce(fx);
    const after = pathsAfter(fx);
    const buf = Buffer.from(readFileSync(after.targetTop));
    // Flip one body byte (size unchanged, whole hash changes, prefix hash changes)
    const idx = buf.length - 5;
    buf[idx] = buf[idx] === 0x61 ? 0x62 : 0x61;
    writeFileSync(after.targetTop, buf);
    const before = snapshotTree(fx.sessionsDir);
    const rb = cli(fx, [
      "rollback",
      "--tx",
      applied.txid,
      "--rollback-policy",
      "append",
      ...migrateArgs(fx),
      "--json",
    ]);
    assert.equal(rb.status, 7, rb.stderr + rb.stdout);
    const out = JSON.parse(rb.stdout);
    assert.equal(out.status, "refused");
    assert.ok(out.files.some((f) => f.scope === "top" && f.state === "refuse"));
    assert.ok(out.files.some((f) => f.scope === "nested" && f.state === "clean"));
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "whole tx refuses, no partial write");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback append preserves bytes attached directly to an unterminated header", (t) => {
  const { root, fx } = setup({ includeChild: false, includeCompanion: false, includeArtifacts: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(fx.parentPath, fx.parentRawHeader);
  const { txid } = applyOnce(fx);
  appendFileSync(pathsAfter(fx).targetTop, "appended bytes");
  const rb = cli(fx, ["rollback", "--tx", txid, "--rollback-policy", "append", ...migrateArgs(fx), "--json"]);
  assert.equal(rb.status, 0, rb.stderr + rb.stdout);
  assert.equal(readFileSync(fx.parentPath, "utf8"), fx.parentRawHeader + "appended bytes");
});

test("rollback append refuses a journal range shifted onto an equal-length final message", (t) => {
  const { root, fx } = setup({ includeChild: false, includeCompanion: false, includeArtifacts: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const message = JSON.stringify({ type: "message", text: "keep this" }).padEnd(Buffer.byteLength(fx.parentRawHeader));
  writeFileSync(fx.parentPath, `${fx.parentRawHeader}\n${message}`);
  const { txid, txDir } = applyOnce(fx);
  appendFileSync(pathsAfter(fx).targetTop, "\nappended bytes");
  const journal = join(txDir, "journal.jsonl");
  const events = readFileSync(journal, "utf8").trimEnd().split("\n").map(JSON.parse);
  const backup = events.find((ev) => ev.event === "header-backup");
  backup.headerByteStart = backup.headerByteEnd + 1;
  backup.headerByteEnd = backup.writtenSize;
  assert.equal(backup.headerByteEnd - backup.headerByteStart, Buffer.byteLength(message));
  writeFileSync(journal, events.map((ev) => JSON.stringify(ev)).join("\n") + "\n");
  const before = snapshotTree(fx.sessionsDir);
  const rb = cli(fx, ["rollback", "--tx", txid, "--rollback-policy", "append", ...migrateArgs(fx), "--json"]);
  assert.equal(rb.status, 7, rb.stderr + rb.stdout);
  assert.equal(JSON.parse(rb.stdout).files[0].reason, "corrupt-header-range");
  assert.deepEqual(snapshotTree(fx.sessionsDir), before);
});

test("rollback refuses a dangling source symlink without changing any sibling", (t) => {
  const { root, fx } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { txid } = applyOnce(fx);
  symlinkSync("missing", fx.parentPath);
  const before = snapshotTree(fx.sessionsDir);
  const rb = cli(fx, ["rollback", "--tx", txid, ...migrateArgs(fx), "--json"]);
  assert.equal(rb.status, 7, rb.stderr + rb.stdout);
  assert.deepEqual(snapshotTree(fx.sessionsDir), before);
});

test("rollback never unlinks an existing read-only file at a temporary name", (t) => {
  const { root, fx } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { txid } = applyOnce(fx);
  const tmp = join(fx.sessionsDir, fx.oldBucket, `.rehome-rollback-${txid}-0.tmp`);
  writeFileSync(tmp, "user notes", { mode: 0o400 });
  const rb = cli(fx, ["rollback", "--tx", txid, ...migrateArgs(fx), "--json"]);
  assert.equal(rb.status, 0, rb.stderr + rb.stdout);
  assert.equal(readFileSync(tmp, "utf8"), "user notes");
  assert.deepEqual(readFileSync(fx.parentPath), fx.parentOriginalBytes);
});

test("rollback refuses a shifted header range even when the restored size would match", (t) => {
  const { root, fx } = setup();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { txid, txDir } = applyOnce(fx);
  const journal = join(txDir, "journal.jsonl");
  const events = readFileSync(journal, "utf8").trimEnd().split("\n").map(JSON.parse);
  const backup = events.find((ev) => ev.event === "header-backup" && ev.scope === "nested");
  backup.headerByteStart += 10;
  backup.headerByteEnd += 10;
  const badJournal = events.map((ev) => JSON.stringify(ev)).join("\n") + "\n";
  writeFileSync(journal, badJournal);
  const before = snapshotTree(fx.sessionsDir);
  const rb = cli(fx, ["rollback", "--tx", txid, ...migrateArgs(fx), "--json"]);
  assert.equal(rb.status, 7, rb.stderr + rb.stdout);
  assert.ok(JSON.parse(rb.stdout).files.some((f) => f.reason === "corrupt-header-range"));
  assert.deepEqual(snapshotTree(fx.sessionsDir), before);
  assert.equal(readFileSync(journal, "utf8"), badJournal);
});

test("rollback preconditions: unknown tx, token-free usage (exit 2), unreadable journal refused", () => {
  const { root, fx } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const noTx = cli(fx, ["rollback", ...migrateArgs(fx)]);
    assert.equal(noTx.status, 2);
    const unknown = cli(fx, ["rollback", "--tx", "nope", ...migrateArgs(fx), "--json"]);
    assert.equal(unknown.status, 7, unknown.stderr);
    assert.equal(JSON.parse(unknown.stdout).code, "tx-not-found");

    const applied = applyOnce(fx);
    const txDir = join(fx.stateDir, "tx", applied.txid);
    const journalPath = join(txDir, "journal.jsonl");
    writeFileSync(journalPath, readFileSync(journalPath, "utf8") + '{"event":"torn"');
    const torn = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(torn.status, 7, torn.stderr);
    assert.equal(JSON.parse(torn.stdout).code, "journal-unusable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("P2-6 whole-tx refuse labels partial-refuse contract in JSON and text output (zero-write refusal)", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const applied = applyOnce(fx);
    const after = pathsAfter(fx);
    writeFileSync(after.targetTop, readFileSync(after.targetTop, "utf8") + "tampered\n");
    const before = snapshotTree(fx.sessionsDir);

    const rbJson = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(rbJson.status, 7, rbJson.stderr + rbJson.stdout);
    const out = JSON.parse(rbJson.stdout);
    assert.equal(out.status, "refused");
    assert.equal(out.code, "append-only-needs-policy");
    assert.equal(out.contract, "partial-refuse");
    assert.equal(out.partialRefuse, true);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "refusal writes nothing");

    const rbText = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx)]);
    assert.equal(rbText.status, 7, rbText.stderr + rbText.stdout);
    assert.match(rbText.stdout, /partial-refuse/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-12 clean rollback removes empty target bucket created by tx; sessions tree restored byte-for-byte", () => {
  const { root, fx } = setup();
  try {
    const before = snapshotTree(fx.sessionsDir);
    const applied = applyOnce(fx);
    const after = pathsAfter(fx);
    const targetBucket = join(fx.sessionsDir, fx.newBucket);
    assert.equal(existsSync(targetBucket), true);
    assert.equal(existsSync(after.targetTop), true);

    const rb = cli(fx, ["rollback", "--tx", applied.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(rb.status, 0, rb.stderr + rb.stdout);
    const out = JSON.parse(rb.stdout);
    assert.equal(out.status, "rolled-back");
    assert.ok(out.bucketsRemoved.includes(targetBucket), "created target bucket reported removed");
    assert.equal(existsSync(targetBucket), false, "empty target bucket removed after rollback");

    const afterRollback = snapshotTree(fx.sessionsDir);
    const normalize = (snap) => {
      const out = {};
      for (const [key, value] of Object.entries(snap)) {
        if (value.type === "file") out[key] = { type: "file", size: value.size, sha256: value.sha256 };
        else if (value.type === "dir") out[key] = { type: "dir" };
        else out[key] = value;
      }
      return out;
    };
    assert.deepEqual(normalize(afterRollback), normalize(before), "sessions tree restored byte-for-byte (same entries/contents)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
