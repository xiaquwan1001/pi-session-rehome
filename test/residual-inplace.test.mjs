import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import { analyzeHeaderFileBasic, hashRanges } from "../lib/header.mjs";
import { hashFileSha256 } from "../lib/fsutil.mjs";
import { RecoverDecisionError, recoverTx } from "../lib/tx.mjs";

function cli(fx, args) {
  return runCli(args, { env: { HOME: fx.home } });
}

function mapArgs(fx) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd];
}

const NESTED_HEADER = (fx) =>
  `{"type":"session","version":3,"id":"nested-inplace","timestamp":"t","big":12345678901234567890,` +
  `"escaped":"v\\u0041","cwd":"${fx.oldCwd}","parentSession":"${fx.parentPath}"}`;

const NESTED_BODY = (fx) =>
  `{"type":"message","id":"m1","message":{"content":"old path ${fx.oldCwd}"}}\n` +
  `{"type":"custom","customType":"demo","data":{"cwd":"${fx.oldCwd}"}}\n` +
  `{"type":"message","id":"m2","content":"no trailing newline"}`;

function nestedBytesFor(fx, header = NESTED_HEADER(fx)) {
  return Buffer.from(`\n{broken leading line\n${header}\r\n${NESTED_BODY(fx)}`, "utf8");
}

function setupInplaceFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-inplace-"));
  const fx = buildMigrateFixture(root, {
    includeCompanion: false,
    includeNested: false,
    includeArtifacts: false,
    includeOrphan: false,
    includeChild: false,
  });
  const initial = cli(fx, ["apply", "--yes", "--ignore-fresh", "--json", ...migrateArgs(fx), ...mapArgs(fx)]);
  assert.equal(initial.status, 0, initial.stderr + initial.stdout);
  const stem = fx.parentFileName.replace(/\.jsonl$/, "");
  const companionDir = join(fx.sessionsDir, fx.newBucket, stem);
  const nestedPath = join(companionDir, "run-0", "session.jsonl");
  mkdirSync(dirname(nestedPath), { recursive: true });
  const nestedBytes = nestedBytesFor(fx);
  writeFileSync(nestedPath, nestedBytes);
  const fixedDate = new Date("2020-02-03T04:05:06.000Z");
  const fixedMs = Math.round(fixedDate.getTime());
  chmodSync(nestedPath, 0o640);
  utimesSync(nestedPath, fixedDate, fixedDate);
  const targetParent = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
  return {
    root,
    fx,
    stem,
    companionDir,
    nestedPath,
    nestedBytes,
    fixedMs,
    targetParent,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function planJson(fx, extra = []) {
  return cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0", ...extra]);
}

function applyRepairAll(fx, extra = []) {
  const r = cli(fx, [
    "apply",
    "--yes",
    "--ignore-fresh",
    "--repair-all",
    "--json",
    ...migrateArgs(fx),
    ...mapArgs(fx),
    ...extra,
  ]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout);
}

function readJournal(txDir) {
  return readFileSync(join(txDir, "journal.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("default flags off: no new plan fields, zero writes, in-place nested residual stays report-only", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath, nestedBytes } = s;
    const base = planJson(fx);
    assert.equal(base.status, 0, base.stderr + base.stdout);
    const basePlan = JSON.parse(base.stdout);
    assert.equal("residuals" in basePlan, false);
    assert.equal("residualRepairs" in basePlan, false);
    assert.equal("residualSelection" in basePlan, false);
    assert.equal(basePlan.summary.moveable, 0);

    const report = planJson(fx, ["--residual"]);
    assert.equal(report.status, 0, report.stderr + report.stdout);
    const reportPlan = JSON.parse(report.stdout);
    assert.equal(reportPlan.planChecksum, basePlan.planChecksum, "read-only --residual keeps checksum");
    const nestedResidual = reportPlan.residuals.find(
      (r) => r.class === "nested-parent-dangling" && r.path === nestedPath,
    );
    assert.ok(nestedResidual, "in-place nested dangling residual reported");
    assert.equal(nestedResidual.repairable, true);
    assert.equal(nestedResidual.repairClass, "nested-inplace-rewrite");
    assert.equal(nestedResidual.candidateTarget, nestedPath);
    assert.equal(nestedResidual.nestedRewrite.cwd.to, fx.newCwd);
    assert.equal(nestedResidual.nestedRewrite.parentSession.to, s.targetParent);

    const sessionsBefore = snapshotTree(fx.sessionsDir);
    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    assert.equal(JSON.parse(apply.stdout).status, "nothing-to-do");
    assert.deepEqual(readFileSync(nestedPath), nestedBytes, "default apply rewrites nothing");
    assert.deepEqual(diffSnapshots(sessionsBefore, snapshotTree(fx.sessionsDir)), [], "default flags write nothing");
  } finally {
    s.cleanup();
  }
});

test("positive: --repair-all rewrites nested header in place, verify V6 green, idempotent, rollback clean", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath, nestedBytes, fixedMs, targetParent } = s;
    const originalBasic = analyzeHeaderFileBasic(nestedPath);
    const originalPrefix = nestedBytes.subarray(0, originalBasic.lineStart);
    const originalNonHeader = hashRanges(nestedPath, [{ start: originalBasic.terminatorEnd, end: null }]);
    const originalSha = hashFileSha256(nestedPath);

    const planRun = planJson(fx, ["--repair-all"]);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    assert.equal(plan.residualRepairs.length, 1);
    const repair = plan.residualRepairs[0];
    assert.equal(repair.class, "nested-inplace-rewrite");
    assert.equal(repair.residualClass, "nested-parent-dangling");
    assert.equal(repair.inplace, true);
    assert.equal(repair.sourcePath, nestedPath);
    assert.equal(repair.targetPath, nestedPath);
    assert.equal(repair.sourceDir, null);
    assert.equal(repair.targetDir, null);
    assert.equal(repair.header.cwd.from, fx.oldCwd);
    assert.equal(repair.header.cwd.to, fx.newCwd);
    assert.equal(repair.header.parentSession.from, fx.parentPath);
    assert.equal(repair.header.parentSession.to, targetParent);
    assert.equal(repair.nestedSessions.length, 1);
    assert.equal(repair.nestedSessions[0].rewriteEligible, true);
    assert.equal(repair.nestedSessions[0].inplace, true);
    assert.equal(repair.nestedSessions[0].hashes.sourceSha256, originalSha);
    assert.equal(repair.nestedSessions[0].hashes.nonHeaderSha256, originalNonHeader);
    assert.equal(repair.sourceSize, nestedBytes.length);

    for (const selection of [
      ["--repair", "nested-inplace-rewrite"],
      ["--repair", "nested-parent-dangling"],
      ["--repair-id", repair.residualId],
    ]) {
      const selectedRun = planJson(fx, selection);
      assert.equal(selectedRun.status, 0, selectedRun.stderr + selectedRun.stdout);
      const selected = JSON.parse(selectedRun.stdout);
      assert.equal(selected.residualRepairs.length, 1, `${selection.join(" ")} selects in-place repair`);
      assert.equal(selected.residualRepairs[0].residualId, repair.residualId);
    }

    const planFile = join(s.root, "inplace-plan.json");
    writeFileSync(planFile, planRun.stdout);
    const apply = cli(fx, [
      "apply",
      "--plan",
      planFile,
      "--yes",
      "--ignore-fresh",
      "--json",
      ...migrateArgs(fx),
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    const out = JSON.parse(apply.stdout);
    assert.equal(out.status, "applied");
    assert.equal(out.applied.length, 0, "no move items");
    assert.equal(out.residualRepairs.length, 1);
    assert.equal(out.residualRepairs[0].class, "nested-inplace-rewrite");
    assert.equal(out.residualRepairs[0].sourcePath, nestedPath);
    assert.equal(out.residualRepairs[0].targetPath, nestedPath);
    assert.equal(out.residualRepairs[0].nestedRewrites.length, 1);

    const after = readFileSync(nestedPath);
    const afterBasic = analyzeHeaderFileBasic(nestedPath);
    assert.equal(afterBasic.status, "header");
    assert.equal(afterBasic.headerCwd, fx.newCwd, "nested cwd rewritten in place");
    assert.equal(afterBasic.parentSession, targetParent, "nested parentSession rewritten in place");
    assert.deepEqual(after.subarray(0, afterBasic.lineStart), originalPrefix, "leading bytes preserved");
    assert.equal(after.includes(Buffer.from("\r\n")), true, "CRLF terminator preserved");
    assert.equal(hashRanges(nestedPath, [{ start: afterBasic.terminatorEnd, end: null }]), originalNonHeader);
    assert.ok(after.toString("utf8").includes("12345678901234567890"), "20-digit integer preserved");
    assert.ok(after.toString("utf8").includes('"escaped":"v\\u0041"'), "escaped value preserved");
    assert.equal(Math.round(statSync(nestedPath).mtimeMs), fixedMs, "mtime preserved on in-place rewrite");
    assert.equal(statSync(nestedPath).mode & 0o777, 0o640, "mode preserved on in-place rewrite");
    assert.equal(existsSync(nestedPath), true);

    const txDir = join(fx.stateDir, "tx", out.txid);
    const events = readJournal(txDir);
    const stageIdx = events.findIndex((ev) => ev.event === "inplace-stage");
    const backupIdx = events.findIndex((ev) => ev.event === "header-backup" && ev.inplace === true);
    const commitIdx = events.findIndex((ev) => ev.event === "inplace-commit");
    assert.ok(stageIdx >= 0 && backupIdx >= 0 && commitIdx >= 0, "in-place journal events recorded");
    assert.ok(stageIdx < backupIdx && backupIdx < commitIdx, "WAL order: stage < backup < commit");
    const backup = events[backupIdx];
    assert.equal(backup.scope, "nested");
    assert.equal(backup.sourcePath, nestedPath);
    assert.equal(backup.targetPath, nestedPath);
    assert.equal(backup.sourceSha256, originalSha);
    assert.equal(backup.sourceSize, nestedBytes.length);
    assert.equal(backup.sourceMtimeMs, fixedMs);
    assert.equal(typeof backup.sourceAtimeMs, "number");
    assert.equal(backup.backup, "header");
    assert.ok(backup.origHeaderBytesFile, "orig header stored under tx headers/");
    assert.equal(existsSync(join(txDir, backup.origHeaderBytesFile)), true);
    assert.equal(
      events.some((ev) => ev.event === "commit-file" || ev.event === "remove-source"),
      false,
      "no move/remove events for in-place repair",
    );

    const verifyTx = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(verifyTx.status, 0, verifyTx.stderr + verifyTx.stdout);
    const txVerify = JSON.parse(verifyTx.stdout);
    assert.equal(txVerify.ok, true);
    assert.deepEqual(txVerify.failures, [], "verify V6 green; in-place source not treated as leftover");
    const verifyPlan = cli(fx, ["verify", "--plan", planFile, "--json", ...migrateArgs(fx)]);
    assert.equal(verifyPlan.status, 0, verifyPlan.stderr + verifyPlan.stdout);
    assert.deepEqual(JSON.parse(verifyPlan.stdout).failures, []);

    const secondReport = planJson(fx, ["--residual"]);
    assert.equal(secondReport.status, 0, secondReport.stderr + secondReport.stdout);
    assert.ok(
      !JSON.parse(secondReport.stdout).residuals.some(
        (r) => r.class === "nested-parent-dangling" && r.path === nestedPath,
      ),
      "rewritten nested session no longer dangling",
    );
    const secondRepair = planJson(fx, ["--repair-all"]);
    assert.equal(secondRepair.status, 0, secondRepair.stderr + secondRepair.stdout);
    assert.deepEqual(JSON.parse(secondRepair.stdout).residualRepairs, [], "second plan has no duplicate repair");

    const rollback = cli(fx, ["rollback", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(rollback.status, 0, rollback.stderr + rollback.stdout);
    const rbOut = JSON.parse(rollback.stdout);
    assert.equal(rbOut.status, "rolled-back");
    assert.equal(rbOut.files.length, 1);
    assert.equal(rbOut.files[0].scope, "inplace");
    assert.equal(rbOut.files[0].state, "clean");
    assert.equal(rbOut.files[0].sourcePath, nestedPath);
    assert.equal(rbOut.files[0].targetPath, nestedPath);
    assert.deepEqual(readFileSync(nestedPath), nestedBytes, "clean rollback restores original bytes");
    assert.equal(Math.round(statSync(nestedPath).mtimeMs), fixedMs, "clean rollback restores mtime");
    assert.equal(statSync(nestedPath).mode & 0o777, 0o640, "clean rollback preserves mode");
    const rbEvents = readJournal(txDir);
    assert.ok(rbEvents.some((ev) => ev.event === "rollback-inplace"), "rollback-inplace event recorded");
  } finally {
    s.cleanup();
  }
});

test("rollback: append-only refuses by default (zero writes) and --rollback-policy append preserves appended bytes", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath, nestedBytes, fixedMs } = s;
    const origBasic = analyzeHeaderFileBasic(nestedPath);
    const out = applyRepairAll(fx);
    const written = readFileSync(nestedPath);
    const appended = Buffer.from('{"type":"message","id":"appended-inplace"}\n', "utf8");
    writeFileSync(nestedPath, Buffer.concat([written, appended]));
    const newerDate = new Date("2020-02-04T05:06:07.000Z");
    utimesSync(nestedPath, newerDate, newerDate);

    const beforeRefuse = snapshotTree(fx.sessionsDir);
    const refused = cli(fx, ["rollback", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(refused.status, 7, refused.stderr + refused.stdout);
    const refusedOut = JSON.parse(refused.stdout);
    assert.equal(refusedOut.status, "refused");
    assert.equal(refusedOut.code, "append-only-needs-policy");
    const refusedTask = refusedOut.files.find((f) => f.scope === "inplace");
    assert.ok(refusedTask);
    assert.equal(refusedTask.state, "append-only");
    assert.equal(refusedTask.extraBytes, appended.length);
    assert.deepEqual(diffSnapshots(beforeRefuse, snapshotTree(fx.sessionsDir)), [], "refuse writes nothing");

    const append = cli(fx, [
      "rollback",
      "--tx",
      out.txid,
      "--rollback-policy",
      "append",
      "--json",
      ...migrateArgs(fx),
    ]);
    assert.equal(append.status, 0, append.stderr + append.stdout);
    const appendOut = JSON.parse(append.stdout);
    assert.equal(appendOut.status, "partial-rollback");
    assert.equal(appendOut.partial, true);
    const appendTask = appendOut.files.find((f) => f.scope === "inplace");
    assert.ok(appendTask);
    assert.equal(appendTask.state, "append-only");
    assert.equal(appendTask.extraBytes, appended.length);

    const restored = readFileSync(nestedPath);
    assert.equal(restored.length, nestedBytes.length + appended.length, "length = original + appended");
    assert.equal(
      restored.subarray(0, origBasic.terminatorEnd).equals(nestedBytes.subarray(0, origBasic.terminatorEnd)),
      true,
      "original header line restored",
    );
    assert.equal(restored.subarray(restored.length - appended.length).equals(appended), true);
    assert.equal(Math.round(statSync(nestedPath).mtimeMs), Math.round(newerDate.getTime()), "keeps newer mtime");
    assert.equal(statSync(nestedPath).mode & 0o777, 0o640, "mode preserved");
    assert.ok(Math.round(statSync(nestedPath).mtimeMs) >= fixedMs);

    const events = readJournal(join(fx.stateDir, "tx", out.txid));
    assert.ok(events.some((ev) => ev.event === "partial-rollback"));
    assert.ok(events.some((ev) => ev.event === "rollback-inplace"));
    assert.ok(events.some((ev) => ev.event === "rollback-done"));
  } finally {
    s.cleanup();
  }
});

test("rollback refuse: modified non-append target refuses with zero writes", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath } = s;
    const out = applyRepairAll(fx);
    const applied = readFileSync(nestedPath);
    writeFileSync(nestedPath, applied.subarray(0, applied.length - 7));
    const before = snapshotTree(fx.sessionsDir);
    const refused = cli(fx, ["rollback", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(refused.status, 7, refused.stderr + refused.stdout);
    const refusedOut = JSON.parse(refused.stdout);
    assert.equal(refusedOut.code, "rollback-refused");
    assert.equal(refusedOut.files.find((f) => f.scope === "inplace").state, "refuse");
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "refuse writes nothing");
  } finally {
    s.cleanup();
  }
});

