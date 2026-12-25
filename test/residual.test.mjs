import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import { encodeBucketName } from "../lib/paths.mjs";
import { analyzeHeaderFileBasic, hashRanges } from "../lib/header.mjs";

function cli(fx, args) {
  return runCli(args, { env: { HOME: fx.home } });
}

function mapArgs(fx) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd];
}

function setupMigratedParentWithOrphan() {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-residual-"));
  const fx = buildMigrateFixture(root, {
    includeCompanion: false,
    includeNested: false,
    includeArtifacts: false,
    includeOrphan: false,
    includeChild: false,
  });
  const initial = cli(fx, [
    "apply",
    "--yes",
    "--ignore-fresh",
    "--json",
    ...migrateArgs(fx),
    ...mapArgs(fx),
  ]);
  assert.equal(initial.status, 0, initial.stderr + initial.stdout);
  const stem = fx.parentFileName.replace(/\.jsonl$/, "");
  const orphanDir = join(fx.sessionsDir, fx.oldBucket, stem);
  mkdirSync(join(orphanDir, "run-0"), { recursive: true });
  const fixedDate = new Date("2020-02-03T04:05:06.000Z");
  const fixedMs = Math.round(fixedDate.getTime());
  const outputFile = join(orphanDir, "run-0", "output.md");
  writeFileSync(outputFile, "# orphan companion output\n");
  const nestedPath = join(orphanDir, "run-0", "session.jsonl");
  writeFileSync(
    nestedPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "orphan-nested",
      timestamp: "t",
      cwd: fx.oldCwd,
      parentSession: fx.parentPath,
    })}
{"type":"message","id":"n1","text":"nested orphan"}
`,
  );
  for (const path of [outputFile, nestedPath]) {
    chmodSync(path, 0o640);
    utimesSync(path, fixedDate, fixedDate);
  }
  const targetParent = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
  const targetOrphan = join(fx.sessionsDir, fx.newBucket, stem);
  return {
    root,
    fx,
    stem,
    orphanDir,
    targetParent,
    targetOrphan,
    outputFile,
    nestedPath,
    fixedMs,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function planJson(fx, extra = []) {
  const r = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0", ...extra]);
  return r;
}

test("residual flags default off: zero writes, no new plan fields, legacy planChecksum preserved", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-residual-neg-"));
  const fx = buildMigrateFixture(root);
  try {
    // Add an unparsable top-level session and an unmapped sibling so artifact-partial is visible.
    const badBucket = encodeBucketName(join(root, "bad-app"));
    mkdirSync(join(fx.sessionsDir, badBucket), { recursive: true });
    writeFileSync(join(fx.sessionsDir, badBucket, "bad.jsonl"), "{not json\n");
    const unmappedCwd = join(root, "unmapped-app");
    writeFileSync(
      join(fx.sessionsDir, fx.oldBucket, "2026-01-01T00-00-09-000Z_sess-unmapped.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "sess-unmapped", timestamp: "t", cwd: unmappedCwd })}\n{"type":"message","id":"u1"}\n`,
    );
    const before = snapshotTree(fx.root);

    const base = planJson(fx);
    assert.equal(base.status, 0, base.stderr + base.stdout);
    const basePlan = JSON.parse(base.stdout);
    assert.equal("residuals" in basePlan, false, "default plan has no residuals field");
    assert.equal("residualRepairs" in basePlan, false, "default plan has no residualRepairs field");
    assert.equal("residualSelection" in basePlan, false, "default plan has no residualSelection field");

    const scanResidual = cli(fx, ["scan", "--residual", "--json", ...migrateArgs(fx)]);
    assert.equal(scanResidual.status, 0, scanResidual.stderr + scanResidual.stdout);
    const scanJson = JSON.parse(scanResidual.stdout);
    assert.ok(Array.isArray(scanJson.residuals), "scan --residual emits residuals[]");
    assert.ok(
      scanJson.residuals.some((r) => r.class === "orphan-companion-dir"),
      "orphan companion dir reported",
    );
    assert.ok(
      scanJson.residuals.some((r) => r.class === "unparsable-header"),
      "unparsable header reported",
    );
    assert.ok(
      scanJson.residuals.some((r) => r.class === "artifact-partial"),
      "artifact-partial reported",
    );
    assert.ok(scanJson.residuals.every((r) => typeof r.residualId === "string" && r.residualId.startsWith("res-")));

    const report = planJson(fx, ["--residual"]);
    assert.equal(report.status, 0, report.stderr + report.stdout);
    const reportPlan = JSON.parse(report.stdout);
    assert.ok(Array.isArray(reportPlan.residuals), "plan --residual emits residuals[]");
    assert.equal(
      reportPlan.planChecksum,
      basePlan.planChecksum,
      "read-only --residual report does not change planChecksum",
    );

    const select = planJson(fx, ["--repair-all"]);
    assert.equal(select.status, 0, select.stderr + select.stdout);
    const selectPlan = JSON.parse(select.stdout);
    assert.deepEqual(selectPlan.residualSelection, { classes: [], ids: [], all: true });
    assert.deepEqual(selectPlan.residualRepairs, []);
    assert.notEqual(
      selectPlan.planChecksum,
      basePlan.planChecksum,
      "residual selection is folded into planChecksum",
    );

    const dry = cli(fx, [
      "apply",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    assert.equal(existsSync(fx.stateDir), false, "dry-run creates no state dir");
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.root)), [], "read-only residual flags write nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("positive: --repair-id adopts orphan companion and rewrites nested parentSession/cwd; verify V6 green; idempotent; rollback clean", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, targetOrphan, targetParent, outputFile, nestedPath, fixedMs } = s;
    const planReport = planJson(fx, ["--residual"]);
    assert.equal(planReport.status, 0, planReport.stderr + planReport.stdout);
    const reportPlan = JSON.parse(planReport.stdout);
    const orphanResidual = reportPlan.residuals.find(
      (r) => r.class === "orphan-companion-dir" && r.path === orphanDir,
    );
    assert.ok(orphanResidual, "orphan residual reported");
    assert.equal(orphanResidual.repairable, true);
    assert.equal(orphanResidual.repairClass, "orphan-companion-adopt");
    assert.equal(orphanResidual.blockedBy, null);
    assert.equal(orphanResidual.candidateTarget, targetOrphan);
    const nestedResidual = reportPlan.residuals.find(
      (r) => r.class === "nested-parent-dangling" && r.path === nestedPath,
    );
    assert.ok(nestedResidual, "nested dangling parent reported separately");
    assert.equal(nestedResidual.repairable, true, "nested dangling inside adoptable orphan is repairable");
    assert.equal(nestedResidual.repairClass, "orphan-companion-adopt");
    assert.equal(nestedResidual.ownerResidualId, orphanResidual.residualId);
    assert.equal(nestedResidual.candidateTarget, join(targetOrphan, "run-0", "session.jsonl"));

    const repairPlanRun = planJson(fx, ["--repair-id", orphanResidual.residualId]);
    assert.equal(repairPlanRun.status, 0, repairPlanRun.stderr + repairPlanRun.stdout);
    const repairPlan = JSON.parse(repairPlanRun.stdout);
    assert.deepEqual(repairPlan.residualSelection, {
      classes: [],
      ids: [orphanResidual.residualId],
      all: false,
    });
    assert.equal(repairPlan.residualRepairs.length, 1);
    const repair = repairPlan.residualRepairs[0];
    assert.equal(repair.residualId, orphanResidual.residualId);
    assert.equal(repair.class, "orphan-companion-adopt");
    assert.equal(repair.sourceDir, orphanDir);
    assert.equal(repair.targetDir, targetOrphan);
    assert.equal(repair.nestedSessions.length, 1, "repair carries nested rewrite targets");
    const nestedRepair = repair.nestedSessions[0];
    assert.equal(nestedRepair.rewriteEligible, true);
    assert.equal(nestedRepair.cwd.from, fx.oldCwd);
    assert.equal(nestedRepair.cwd.to, fx.newCwd);
    assert.equal(nestedRepair.parentSession.from, fx.parentPath);
    assert.equal(nestedRepair.parentSession.to, targetParent);
    assert.equal(nestedRepair.parentRef, "parent-moved");
    assert.ok(nestedRepair.hashes?.nonHeaderSha256, "repair nested carries nonHeaderSha256");
    const orphanConflict = repairPlan.conflicts.find(
      (c) => c.class === "orphan-companion-dir" && c.path === orphanDir,
    );
    assert.equal(orphanConflict.resolvedBy, orphanResidual.residualId, "orphan conflict marked resolvedBy");

    // Selecting the nested-parent-dangling residual id repairs via the owning orphan adopt.
    const nestedPlanRun = planJson(fx, ["--repair-id", nestedResidual.residualId]);
    assert.equal(nestedPlanRun.status, 0, nestedPlanRun.stderr + nestedPlanRun.stdout);
    const nestedPlan = JSON.parse(nestedPlanRun.stdout);
    assert.equal(nestedPlan.residualRepairs.length, 1, "nested residual selects one owner repair");
    assert.equal(nestedPlan.residualRepairs[0].residualId, orphanResidual.residualId);
    assert.equal(nestedPlan.residualRepairs[0].targetDir, targetOrphan);

    const planFile = join(s.root, "residual-plan.json");
    writeFileSync(planFile, repairPlanRun.stdout);
    const originalOutput = readFileSync(outputFile);
    const originalNested = readFileSync(nestedPath);
    const originalNestedBasic = analyzeHeaderFileBasic(nestedPath);
    const originalNestedNonHeader = hashRanges(nestedPath, [
      { start: originalNestedBasic.terminatorEnd, end: null },
    ]);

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
    const applyOut = JSON.parse(apply.stdout);
    assert.equal(applyOut.status, "applied");
    assert.equal(applyOut.residualRepairs.length, 1);
    assert.equal(applyOut.residualRepairs[0].residualId, orphanResidual.residualId);
    assert.equal(applyOut.residualRepairs[0].nestedRewrites.length, 1, "apply reports nested rewrite");
    assert.equal(applyOut.residualRepairs[0].nestedRewrites[0].relativePath, "run-0/session.jsonl");
    assert.equal(existsSync(orphanDir), false, "old orphan dir removed from source bucket");
    assert.equal(existsSync(targetOrphan), true, "target companion dir created");
    assert.equal(existsSync(s.targetParent), true);
    assert.equal(readFileSync(join(targetOrphan, "run-0", "output.md")).equals(originalOutput), true);
    const targetNested = join(targetOrphan, "run-0", "session.jsonl");
    const targetNestedBasic = analyzeHeaderFileBasic(targetNested);
    assert.equal(targetNestedBasic.status, "header");
    assert.equal(targetNestedBasic.headerCwd, fx.newCwd, "nested cwd rewritten to mapped new cwd");
    assert.equal(targetNestedBasic.parentSession, targetParent, "nested parentSession rewritten to migrated parent");
    assert.equal(
      hashRanges(targetNested, [{ start: targetNestedBasic.terminatorEnd, end: null }]),
      originalNestedNonHeader,
      "nested non-header bytes preserved byte-for-byte",
    );
    assert.notDeepEqual(readFileSync(targetNested), originalNested, "nested header bytes changed by rewrite");
    const outputStat = statSync(join(targetOrphan, "run-0", "output.md"));
    assert.equal(Math.round(outputStat.mtimeMs), fixedMs, "mtime preserved on adopted companion file");
    assert.equal(outputStat.mode & 0o777, 0o640, "mode preserved on adopted companion file");
    assert.equal(Math.round(statSync(targetNested).mtimeMs), fixedMs, "mtime preserved on nested session");
    assert.equal(statSync(targetNested).mode & 0o777, 0o640, "mode preserved on nested session");

    const journalLines = readFileSync(join(fx.stateDir, "tx", applyOut.txid, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const nestedBackup = journalLines.find(
      (ev) => ev.event === "header-backup" && ev.scope === "nested" && ev.relativePath === "run-0/session.jsonl",
    );
    assert.ok(nestedBackup, "header-backup scope=nested written before commit-companion");
    assert.equal(nestedBackup.residualId, orphanResidual.residualId);
    assert.equal(nestedBackup.sourcePath, nestedPath);
    assert.equal(nestedBackup.targetPath, targetNested);
    assert.ok(
      journalLines.findIndex((ev) => ev.event === "header-backup" && ev.scope === "nested") <
        journalLines.findIndex((ev) => ev.event === "commit-companion"),
      "nested header-backup precedes commit-companion",
    );

    const verifyTx = cli(fx, ["verify", "--tx", applyOut.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(verifyTx.status, 0, verifyTx.stderr + verifyTx.stdout);
    const txOut = JSON.parse(verifyTx.stdout);
    assert.equal(txOut.ok, true);
    assert.deepEqual(txOut.failures, [], "verify V6 green after residual adopt");

    const verifyPlan = cli(fx, ["verify", "--plan", planFile, "--json", ...migrateArgs(fx)]);
    assert.equal(verifyPlan.status, 0, verifyPlan.stderr + verifyPlan.stdout);
    assert.deepEqual(JSON.parse(verifyPlan.stdout).failures, []);

    const secondPlanRun = planJson(fx);
    assert.equal(secondPlanRun.status, 0, secondPlanRun.stderr + secondPlanRun.stdout);
    const secondPlan = JSON.parse(secondPlanRun.stdout);
    assert.equal(secondPlan.summary.moveable, 0, "second plan has no moveable items");
    const secondReportRun = planJson(fx, ["--residual"]);
    assert.equal(secondReportRun.status, 0, secondReportRun.stderr + secondReportRun.stdout);
    const secondReport = JSON.parse(secondReportRun.stdout);
    assert.ok(
      !secondReport.residuals.some((r) => r.class === "orphan-companion-dir" && r.path === orphanDir),
      "adopted orphan no longer reported",
    );
    assert.ok(
      !secondReport.residuals.some((r) => r.class === "nested-parent-dangling" && r.path === targetNested),
      "rewritten nested session is no longer dangling",
    );
    const secondRepairRun = planJson(fx, ["--repair-all"]);
    assert.equal(secondRepairRun.status, 0, secondRepairRun.stderr + secondRepairRun.stdout);
    assert.deepEqual(JSON.parse(secondRepairRun.stdout).residualRepairs, [], "second plan has no duplicate repair");

    const rollback = cli(fx, ["rollback", "--tx", applyOut.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(rollback.status, 0, rollback.stderr + rollback.stdout);
    assert.equal(JSON.parse(rollback.stdout).status, "rolled-back");
    assert.equal(existsSync(orphanDir), true, "orphan dir restored to old bucket");
    assert.equal(existsSync(targetOrphan), false, "target companion dir removed by rollback");
    assert.equal(readFileSync(outputFile).equals(originalOutput), true);
    assert.equal(readFileSync(nestedPath).equals(originalNested), true, "rollback restores nested original bytes");
    assert.equal(
      Math.round(statSync(nestedPath).mtimeMs),
      fixedMs,
      "rollback restores nested mtime",
    );
    assert.equal(statSync(nestedPath).mode & 0o777, 0o640, "rollback preserves nested mode");
    const restoredStat = statSync(outputFile);
    assert.equal(Math.round(restoredStat.mtimeMs), fixedMs, "rollback preserves mtime");
    assert.equal(restoredStat.mode & 0o777, 0o640, "rollback preserves mode");
  } finally {
    s.cleanup();
  }
});

test("positive: --repair class and --repair-all select and apply the same opt-in repair", () => {
  {
    const s = setupMigratedParentWithOrphan();
    try {
      const { fx, orphanDir, targetOrphan } = s;
      const classPlanRun = planJson(fx, ["--repair", "orphan-companion-adopt"]);
      assert.equal(classPlanRun.status, 0, classPlanRun.stderr + classPlanRun.stdout);
      const classPlan = JSON.parse(classPlanRun.stdout);
      assert.equal(classPlan.residualRepairs.length, 1);
      assert.equal(classPlan.residualRepairs[0].sourceDir, orphanDir);

      const apply = cli(fx, [
        "apply",
        "--yes",
        "--ignore-fresh",
        "--repair",
        "orphan-companion-adopt",
        "--json",
        ...migrateArgs(fx),
        ...mapArgs(fx),
      ]);
      assert.equal(apply.status, 0, apply.stderr + apply.stdout);
      const out = JSON.parse(apply.stdout);
      assert.equal(existsSync(targetOrphan), true);
      assert.equal(existsSync(orphanDir), false);
      const verify = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
      assert.equal(verify.status, 0, verify.stderr + verify.stdout);
      assert.deepEqual(JSON.parse(verify.stdout).failures, []);
    } finally {
      s.cleanup();
    }
  }
  {
    const s = setupMigratedParentWithOrphan();
    try {
      const { fx, orphanDir, targetOrphan } = s;
      const apply = cli(fx, [
        "apply",
        "--yes",
        "--ignore-fresh",
        "--repair-all",
        "--json",
        ...migrateArgs(fx),
        ...mapArgs(fx),
      ]);
      assert.equal(apply.status, 0, apply.stderr + apply.stdout);
      const out = JSON.parse(apply.stdout);
      assert.equal(out.residualRepairs.length, 1);
      assert.equal(existsSync(targetOrphan), true);
      assert.equal(existsSync(orphanDir), false);
      const verify = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
      assert.equal(verify.status, 0, verify.stderr + verify.stdout);
      assert.deepEqual(JSON.parse(verify.stdout).failures, []);
    } finally {
      s.cleanup();
    }
  }
});

test("target companion exists blocks selection and apply (exit 3, zero writes); not opt-in stays untouched", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, targetOrphan } = s;
    mkdirSync(targetOrphan, { recursive: true });
    const marker = join(targetOrphan, "existing.txt");
    writeFileSync(marker, "existing target companion\n");
    const beforeSessions = snapshotTree(fx.sessionsDir);
    const txBefore = readdirSync(join(fx.stateDir, "tx")).sort();

    const report = planJson(fx, ["--residual"]);
    assert.equal(report.status, 0, report.stderr + report.stdout);
    const reportPlan = JSON.parse(report.stdout);
    const blocked = reportPlan.residuals.find(
      (r) => r.class === "orphan-companion-dir" && r.path === orphanDir,
    );
    assert.ok(blocked, "blocked orphan reported");
    assert.equal(blocked.blockedBy, "target-companion-exists");
    assert.equal(blocked.repairable, false);
    assert.equal(blocked.candidateTarget, targetOrphan);

    const selected = planJson(fx, ["--repair-all"]);
    assert.equal(selected.status, 3, selected.stderr + selected.stdout);
    assert.match(selected.stderr, /target-companion-exists/);
    const selectedPlan = JSON.parse(selected.stdout);
    assert.deepEqual(selectedPlan.residualRepairs, []);
    assert.ok(
      selectedPlan.conflicts.some((c) => c.class === "target-companion-exists" && c.blocking === true),
      "blocking target-companion-exists conflict present",
    );

    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 3, apply.stderr + apply.stdout);
    assert.match(apply.stderr, /target-companion-exists/);
    assert.deepEqual(readdirSync(join(fx.stateDir, "tx")).sort(), txBefore, "blocked apply creates no new tx");
    assert.deepEqual(diffSnapshots(beforeSessions, snapshotTree(fx.sessionsDir)), [], "zero writes on conflict");

    // No opt-in flags: orphan dir is report-only and stays untouched.
    const defaultPlanRun = planJson(fx);
    assert.equal(defaultPlanRun.status, 0, defaultPlanRun.stderr + defaultPlanRun.stdout);
    assert.equal("residuals" in JSON.parse(defaultPlanRun.stdout), false);
    const noOptIn = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(noOptIn.status, 0, noOptIn.stderr + noOptIn.stdout);
    assert.equal(JSON.parse(noOptIn.stdout).status, "nothing-to-do");
    assert.equal(existsSync(orphanDir), true, "unselected orphan untouched");
    assert.equal(readFileSync(marker, "utf8"), "existing target companion\n");
    assert.deepEqual(diffSnapshots(beforeSessions, snapshotTree(fx.sessionsDir)), [], "unselected tree untouched");
  } finally {
    s.cleanup();
  }
});

