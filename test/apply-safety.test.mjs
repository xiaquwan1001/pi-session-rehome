import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { computePlanChecksum } from "../lib/plan.mjs";
import { encodeBucketName } from "../lib/paths.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-apply-safety-"));
  const fx = buildMigrateFixture(root, options);
  return { root, fx };
}
function cli(fx, args) {
  return runCli(args, { env: { HOME: fx.home } });
}
function mapArgs(fx, extra = []) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd, ...extra];
}
const minimal = { includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false };

function buildPlanFile(root, fx, name = "plan.json", mapArgsList = mapArgs(fx)) {
  const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgsList, "--fresh-window", "0"]);
  assert.equal(planRun.status, 0, planRun.stderr);
  const planFile = join(root, name);
  writeFileSync(planFile, planRun.stdout);
  return { plan: JSON.parse(planRun.stdout), planFile };
}

function addSecondSourceMapping(fx) {
  const oldCwd = join(fx.root, "old-b");
  const newCwd = join(fx.root, "new-b");
  const oldBucket = encodeBucketName(oldCwd);
  const newBucket = encodeBucketName(newCwd);
  const fileName = "2026-01-01T00-00-03-000Z_sess-b.jsonl";
  const sessionPath = join(fx.sessionsDir, oldBucket, fileName);
  mkdirSync(dirname(sessionPath), { recursive: true });
  writeFileSync(
    sessionPath,
    `${JSON.stringify({ type: "session", version: 3, id: "sess-b", timestamp: "t", cwd: oldCwd })}\n{"type":"message","id":"b1"}\n`,
  );
  return { oldCwd, newCwd, oldBucket, newBucket, fileName, sessionPath };
}

function doubleMapArgs(fx, second) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd, "--from", second.oldCwd, "--to", second.newCwd];
}