test("drift: nested sourceSha256 or parent target change after plan exits 5 with zero writes", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath, nestedBytes, targetParent, root } = s;
    const planRun = planJson(fx, ["--repair-all"]);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const planFile = join(root, "drift-plan.json");
    writeFileSync(planFile, planRun.stdout);

    // 1) nested source bytes changed after plan
    writeFileSync(nestedPath, Buffer.concat([nestedBytes, Buffer.from('{"type":"message","id":"late"}\n')]));
    const beforeDrift = snapshotTree(fx.sessionsDir);
    const txBefore = existsSync(join(fx.stateDir, "tx")) ? readdirSync(join(fx.stateDir, "tx")).sort() : [];
    const drift = cli(fx, [
      "apply",
      "--plan",
      planFile,
      "--yes",
      "--ignore-fresh",
      "--json",
      ...migrateArgs(fx),
    ]);
    assert.equal(drift.status, 5, drift.stderr + drift.stdout);
    assert.match(drift.stderr, /plan drift|sourceSha256 drift/);
    assert.deepEqual(diffSnapshots(beforeDrift, snapshotTree(fx.sessionsDir)), [], "drift writes nothing");
    const txAfter = existsSync(join(fx.stateDir, "tx")) ? readdirSync(join(fx.stateDir, "tx")).sort() : [];
    assert.deepEqual(txAfter, txBefore, "drift creates no new tx");

    // 2) restore nested bytes, delete migrated parent target after plan
    writeFileSync(nestedPath, nestedBytes);
    rmSync(targetParent);
    const beforeParentDrift = snapshotTree(fx.sessionsDir);
    const drift2 = cli(fx, [
      "apply",
      "--plan",
      planFile,
      "--yes",
      "--ignore-fresh",
      "--json",
      ...migrateArgs(fx),
    ]);
    assert.equal(drift2.status, 5, drift2.stderr + drift2.stdout);
    assert.match(drift2.stderr, /plan drift/);
    assert.deepEqual(diffSnapshots(beforeParentDrift, snapshotTree(fx.sessionsDir)), [], "parent drift writes nothing");
  } finally {
    s.cleanup();
  }
});