test("stem ambiguity is report-only and never repaired", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, stem, root } = s;
    const otherCwd = join(root, "other-app");
    const otherBucket = encodeBucketName(otherCwd);
    mkdirSync(join(fx.sessionsDir, otherBucket), { recursive: true });
    writeFileSync(
      join(fx.sessionsDir, otherBucket, `${stem}.jsonl`),
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "sess-parent-other",
        timestamp: "t",
        cwd: otherCwd,
      })}
{"type":"message","id":"o1"}
`,
    );
    const beforeSessions = snapshotTree(fx.sessionsDir);

    const planReport = planJson(fx, ["--residual"]);
    assert.equal(planReport.status, 0, planReport.stderr + planReport.stdout);
    const reportPlan = JSON.parse(planReport.stdout);
    const ambiguous = reportPlan.residuals.find(
      (r) => r.class === "orphan-companion-dir" && r.path === orphanDir,
    );
    assert.ok(ambiguous, "ambiguous orphan reported");
    assert.equal(ambiguous.repairable, false);
    assert.equal(ambiguous.repairClass, null);
    assert.match(ambiguous.reason, /stem-ambiguous/);

    const all = planJson(fx, ["--repair-all"]);
    assert.equal(all.status, 0, all.stderr + all.stdout);
    assert.deepEqual(JSON.parse(all.stdout).residualRepairs, [], "ambiguous orphan not selected by --repair-all");

    const byId = planJson(fx, ["--repair-id", ambiguous.residualId]);
    assert.equal(byId.status, 0, byId.stderr + byId.stdout);
    assert.deepEqual(JSON.parse(byId.stdout).residualRepairs, [], "ambiguous orphan not repaired by --repair-id");

    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    assert.equal(JSON.parse(apply.stdout).status, "nothing-to-do");
    assert.equal(existsSync(orphanDir), true, "ambiguous orphan stays in place");
    assert.deepEqual(diffSnapshots(beforeSessions, snapshotTree(fx.sessionsDir)), [], "zero writes");
  } finally {
    s.cleanup();
  }
});

test("positive: nested->nested parentSession inside adopted orphan dir is rewritten to target nested path", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, targetOrphan } = s;
    const parentNestedPath = join(orphanDir, "run-0", "parent-nested.jsonl");
    writeFileSync(
      parentNestedPath,
      `${JSON.stringify({ type: "session", version: 3, id: "nested-parent", timestamp: "t", cwd: fx.oldCwd })}\n{"type":"message","id":"np1"}\n`,
    );
    const childNestedPath = join(orphanDir, "run-0", "child-nested.jsonl");
    writeFileSync(
      childNestedPath,
      `${JSON.stringify({ type: "session", version: 3, id: "nested-child", timestamp: "t", cwd: fx.oldCwd, parentSession: parentNestedPath })}\n{"type":"message","id":"nc1"}\n`,
    );
    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    const out = JSON.parse(apply.stdout);
    assert.equal(existsSync(orphanDir), false);
    assert.equal(existsSync(targetOrphan), true);
    const targetParentNested = join(targetOrphan, "run-0", "parent-nested.jsonl");
    const targetChildNested = join(targetOrphan, "run-0", "child-nested.jsonl");
    const parentBasic = analyzeHeaderFileBasic(targetParentNested);
    assert.equal(parentBasic.headerCwd, fx.newCwd, "nested parent cwd rewritten");
    assert.equal(parentBasic.parentSession, null);
    const childBasic = analyzeHeaderFileBasic(targetChildNested);
    assert.equal(childBasic.headerCwd, fx.newCwd, "nested child cwd rewritten");
    assert.equal(childBasic.parentSession, targetParentNested, "nested->nested parentSession retargeted");
    const verify = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(verify.status, 0, verify.stderr + verify.stdout);
    assert.deepEqual(JSON.parse(verify.stdout).failures, [], "verify V6 green with nested->nested rewrite");
  } finally {
    s.cleanup();
  }
});

function runNestedReportOnlyCase(name, mutate, expectedReason) {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, targetOrphan, nestedPath } = s;
    mutate(s);
    const originalNested = readFileSync(nestedPath);
    const report = planJson(fx, ["--residual"]);
    assert.equal(report.status, 0, report.stderr + report.stdout);
    const reportPlan = JSON.parse(report.stdout);
    const orphanResidual = reportPlan.residuals.find(
      (r) => r.class === "orphan-companion-dir" && r.path === orphanDir,
    );
    assert.ok(orphanResidual, `${name}: orphan residual reported`);
    assert.equal(orphanResidual.repairable, true, `${name}: orphan adopt remains eligible`);
    const nestedResidual = reportPlan.residuals.find(
      (r) => r.class === "nested-parent-dangling" && r.path === nestedPath,
    );
    assert.ok(nestedResidual, `${name}: nested dangling residual reported`);
    assert.equal(nestedResidual.repairable, false, `${name}: nested rewrite is report-only`);
    assert.equal(nestedResidual.repairClass, null, `${name}: no repair class for uncertain nested`);
    assert.equal(nestedResidual.candidateTarget, null, `${name}: no nested candidate target`);
    assert.match(String(nestedResidual.reportOnlyReason), expectedReason, `${name}: report-only reason`);

    const repairPlanRun = planJson(fx, ["--repair-all"]);
    assert.equal(repairPlanRun.status, 0, repairPlanRun.stderr + repairPlanRun.stdout);
    const repairPlan = JSON.parse(repairPlanRun.stdout);
    assert.equal(repairPlan.residualRepairs.length, 1);
    const nestedRepair = repairPlan.residualRepairs[0].nestedSessions.find(
      (n) => n.relativePath === "run-0/session.jsonl",
    );
    assert.ok(nestedRepair, `${name}: repair still carries nested entry`);
    assert.equal(nestedRepair.rewriteEligible, false, `${name}: nested rewrite not eligible`);
    assert.equal(nestedRepair.cwd.to, nestedRepair.cwd.from, `${name}: cwd to stays from`);
    assert.equal(nestedRepair.parentSession.to, nestedRepair.parentSession.from, `${name}: parent to stays from`);

    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 0, `${name}: ${apply.stderr}${apply.stdout}`);
    const out = JSON.parse(apply.stdout);
    assert.equal(out.residualRepairs[0].nestedRewrites.length, 0, `${name}: no nested rewrite applied`);
    assert.equal(existsSync(orphanDir), false);
    assert.equal(existsSync(targetOrphan), true);
    const targetNested = join(targetOrphan, "run-0", "session.jsonl");
    assert.deepEqual(readFileSync(targetNested), originalNested, `${name}: nested bytes moved verbatim`);
    const verify = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(verify.status, 0, `${name}: ${verify.stderr}${verify.stdout}`);
    assert.deepEqual(JSON.parse(verify.stdout).failures, [], `${name}: verify V6 green on verbatim nested`);
  } finally {
    s.cleanup();
  }
}

test("negative: nested key-ambiguous header stays report-only and is moved verbatim", () => {
  runNestedReportOnlyCase(
    "ambiguous",
    ({ fx, nestedPath }) => {
      writeFileSync(
        nestedPath,
        `{"type":"session","version":3,"id":"orphan-nested","cwd":"${fx.oldCwd}","cwd":"/other-place","parentSession":"${fx.parentPath}"}\n{"type":"message","id":"n1"}\n`,
      );
    },
    /header-key-ambiguous/,
  );
});

test("negative: nested cwd unmapped stays report-only and is moved verbatim", () => {
  runNestedReportOnlyCase(
    "cwd-unmapped",
    (s) => {
      const { fx, nestedPath } = s;
      writeFileSync(
        nestedPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: "orphan-nested",
          timestamp: "t",
          cwd: join(s.root, "unmapped-nested-cwd"),
          parentSession: fx.parentPath,
        })}\n{"type":"message","id":"n1"}\n`,
      );
    },
    /cwd-unmapped/,
  );
});