test("P1-1 tampered plan sourcePath/companionDir.to/artifacts targetArtifacts escape sessionsDir => exit 2 zero writes", () => {
  for (const kind of ["sourcePath", "companionDir.to", "artifacts.targetArtifacts"]) {
    const { root, fx } = setup();
    try {
      const { plan } = buildPlanFile(root, fx);
      const original = JSON.parse(JSON.stringify(plan));
      if (kind === "sourcePath") {
        const item = plan.items.find((it) => it.status === "move");
        item.sourcePath = join(root, "outside-sessions", "tampered.jsonl");
      } else if (kind === "companionDir.to") {
        const item = plan.items.find((it) => it.status === "move" && it.companionDir?.to);
        assert.ok(item, "move item with companionDir.to");
        item.companionDir.to = join(root, "outside-sessions", "tampered-companion");
      } else {
        const entry = plan.artifactsByBucket.find((e) => e.fullyMigrated);
        assert.ok(entry, "fullyMigrated artifacts entry");
        entry.targetArtifacts = join(root, "outside-sessions", "subagent-artifacts");
      }
      plan.planChecksum = computePlanChecksum(plan);
      const planFile = join(root, "tampered-plan.json");
      writeFileSync(planFile, JSON.stringify(plan));
      const before = snapshotTree(fx.sessionsDir);
      const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), "--json"]);
      assert.equal(r.status, 2, `${kind}: ${r.stderr}${r.stdout}`);
      assert.match(r.stderr, /unsafe|escape/i, kind);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], `${kind}: zero writes`);
      assert.equal(existsSync(join(fx.stateDir, "tx")), false, `${kind}: no tx directory`);
      assert.ok(original.items.length > 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("P2 artifacts: tampered targetBucket+targetArtifacts kept inside sessionsDir => exit 2 zero writes zero deletes", () => {
  const { root, fx } = setup();
  try {
    const { plan } = buildPlanFile(root, fx);
    const entry = plan.artifactsByBucket.find((e) => e.fullyMigrated);
    assert.ok(entry, "fullyMigrated artifacts entry");
    assert.ok(entry.targetBucket && entry.targetBucket !== encodeBucketName(join(root, "not-a-target")), "bucket was a real move target");
    const tamperedBucket = encodeBucketName(join(root, "not-a-target"));
    entry.targetBucket = tamperedBucket;
    entry.targetArtifacts = join(fx.sessionsDir, tamperedBucket, "subagent-artifacts");
    plan.planChecksum = computePlanChecksum(plan);
    const planFile = join(root, "tampered-artifacts-bucket-plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const before = snapshotTree(fx.sessionsDir);
    const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), "--json"]);
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.match(r.stderr, /unsafe|target bucket/i);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes and zero deletes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx directory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-3 double mapping: artifacts target rebound to another mapping's target bucket or a non-target bucket => exit 2 zero writes zero deletes", () => {
  for (const targetKind of ["other-mapping-target", "non-target"]) {
    const { root, fx } = setup();
    try {
      const second = addSecondSourceMapping(fx);
      const mapList = doubleMapArgs(fx, second);
      const { plan } = buildPlanFile(root, fx, "plan.json", mapList);
      const entry = plan.artifactsByBucket.find((e) => e.fullyMigrated && e.bucket === fx.oldBucket);
      assert.ok(entry, "oldA fullyMigrated artifacts entry");
      assert.equal(entry.targetBucket, fx.newBucket, "oldA artifacts target newA");
      const tamperedBucket =
        targetKind === "other-mapping-target" ? second.newBucket : encodeBucketName(join(root, "not-a-target"));
      entry.targetBucket = tamperedBucket;
      entry.targetArtifacts = join(fx.sessionsDir, tamperedBucket, "subagent-artifacts");
      plan.planChecksum = computePlanChecksum(plan);
      const planFile = join(root, `tampered-${targetKind}.json`);
      writeFileSync(planFile, JSON.stringify(plan));
      const before = snapshotTree(fx.sessionsDir);
      const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapList, "--json"]);
      assert.equal(r.status, 2, `${targetKind}: ${r.stderr}${r.stdout}`);
      assert.match(r.stderr, /unsafe|target bucket/i, targetKind);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], `${targetKind}: zero writes and zero deletes`);
      assert.equal(existsSync(join(fx.stateDir, "tx")), false, `${targetKind}: no tx directory`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("P1-3 double mapping: normal oldA->newA artifacts migration still succeeds", () => {
  const { root, fx } = setup();
  try {
    const second = addSecondSourceMapping(fx);
    const mapList = doubleMapArgs(fx, second);
    const { planFile } = buildPlanFile(root, fx, "plan.json", mapList);
    const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapList, "--json"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(
      existsSync(join(fx.sessionsDir, fx.newBucket, "subagent-artifacts", "run-0_worker_meta.json")),
      true,
      "oldA artifacts moved to newA",
    );
    assert.equal(existsSync(join(fx.sessionsDir, fx.oldBucket, "subagent-artifacts")), false, "oldA artifacts removed");
    assert.equal(existsSync(second.sessionPath), false, "oldB session moved");
    assert.equal(
      existsSync(join(fx.sessionsDir, second.newBucket, second.fileName)),
      true,
      "oldB session landed in newB bucket",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-2 drift on companion transcript, artifacts file, nested session body => exit 5 zero writes no tx", () => {
  const cases = ["transcript", "artifacts", "nested"];
  for (const kind of cases) {
    const { root, fx } = setup();
    try {
      const { planFile } = buildPlanFile(root, fx);
      if (kind === "transcript") {
        writeFileSync(fx.transcriptPath, readFileSync(fx.transcriptPath, "utf8") + "drift\n");
      } else if (kind === "artifacts") {
        const meta = join(fx.artifactsDir, "run-0_worker_meta.json");
        writeFileSync(meta, readFileSync(meta, "utf8") + " ");
      } else {
        writeFileSync(fx.nestedSessionPath, readFileSync(fx.nestedSessionPath, "utf8") + '{"type":"message","id":"d"}\n');
      }
      const before = snapshotTree(fx.sessionsDir);
      const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), "--json"]);
      assert.equal(r.status, 5, `${kind}: ${r.stderr}${r.stdout}`);
      assert.match(r.stderr, /plan drift|plan-drift/, kind);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], `${kind}: zero writes`);
      assert.equal(existsSync(join(fx.stateDir, "tx")), false, `${kind}: no tx residual`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("P2-8 mismatched dirs --allow-mismatched-dirs emits warning in result; sessionsDir symlink warns on apply", () => {
  // mismatched dirs warning
  {
    const { root, fx } = setup(minimal);
    try {
      const otherAgent = join(root, "other-agent");
      mkdirSync(otherAgent, { recursive: true });
      const args = [
        "apply",
        "--yes",
        "--ignore-fresh",
        "--agent-dir",
        otherAgent,
        "--sessions-dir",
        fx.sessionsDir,
        "--state-dir",
        fx.stateDir,
        "--proc-dir",
        fx.noProcDir,
        "--hub-dir",
        fx.noHubDir,
        "--pi-web-dir",
        fx.noWebDir,
        "--pan-sync-dir",
        fx.noPanDir,
        "--allow-mismatched-dirs",
        ...mapArgs(fx),
        "--json",
      ];
      const r = cli(fx, args);
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.ok(out.warnings.some((w) => w.includes("dirs-consistency") || w.includes("not <agent-dir>/sessions")), "allowed mismatch warning present");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // sessionsDir symlink warning
  {
    const { root, fx } = setup(minimal);
    try {
      const realSessions = join(root, "real-sessions");
      renameSync(fx.sessionsDir, realSessions);
      symlinkSync(realSessions, fx.sessionsDir);
      const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const out = JSON.parse(r.stdout);
      assert.ok(out.warnings.some((w) => w.includes("sessionsDir-symlink")), "symlink sessionsDir warning present");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("P2-9 apply outputs non-blocking liveness warnings (pi-web-sessiond, pan-sync-lock)", () => {
  const { root, fx } = setup(minimal);
  try {
    const webDir = join(root, "web");
    const panDir = join(root, "pan");
    mkdirSync(webDir, { recursive: true });
    mkdirSync(panDir, { recursive: true });
    writeFileSync(join(webDir, "sessiond-owner.json"), JSON.stringify({ pid: process.pid }));
    writeFileSync(join(panDir, "pan-sync.lock"), "");

    const dry = cli(fx, [
      "apply",
      ...migrateArgs(fx),
      "--pi-web-dir",
      webDir,
      "--pan-sync-dir",
      panDir,
      ...mapArgs(fx),
    ]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /liveness-nonblocking/);
    assert.match(dry.stdout, /pi-web-sessiond/);
    assert.match(dry.stdout, /pan-sync-lock/);

    const r = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      ...migrateArgs(fx),
      "--pi-web-dir",
      webDir,
      "--pan-sync-dir",
      panDir,
      ...mapArgs(fx),
      "--json",
    ]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, "applied");
    assert.ok(out.warnings.some((w) => w.includes("pi-web-sessiond")), "sessiond warning");
    assert.ok(out.warnings.some((w) => w.includes("pan-sync-lock")), "pan-sync warning");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-10 D9 --resume pi process outside source subtree is detected; unrelated --resume ignored", () => {
  const { root, fx } = setup(minimal);
  try {
    const fakeProc = join(root, "fake-proc");
    const pid = 515151;
    const outsideCwd = join(root, "outside-cwd");
    mkdirSync(join(fakeProc, String(pid)), { recursive: true });
    mkdirSync(outsideCwd, { recursive: true });
    symlinkSync(outsideCwd, join(fakeProc, String(pid), "cwd"));
    writeFileSync(join(fakeProc, String(pid), "cmdline"), ["pi", "--resume"].join("\0") + "\0");

    const planHit = cli(fx, [
      "plan",
      "--json",
      ...migrateArgs(fx),
      "--proc-dir",
      fakeProc,
      "--fresh-window",
      "0",
      ...mapArgs(fx),
    ]);
    assert.equal(planHit.status, 0, planHit.stderr);
    const hitLive = JSON.parse(planHit.stdout).liveness.live;
    assert.ok(hitLive.some((l) => l.class === "proc-cwd-cmdline" && /--resume/.test(l.detail)), "pi --resume hit");

    const before = snapshotTree(fx.sessionsDir);
    const applyBlocked = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      ...migrateArgs(fx),
      "--proc-dir",
      fakeProc,
      ...mapArgs(fx),
      "--json",
    ]);
    assert.equal(applyBlocked.status, 5, applyBlocked.stderr + applyBlocked.stdout);
    assert.match(applyBlocked.stderr, /pid=515151/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");

    // unrelated process with --resume must not trigger the proc signal
    writeFileSync(join(fakeProc, String(pid), "cmdline"), ["python", "tool.py", "--resume"].join("\0") + "\0");
    const planUnrelated = cli(fx, [
      "plan",
      "--json",
      ...migrateArgs(fx),
      "--proc-dir",
      fakeProc,
      "--fresh-window",
      "0",
      ...mapArgs(fx),
    ]);
    assert.equal(planUnrelated.status, 0, planUnrelated.stderr);
    const unrelatedLive = JSON.parse(planUnrelated.stdout).liveness.live;
    assert.equal(unrelatedLive.some((l) => l.class === "proc-cwd-cmdline"), false, "unrelated --resume not a hit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-11 target bucket unexpected added/changed .jsonl after plan => exit 5 zero writes no tx", () => {
  // added file in previously absent target bucket
  {
    const { root, fx } = setup(minimal);
    try {
      const { planFile } = buildPlanFile(root, fx);
      const targetBucket = join(fx.sessionsDir, fx.newBucket);
      mkdirSync(targetBucket, { recursive: true });
      writeFileSync(
        join(targetBucket, "unexpected.jsonl"),
        `${JSON.stringify({ type: "session", version: 3, id: "unexpected", cwd: fx.newCwd })}\n{"type":"message"}\n`,
      );
      const before = snapshotTree(fx.sessionsDir);
      const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), "--json"]);
      assert.equal(r.status, 5, r.stderr + r.stdout);
      assert.match(r.stderr, /target bucket|target-bucket-drift|changed since plan/i);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
      assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx residual");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // changed existing .jsonl in target bucket
  {
    const { root, fx } = setup(minimal);
    try {
      const targetBucket = join(fx.sessionsDir, fx.newBucket);
      mkdirSync(targetBucket, { recursive: true });
      const existing = join(targetBucket, "existing.jsonl");
      writeFileSync(
        existing,
        `${JSON.stringify({ type: "session", version: 3, id: "existing", cwd: fx.newCwd })}\n{"type":"message"}\n`,
      );
      const { planFile } = buildPlanFile(root, fx);
      writeFileSync(existing, readFileSync(existing, "utf8") + '{"type":"message","id":"changed"}\n');
      const before = snapshotTree(fx.sessionsDir);
      const r = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), "--json"]);
      assert.equal(r.status, 5, r.stderr + r.stdout);
      assert.match(r.stderr, /target bucket|target-bucket-drift|changed since plan/i);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
      assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx residual");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