test("tampered --plan: mutating in-place repair fields fails planChecksum (exit 5) with zero writes", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath, root } = s;
    const planRun = planJson(fx, ["--repair-all"]);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const base = JSON.parse(planRun.stdout);
    assert.equal(base.residualRepairs.length, 1);
    const before = snapshotTree(fx.sessionsDir);
    const txBefore = readdirSync(join(fx.stateDir, "tx")).sort();

    const mutations = [
      ["sourcePath", (p) => { p.residualRepairs[0].sourcePath = join(root, "evil.jsonl"); }],
      ["targetPath", (p) => { p.residualRepairs[0].targetPath = join(root, "evil.jsonl"); }],
      ["header cwd", (p) => { p.residualRepairs[0].header.cwd.to = join(root, "evil-cwd"); }],
      ["nested cwd", (p) => { p.residualRepairs[0].nestedSessions[0].cwd.to = join(root, "evil-nested-cwd"); }],
      ["nested parent", (p) => { p.residualRepairs[0].nestedSessions[0].parentSession.to = join(root, "evil-parent.jsonl"); }],
      ["source hash", (p) => { p.residualRepairs[0].hashes.sourceSha256 = "0".repeat(64); }],
      ["inplace flag", (p) => { p.residualRepairs[0].inplace = false; }],
    ];
    for (const [label, mutate] of mutations) {
      const tampered = JSON.parse(planRun.stdout);
      mutate(tampered);
      const file = join(root, `tampered-${label.replace(/\s+/g, "-")}.json`);
      writeFileSync(file, JSON.stringify(tampered, null, 2));
      const apply = cli(fx, [
        "apply",
        "--plan",
        file,
        "--yes",
        "--ignore-fresh",
        "--json",
        ...migrateArgs(fx),
      ]);
      assert.equal(apply.status, 5, `${label}: ${apply.stderr}${apply.stdout}`);
      assert.match(apply.stderr, /planChecksum mismatch/, `${label}: checksum covers new field`);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], `${label}: zero writes`);
      assert.deepEqual(readdirSync(join(fx.stateDir, "tx")).sort(), txBefore, `${label}: no new tx`);
    }
    assert.equal(existsSync(nestedPath), true);
  } finally {
    s.cleanup();
  }
});

