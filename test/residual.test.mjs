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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import { encodeBucketName } from "../lib/paths.mjs";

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

test("positive: --repair-id adopts orphan companion verbatim; verify --tx V6 green; idempotent; rollback clean", () => {
  const s = setupMigratedParentWithOrphan();
  try {
    const { fx, orphanDir, targetOrphan, outputFile, nestedPath, fixedMs, stem } = s;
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
    assert.ok(
      reportPlan.residuals.some((r) => r.class === "nested-parent-dangling" && r.path === nestedPath),
      "nested dangling parent reported separately",
    );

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
    const orphanConflict = repairPlan.conflicts.find(
      (c) => c.class === "orphan-companion-dir" && c.path === orphanDir,
    );
    assert.equal(orphanConflict.resolvedBy, orphanResidual.residualId, "orphan conflict marked resolvedBy");

    const planFile = join(s.root, "residual-plan.json");
    writeFileSync(planFile, repairPlanRun.stdout);
    const originalOutput = readFileSync(outputFile);
    const originalNested = readFileSync(nestedPath);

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
    assert.equal(existsSync(orphanDir), false, "old orphan dir removed from source bucket");
    assert.equal(existsSync(targetOrphan), true, "target companion dir created");
    assert.equal(existsSync(s.targetParent), true);
    assert.equal(readFileSync(join(targetOrphan, "run-0", "output.md")).equals(originalOutput), true);
    const targetNested = join(targetOrphan, "run-0", "session.jsonl");
    assert.deepEqual(readFileSync(targetNested), originalNested, "nested session bytes moved verbatim");
    const outputStat = statSync(join(targetOrphan, "run-0", "output.md"));
    assert.equal(Math.round(outputStat.mtimeMs), fixedMs, "mtime preserved on adopted companion file");
    assert.equal(outputStat.mode & 0o777, 0o640, "mode preserved on adopted companion file");
    assert.equal(Math.round(statSync(targetNested).mtimeMs), fixedMs, "mtime preserved on nested session");
    assert.equal(statSync(targetNested).mode & 0o777, 0o640, "mode preserved on nested session");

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
    const secondRepairRun = planJson(fx, ["--repair-all"]);
    assert.equal(secondRepairRun.status, 0, secondRepairRun.stderr + secondRepairRun.stdout);
    assert.deepEqual(JSON.parse(secondRepairRun.stdout).residualRepairs, [], "second plan has no duplicate repair");

    const rollback = cli(fx, ["rollback", "--tx", applyOut.txid, "--json", ...migrateArgs(fx)]);
    assert.equal(rollback.status, 0, rollback.stderr + rollback.stdout);
    assert.equal(JSON.parse(rollback.stdout).status, "rolled-back");
    assert.equal(existsSync(orphanDir), true, "orphan dir restored to old bucket");
    assert.equal(existsSync(targetOrphan), false, "target companion dir removed by rollback");
    assert.equal(readFileSync(outputFile).equals(originalOutput), true);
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