test("negative: nested parent target missing stays report-only and is moved verbatim", () => {
  runNestedReportOnlyCase(
    "parent-missing",
    ({ fx, nestedPath }) => {
      writeFileSync(
        nestedPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: "orphan-nested",
          timestamp: "t",
          cwd: fx.oldCwd,
          parentSession: join(fx.sessionsDir, fx.oldBucket, "missing-parent.jsonl"),
        })}\n{"type":"message","id":"n1"}\n`,
      );
    },
    /parent-target-missing/,
  );
});

test("negative: multi-candidate nested parent stem ambiguity stays report-only and is moved verbatim", () => {
  runNestedReportOnlyCase(
    "parent-stem-ambiguous",
    (s) => {
      const { fx, nestedPath } = s;
      for (const name of ["dup-a", "dup-b"]) {
        const cwd = join(s.root, name);
        const bucket = encodeBucketName(cwd);
        mkdirSync(join(fx.sessionsDir, bucket), { recursive: true });
        writeFileSync(
          join(fx.sessionsDir, bucket, "dup-parent.jsonl"),
          `${JSON.stringify({ type: "session", version: 3, id: `dup-${name}`, timestamp: "t", cwd })}\n{"type":"message","id":"${name}"}\n`,
        );
      }
      writeFileSync(
        nestedPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: "orphan-nested",
          timestamp: "t",
          cwd: fx.oldCwd,
          parentSession: join(fx.sessionsDir, fx.oldBucket, "dup-parent.jsonl"),
        })}\n{"type":"message","id":"n1"}\n`,
      );
    },
    /parent-stem-ambiguous/,
  );
});