test("verify V6: corrupted nested header after in-place rewrite fails verify", () => {
  const s = setupInplaceFixture();
  try {
    const { fx, nestedPath } = s;
    const out = applyRepairAll(fx);
    const bytes = readFileSync(nestedPath);
    const basic = analyzeHeaderFileBasic(nestedPath);
    const corruptedHeader = Buffer.from(
      JSON.stringify({
        type: "session",
        version: 3,
        id: "nested-inplace",
        timestamp: "t",
        cwd: fx.oldCwd,
        parentSession: s.targetParent,
      }),
      "utf8",
    );
    writeFileSync(
      nestedPath,
      Buffer.concat([bytes.subarray(0, basic.lineStart), corruptedHeader, bytes.subarray(basic.lineEnd)]),
    );
    const verify = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(verify.status, 7, verify.stderr + verify.stdout);
    const failures = JSON.parse(verify.stdout).failures;
    assert.ok(
      failures.some((f) => f.rule === "V6" && /nested header cwd/.test(f.detail)),
      "V6 reports rewritten nested header cwd mismatch",
    );
    assert.equal(
      failures.some((f) => /repaired companion source dir still exists/.test(f.detail)),
      false,
      "in-place source is not treated as a leftover migration dir",
    );
  } finally {
    s.cleanup();
  }
});

