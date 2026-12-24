import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { analyzeHeaderFileBasic } from "../lib/header.mjs";
import { encodeBucketName } from "../lib/paths.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-plan-conflicts-"));
  const fx = buildMigrateFixture(root, options);
  return { root, fx };
}
function cli(fx, args) {
  return runCli(args, { env: { HOME: fx.home } });
}
function mapArgs(fx, extra = []) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd, ...extra];
}
const minimalChild = {
  includeCompanion: false,
  includeNested: false,
  includeArtifacts: false,
  includeOrphan: false,
  includeChild: true,
};
const minimal = {
  includeCompanion: false,
  includeNested: false,
  includeArtifacts: false,
  includeOrphan: false,
  includeChild: false,
};

function writeTargetFromSource({ fx, targetPath, newCwd, sameBody }) {
  mkdirSync(dirname(targetPath), { recursive: true });
  if (sameBody) {
    const basic = analyzeHeaderFileBasic(fx.parentPath);
    const tail = readFileSync(fx.parentPath).subarray(basic.terminatorEnd);
    const header = Buffer.from(
      `${JSON.stringify({ type: "session", version: 3, id: "sess-parent", timestamp: "t", cwd: newCwd })}\n`,
      "utf8",
    );
    writeFileSync(targetPath, Buffer.concat([header, tail]));
  } else {
    writeFileSync(
      targetPath,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-other", timestamp: "t", cwd: newCwd })}\n{"type":"message","id":"other"}\n`,
    );
  }
}