test("negative: target bucket encoding collision stays report-only and is moved verbatim", () => {
  runNestedReportOnlyCase(
    "bucket-collision",
    ({ fx, nestedPath }) => {
      const foreignCwd = join(fx.root, "foreign-collision-app");
      writeFileSync(
        join(fx.sessionsDir, fx.newBucket, "foreign-collision.jsonl"),
        `${JSON.stringify({ type: "session", version: 3, id: "foreign-collision", timestamp: "t", cwd: foreignCwd })}\n{"type":"message","id":"f1"}\n`,
      );
      writeFileSync(
        nestedPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: "orphan-nested",
          timestamp: "t",
          cwd: fx.oldCwd,
          parentSession: fx.parentPath,
        })}\n{"type":"message","id":"n1"}\n`,
      );
    },
    /bucket-encoding-collision/,
  );
});

test("rollback: nested rewrite append-only refuses by default and --rollback-policy append preserves appended bytes", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, targetOrphan, nestedPath, fixedMs } = s;
    const originalNested = readFileSync(nestedPath);
    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    const out = JSON.parse(apply.stdout);
    const targetNested = join(targetOrphan, "run-0", "session.jsonl");
    const appended = Buffer.from('{"type":"message","id":"appended-1"}\n', "utf8");
    writeFileSync(targetNested, Buffer.concat([readFileSync(targetNested), appended]));
    const newerDate = new Date("2020-02-04T05:06:07.000Z");
    utimesSync(targetNested, newerDate, newerDate);

    const refuse = cli(fx, ["rollback", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(refuse.status, 7, refuse.stderr + refuse.stdout);
    const refuseOut = JSON.parse(refuse.stdout);
    assert.equal(refuseOut.status, "refused");
    assert.equal(refuseOut.code, "append-only-needs-policy");
    assert.equal(existsSync(orphanDir), false, "refused rollback writes nothing");
    assert.equal(existsSync(targetOrphan), true);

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
    const nestedTask = appendOut.files.find((f) => f.scope === "nested");
    assert.ok(nestedTask, "nested header task reported in rollback files");
    assert.equal(nestedTask.state, "append-only");
    assert.equal(nestedTask.extraBytes, appended.length);
    assert.equal(existsSync(orphanDir), true);
    assert.equal(existsSync(targetOrphan), false);
    const restored = readFileSync(nestedPath);
    assert.equal(restored.length, originalNested.length + appended.length, "length = original + appended");
    const origHeaderEnd = originalNested.indexOf(0x0a) + 1;
    assert.equal(
      restored.subarray(0, origHeaderEnd).equals(originalNested.subarray(0, origHeaderEnd)),
      true,
      "original header line restored",
    );
    assert.equal(
      restored.subarray(restored.length - appended.length).equals(appended),
      true,
      "appended bytes preserved",
    );
    assert.equal(Math.round(statSync(nestedPath).mtimeMs), Math.round(newerDate.getTime()), "append rollback keeps newer mtime");
    assert.equal(statSync(nestedPath).mode & 0o777, 0o640, "nested mode preserved");
    assert.equal(Math.round(statSync(nestedPath).mtimeMs) >= fixedMs, true);
  } finally {
    s.cleanup();
  }
});

test("tampered --plan: mutating nested rewrite targets in a repair plan fails checksum (exit 5) with zero writes", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx } = s;
    const planRun = planJson(fx, ["--repair-all"]);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    assert.equal(plan.residualRepairs.length, 1);
    assert.ok(plan.residualRepairs[0].nestedSessions[0].parentSession.to, "plan carries nested parent target");
    assert.ok(plan.residualRepairs[0].nestedSessions[0].cwd.to, "plan carries nested cwd target");
    const beforeSessions = snapshotTree(fx.sessionsDir);
    const txBefore = readdirSync(join(fx.stateDir, "tx")).sort();

    for (const [label, mutate] of [
      ["parentSession", (p) => { p.residualRepairs[0].nestedSessions[0].parentSession.to = join(s.root, "evil-parent.jsonl"); }],
      ["cwd", (p) => { p.residualRepairs[0].nestedSessions[0].cwd.to = join(s.root, "evil-cwd"); }],
    ]) {
      const tampered = JSON.parse(planRun.stdout);
      mutate(tampered);
      const tamperedFile = join(s.root, `tampered-${label}.json`);
      writeFileSync(tamperedFile, JSON.stringify(tampered, null, 2));
      const apply = cli(fx, ["apply", "--plan", tamperedFile, "--yes", "--ignore-fresh", "--json", ...migrateArgs(fx)]);
      assert.equal(apply.status, 5, `${label}: ${apply.stderr}${apply.stdout}`);
      assert.match(apply.stderr, /planChecksum mismatch/);
      assert.deepEqual(diffSnapshots(beforeSessions, snapshotTree(fx.sessionsDir)), [], `${label}: zero writes`);
      assert.deepEqual(readdirSync(join(fx.stateDir, "tx")).sort(), txBefore, `${label}: no new tx`);
    }
  } finally {
    s.cleanup();
  }
});

test("liveness: fake /proc referencing a to-be-rewritten nested session path blocks apply (exit 5, zero writes)", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, nestedPath } = s;
    const fakeProc = join(s.root, "fake-proc");
    const pid = 515151;
    mkdirSync(join(fakeProc, String(pid)), { recursive: true });
    writeFileSync(
      join(fakeProc, String(pid), "cmdline"),
      ["node", "pi", "--session", nestedPath].join("\0") + "\0",
    );
    const before = snapshotTree(fx.sessionsDir);
    const txBefore = readdirSync(join(fx.stateDir, "tx")).sort();
    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      "--proc-dir",
      fakeProc,
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 5, apply.stderr + apply.stdout);
    assert.match(apply.stderr, new RegExp(`pid=${pid}`));
    assert.match(apply.stderr, /live activity/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero session writes");
    assert.deepEqual(readdirSync(join(fx.stateDir, "tx")).sort(), txBefore, "no new tx");
  } finally {
    s.cleanup();
  }
});

test("verify V6 catches a corrupted nested header after residual adopt rewrite", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, targetOrphan, targetParent } = s;
    const apply = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--repair-all",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    const out = JSON.parse(apply.stdout);
    const targetNested = join(targetOrphan, "run-0", "session.jsonl");
    const bytes = readFileSync(targetNested, "utf8");
    const tail = bytes.slice(bytes.indexOf("\n") + 1);
    writeFileSync(
      targetNested,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "orphan-nested",
        timestamp: "t",
        cwd: fx.oldCwd,
        parentSession: targetParent,
      })}\n${tail}`,
    );
    const verify = cli(fx, ["verify", "--tx", out.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(verify.status, 7, verify.stderr + verify.stdout);
    const failures = JSON.parse(verify.stdout).failures;
    assert.ok(
      failures.some((f) => f.rule === "V6" && /nested header cwd/.test(f.detail)),
      "V6 reports nested header cwd mismatch",
    );
  } finally {
    s.cleanup();
  }
});