// ---- recover decision table for in-place journals (hand-built tx dirs) ----
function inplaceRecoverFixture(root, txid) {
  const txDir = join(root, "tx", txid);
  const nestedPath = join(root, "sessions", "bucket", "stem", "run-0", "session.jsonl");
  mkdirSync(dirname(nestedPath), { recursive: true });
  mkdirSync(join(txDir, "headers"), { recursive: true });
  writeFileSync(join(txDir, "meta.json"), JSON.stringify({ schema: "pi-session-rehome.tx/v1", txid }));
  const oldCwd = join(root, "old-app");
  const newCwd = join(root, "new-app");
  const parentOld = join(root, "sessions", "bucket-old", "parent.jsonl");
  const parentNew = join(root, "sessions", "bucket", "parent.jsonl");
  const origHeader = `{"type":"session","version":3,"id":"nested-rec","cwd":"${oldCwd}","parentSession":"${parentOld}"}`;
  const newHeader = `{"type":"session","version":3,"id":"nested-rec","cwd":"${newCwd}","parentSession":"${parentNew}"}`;
  const body = `{"type":"message","id":"r1"}\n`;
  const originalBytes = Buffer.from(`\n{bad\n${origHeader}\r\n${body}`, "utf8");
  const writtenBytes = Buffer.from(`\n{bad\n${newHeader}\r\n${body}`, "utf8");
  writeFileSync(nestedPath, originalBytes);
  const fixedMs = Math.round(new Date("2020-06-07T08:09:10.000Z").getTime());
  utimesSync(nestedPath, new Date(fixedMs), new Date(fixedMs));
  const basic = analyzeHeaderFileBasic(nestedPath);
  const origHeaderBytes = originalBytes.subarray(basic.lineStart, basic.lineEnd);
  const writtenSha256 = createHash("sha256").update(writtenBytes).digest("hex");
  const originalSha256 = createHash("sha256").update(originalBytes).digest("hex");
  const tmpPath = join(dirname(nestedPath), `.rehome-${txid}-inplace-0.tmp`);
  const backupEv = {
    event: "header-backup",
    txid,
    scope: "nested",
    inplace: true,
    sourcePath: nestedPath,
    targetPath: nestedPath,
    relativePath: "run-0/session.jsonl",
    headerByteStart: basic.lineStart,
    headerByteEnd: basic.lineStart + Buffer.byteLength(newHeader, "utf8") + 1,
    origHeaderBytesFile: "headers/0.orig",
    origHeaderBytes: origHeaderBytes.toString("base64"),
    origHeaderBytesEncoding: "base64",
    sourceSha256: originalSha256,
    sourceSize: originalBytes.length,
    sourceMtimeMs: fixedMs,
    sourceAtimeMs: fixedMs,
    sourceMode: 0o640,
    writtenSize: writtenBytes.length,
    writtenSha256,
    backup: "header",
  };
  writeFileSync(join(txDir, "headers", "0.orig"), origHeaderBytes);
  const stageEv = {
    event: "inplace-stage",
    txid,
    sourcePath: nestedPath,
    targetPath: nestedPath,
    tmpPath,
  };
  const commitEv = {
    event: "inplace-commit",
    txid,
    sourcePath: nestedPath,
    targetPath: nestedPath,
    tmpPath,
    writtenSize: writtenBytes.length,
    writtenSha256,
  };
  return {
    txDir,
    nestedPath,
    tmpPath,
    originalBytes,
    writtenBytes,
    originalSha256,
    writtenSha256,
    fixedMs,
    backupEv,
    stageEv,
    commitEv,
  };
}