test("P1-3 old source + target coexist: same content conflicts without mapping/apply; child parentRef stays on old source", () => {
  const { root, fx } = setup(minimalChild);
  try {
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    writeTargetFromSource({ fx, targetPath, newCwd: fx.newCwd, sameBody: true });

    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0"]);
    assert.equal(planRun.status, 3, planRun.stderr + planRun.stdout);
    assert.match(planRun.stderr, /old-source-and-target-exist/);
    const plan = JSON.parse(planRun.stdout);
    assert.ok(plan.conflicts.some((c) => c.class === "old-source-and-target-exist"), "explicit same-content conflict");
    const oldItem = plan.items.find((it) => it.sourcePath === fx.parentPath);
    assert.equal(oldItem.status, "conflict-old-source-and-target-exist");
    const child = plan.items.find((it) => it.sourcePath === fx.childPath);
    assert.equal(child.parentRef, "parent-stays", "child parentRef must not point at the target file");
    assert.equal(child.header.parentSession.to, fx.parentPath, "child parentSession remains old source");

    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
    assert.match(applyRun.stderr, /conflict|old-source-and-target-exist/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");

    const verifyRun = cli(fx, ["verify", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(verifyRun.status, 7, verifyRun.stderr + verifyRun.stdout);
    const verifyOut = JSON.parse(verifyRun.stdout);
    assert.ok(verifyOut.failures.some((f) => f.rule === "V4"), "verify is red for duplicate old/target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-3 old source + target coexist with different content: conflict, child not rewritten to target, apply exit 3, verify red", () => {
  const { root, fx } = setup(minimalChild);
  try {
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    writeTargetFromSource({ fx, targetPath, newCwd: fx.newCwd, sameBody: false });

    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0"]);
    assert.equal(planRun.status, 3, planRun.stderr + planRun.stdout);
    assert.match(planRun.stderr, /target-exists-session-id/);
    const plan = JSON.parse(planRun.stdout);
    assert.ok(plan.conflicts.some((c) => c.class === "target-exists-session-id"), "target conflict reported");
    const oldItem = plan.items.find((it) => it.sourcePath === fx.parentPath);
    assert.equal(oldItem.status, "conflict-target-exists");
    const child = plan.items.find((it) => it.sourcePath === fx.childPath);
    assert.equal(child.parentRef, "parent-stays");
    assert.equal(child.header.parentSession.to, fx.parentPath, "child must not point at someone else's target file");

    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");

    const verifyRun = cli(fx, ["verify", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(verifyRun.status, 7, verifyRun.stderr + verifyRun.stdout);
    assert.ok(JSON.parse(verifyRun.stdout).failures.some((f) => f.rule === "V4"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-4 file already in target bucket with old header cwd is explicit blocking conflict (not nothing-to-do/verify green)", () => {
  const { root, fx } = setup(minimal);
  try {
    unlinkSync(fx.parentPath);
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(
      targetPath,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-parent", timestamp: "t", cwd: fx.oldCwd })}\n{"type":"message","id":"m1"}\n`,
    );

    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0"]);
    assert.equal(planRun.status, 3, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    assert.ok(plan.conflicts.some((c) => c.class === "target-equals-source"));
    const item = plan.items.find((it) => it.sourcePath === targetPath);
    assert.equal(item.status, "conflict-already-migrated-unresolved-parent");
    assert.ok(item.warnings.includes("target-equals-source"));
    assert.equal(item.targetPath, item.sourcePath);

    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
    assert.match(applyRun.stderr, /conflict|target-equals-source/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");

    const verifyRun = cli(fx, ["verify", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(verifyRun.status, 7, verifyRun.stderr + verifyRun.stdout);
    assert.ok(JSON.parse(verifyRun.stdout).failures.some((f) => f.rule === "V2"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-4 encoding collision (old/new cwd share bucket name) is explicit blocking conflict", () => {
  const { root, fx } = setup(minimal);
  try {
    unlinkSync(fx.parentPath);
    const oldCollisionCwd = join(root, "a", "b-c");
    const newCollisionCwd = join(root, "a-b", "c");
    assert.equal(encodeBucketName(oldCollisionCwd), encodeBucketName(newCollisionCwd), "collision fixture");
    const bucket = encodeBucketName(oldCollisionCwd);
    const collisionPath = join(fx.sessionsDir, bucket, "collision.jsonl");
    mkdirSync(dirname(collisionPath), { recursive: true });
    writeFileSync(
      collisionPath,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-collision", cwd: oldCollisionCwd })}\n{"type":"message"}\n`,
    );

    const r = cli(fx, [
      "plan",
      "--json",
      ...migrateArgs(fx),
      "--fresh-window",
      "0",
      "--from",
      oldCollisionCwd,
      "--to",
      newCollisionCwd,
    ]);
    assert.equal(r.status, 3, r.stderr + r.stdout);
    const plan = JSON.parse(r.stdout);
    const item = plan.items.find((it) => it.sourcePath === collisionPath);
    assert.equal(item.status, "conflict-target-equals-source");
    assert.equal(item.targetPath, collisionPath);
    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      ...migrateArgs(fx),
      "--from",
      oldCollisionCwd,
      "--to",
      newCollisionCwd,
      "--json",
    ]);
    assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-5 two move items sharing targetPath conflict in plan; apply exits 3 zero writes", () => {
  const { root, fx } = setup(minimal);
  try {
    unlinkSync(fx.parentPath);
    const old1 = join(root, "old-one");
    const old2 = join(root, "old-two");
    const newCwd = fx.newCwd;
    const fileName = "same-name.jsonl";
    for (const [oldCwd, id] of [
      [old1, "sess-one"],
      [old2, "sess-two"],
    ]) {
      const p = join(fx.sessionsDir, encodeBucketName(oldCwd), fileName);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, `${JSON.stringify({ type: "session", version: 3, id, cwd: oldCwd })}\n{"type":"message"}\n`);
    }
    const args = [
      "--from",
      old1,
      "--to",
      newCwd,
      "--from",
      old2,
      "--to",
      newCwd,
    ];
    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), "--fresh-window", "0", ...args]);
    assert.equal(planRun.status, 3, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    assert.ok(plan.conflicts.some((c) => c.class === "move-target-collision"));
    const moveItems = plan.items.filter((it) => it.sourcePath.endsWith(fileName));
    assert.equal(moveItems.length, 2);
    assert.ok(moveItems.every((it) => it.status === "conflict-move-target-collision"));
    assert.equal(moveItems[0].targetPath, moveItems[1].targetPath);

    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...args, "--json"]);
    assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");

    const verifyRun = cli(fx, ["verify", ...migrateArgs(fx), ...args, "--json"]);
    assert.equal(verifyRun.status, 7, verifyRun.stderr + verifyRun.stdout);
    assert.ok(JSON.parse(verifyRun.stdout).failures.some((f) => f.rule === "V3"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P5 plan exit codes: advisory conflicts never promote to exit 3", () => {
  const { root, fx } = setup(minimal);
  try {
    const autoDir = join(fx.agentDir, "state", "auto");
    const tag = createHash("sha256").update(fx.oldCwd).digest("hex").slice(0, 8);
    const markerPath = join(autoDir, "next", `${tag}.json`);
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(
      markerPath,
      JSON.stringify({ version: 1, pid: 999999, sessionId: "sess-parent", cwd: fx.oldCwd, next: "continue" }),
    );
    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0"]);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    const advisory = plan.conflicts.find((c) => c.class === "auto-next-marker-orphan");
    assert.ok(advisory, "advisory conflict reported");
    assert.equal(advisory.advisory, true);
    assert.equal(plan.items.find((it) => it.sourcePath === fx.parentPath).status, "move");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