function writeJournal(txDir, events) {
  writeFileSync(join(txDir, "journal.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

test("recover: staged in-place tmp only deletes tmp and keeps original header", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-inplace-recover-"));
  try {
    const f = inplaceRecoverFixture(root, "ip-stage");
    writeFileSync(f.tmpPath, "partial tmp");
    writeJournal(f.txDir, [{ event: "begin", txid: "ip-stage" }, f.stageEv]);
    const res = recoverTx(f.txDir, { txid: "ip-stage" });
    assert.equal(res.action, "rollback");
    assert.ok(res.branches.includes("inplace-stage-without-commit"));
    assert.equal(existsSync(f.tmpPath), false, "staged tmp removed");
    assert.deepEqual(readFileSync(f.nestedPath), f.originalBytes, "target untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover: committed in-place rewrite restores original header range and mtime", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-inplace-recover-"));
  try {
    const f = inplaceRecoverFixture(root, "ip-commit");
    writeFileSync(f.nestedPath, f.writtenBytes);
    writeFileSync(f.tmpPath, "stale tmp");
    writeJournal(f.txDir, [{ event: "begin", txid: "ip-commit" }, f.stageEv, f.backupEv, f.commitEv]);
    const res = recoverTx(f.txDir, { txid: "ip-commit" });
    assert.equal(res.action, "rollback");
    assert.ok(res.branches.includes("inplace-commit-without-done"));
    assert.ok(res.details.includes(`rollback-inplace:${f.nestedPath}`));
    assert.deepEqual(readFileSync(f.nestedPath), f.originalBytes, "original header range restored");
    assert.equal(Math.round(statSync(f.nestedPath).mtimeMs), f.fixedMs, "original mtime restored");
    assert.equal(existsSync(f.tmpPath), false, "tmp cleaned");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover: committed in-place rewrite whose rename never happened is a no-op", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-inplace-recover-"));
  try {
    const f = inplaceRecoverFixture(root, "ip-noop");
    writeFileSync(f.tmpPath, "rewritten tmp not renamed");
    writeJournal(f.txDir, [{ event: "begin", txid: "ip-noop" }, f.stageEv, f.backupEv, f.commitEv]);
    const res = recoverTx(f.txDir, { txid: "ip-noop" });
    assert.equal(res.action, "rollback");
    assert.ok(res.details.includes(`rollback-inplace-noop:${f.nestedPath}`));
    assert.deepEqual(readFileSync(f.nestedPath), f.originalBytes, "original untouched");
    assert.equal(existsSync(f.tmpPath), false, "tmp cleaned");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover: committed in-place target modified to an unknown state refuses without guessing", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-inplace-recover-"));
  try {
    const f = inplaceRecoverFixture(root, "ip-refuse");
    writeFileSync(f.nestedPath, Buffer.concat([f.writtenBytes, Buffer.from('{"type":"message","id":"appended"}\n')]));
    writeJournal(f.txDir, [{ event: "begin", txid: "ip-refuse" }, f.stageEv, f.backupEv, f.commitEv]);
    const before = snapshotTree(root);
    assert.throws(
      () => recoverTx(f.txDir, { txid: "ip-refuse" }),
      (error) => {
        assert.ok(error instanceof RecoverDecisionError);
        assert.equal(error.exitCode, 6);
        return true;
      },
    );
    assert.deepEqual(diffSnapshots(before, snapshotTree(root)), [], "refusal writes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
