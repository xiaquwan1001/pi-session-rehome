import test from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { computePlanChecksum } from "../lib/plan.mjs";

function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-verify-"));
  const fx = buildMigrateFixture(root, options);
  return { root, fx };
}
function cli(fx, args) {
  return runCli(args, { env: { HOME: fx.home } });
}
function applyArgs(fx, extra = []) {
  return ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, ...extra];
}
function applyAndGetTx(fx) {
  const r = cli(fx, applyArgs(fx, ["--json"]));
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout).txid;
}
const minimal = { includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false };
const withCompanion = { includeChild: false, includeArtifacts: false, includeOrphan: false };

test("verify --tx and --plan pass V1-V6 after a real apply", () => {
  const { root, fx } = setup();
  try {
    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--fresh-window", "0"]);
    assert.equal(planRun.status, 0, planRun.stderr);
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, planRun.stdout);

    const apply = cli(fx, [
      "apply",
      "--plan",
      planFile,
      "--yes",
      "--ignore-fresh",
      ...migrateArgs(fx),
      "--json",
    ]);
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    const txid = JSON.parse(apply.stdout).txid;

    const byTx = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(byTx.status, 0, byTx.stderr + byTx.stdout);
    const txOut = JSON.parse(byTx.stdout);
    assert.equal(txOut.ok, true);
    assert.deepEqual(txOut.failures, []);
    assert.equal(txOut.itemsChecked, 2);

    const byPlan = cli(fx, ["verify", "--plan", planFile, ...migrateArgs(fx), "--json"]);
    assert.equal(byPlan.status, 0, byPlan.stderr + byPlan.stdout);
    assert.deepEqual(JSON.parse(byPlan.stdout).failures, []);

    const byMappings = cli(fx, [
      "verify",
      ...migrateArgs(fx),
      "--from",
      fx.oldCwd,
      "--to",
      fx.newCwd,
      "--json",
    ]);
    assert.equal(byMappings.status, 0, byMappings.stderr + byMappings.stdout);
    assert.deepEqual(JSON.parse(byMappings.stdout).failures, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V1 negative: target placed in sessions/<bucket>/sub/ is caught", () => {
  const { root, fx } = setup(minimal);
  try {
    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--fresh-window", "0"]);
    assert.equal(planRun.status, 0, planRun.stderr);
    const plan = JSON.parse(planRun.stdout);
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, planRun.stdout);
    const apply = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx), "--json"]);
    assert.equal(apply.status, 0, apply.stderr);
    const item = plan.items.find((it) => it.status === "move");
    const targetPath = item.targetPath;
    const wrongDir = join(fx.sessionsDir, fx.newBucket, "sub");
    mkdirSync(wrongDir, { recursive: true });
    const wrongPath = join(wrongDir, basename(targetPath));
    renameSync(targetPath, wrongPath);
    item.targetPath = wrongPath;
    plan.planChecksum = computePlanChecksum(plan);
    writeFileSync(planFile, JSON.stringify(plan));
    const v = cli(fx, ["verify", "--plan", planFile, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 7, v.stderr + v.stdout);
    const rules = JSON.parse(v.stdout).failures.map((f) => f.rule);
    assert.ok(rules.includes("V1"), `expected V1, got ${rules.join(",")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V2 negative: header cwd left at old path is caught", () => {
  const { root, fx } = setup(minimal);
  try {
    const txid = applyAndGetTx(fx);
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    const text = readFileSync(targetPath, "utf8").replace(`"cwd":"${fx.newCwd}"`, `"cwd":"${fx.oldCwd}"`);
    writeFileSync(targetPath, text);
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 7, v.stderr + v.stdout);
    const out = JSON.parse(v.stdout);
    assert.ok(out.failures.some((f) => f.rule === "V2"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V3 negative: changed session id (identity) is caught", () => {
  const { root, fx } = setup(minimal);
  try {
    const txid = applyAndGetTx(fx);
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    const text = readFileSync(targetPath, "utf8").replace('"id":"sess-parent"', '"id":"sess-hijacked"');
    writeFileSync(targetPath, text);
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 7, v.stderr + v.stdout);
    const out = JSON.parse(v.stdout);
    assert.ok(out.failures.some((f) => f.rule === "V3"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V4 negative: duplicate sessionId anywhere in sessions tree is caught (D8)", () => {
  const { root, fx } = setup(minimal);
  try {
    const txid = applyAndGetTx(fx);
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    const otherBucket = join(fx.sessionsDir, "--other-bucket--");
    mkdirSync(otherBucket, { recursive: true });
    cpSync(targetPath, join(otherBucket, "duplicate-copy.jsonl"));
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 7, v.stderr + v.stdout);
    const out = JSON.parse(v.stdout);
    const v4 = out.failures.filter((f) => f.rule === "V4");
    assert.ok(v4.length >= 1, "V4 duplicate caught");
    assert.match(v4[0].detail, /duplicate sessionId sess-parent/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V5 negative: target basename over 255 bytes is caught", () => {
  const { root, fx } = setup(minimal);
  try {
    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--fresh-window", "0"]);
    assert.equal(planRun.status, 0, planRun.stderr);
    const plan = JSON.parse(planRun.stdout);
    const item = plan.items.find((it) => it.status === "move");
    item.targetPath = join(fx.sessionsDir, fx.newBucket, `${"x".repeat(251)}.jsonl`);
    plan.planChecksum = computePlanChecksum(plan);
    const planFile = join(root, "long-plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const v = cli(fx, ["verify", "--plan", planFile, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 7, v.stderr + v.stdout);
    const out = JSON.parse(v.stdout);
    assert.ok(out.failures.some((f) => f.rule === "V5"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("V6 negative: companion transcript tamper, nested header tamper, artifacts missing, orphan moved", () => {
  // companion transcript bytes changed
  {
    const { root, fx } = setup(withCompanion);
    try {
      const txid = applyAndGetTx(fx);
      const targetTranscript = join(
        fx.sessionsDir,
        fx.newBucket,
        "2026-01-01T00-00-00-000Z_sess-parent",
        "run-0",
        "subagent-artifacts",
        "run-0_worker_transcript.jsonl",
      );
      writeFileSync(targetTranscript, readFileSync(targetTranscript, "utf8") + "tampered\n");
      const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
      assert.equal(v.status, 7, v.stderr + v.stdout);
      assert.ok(JSON.parse(v.stdout).failures.some((f) => f.rule === "V6" && /companion|transcript/.test(f.detail + f.path)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // nested session header cwd tampered
  {
    const { root, fx } = setup(withCompanion);
    try {
      const txid = applyAndGetTx(fx);
      const nestedTarget = join(
        fx.sessionsDir,
        fx.newBucket,
        "2026-01-01T00-00-00-000Z_sess-parent",
        "run-0",
        "session.jsonl",
      );
      const text = readFileSync(nestedTarget, "utf8").replace(`"cwd":"${fx.newCwd}"`, `"cwd":"${fx.oldCwd}"`);
      writeFileSync(nestedTarget, text);
      const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
      assert.equal(v.status, 7, v.stderr + v.stdout);
      assert.ok(JSON.parse(v.stdout).failures.some((f) => f.rule === "V6" && /nested header cwd/.test(f.detail)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // artifact file missing
  {
    const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: true, includeOrphan: false });
    try {
      const txid = applyAndGetTx(fx);
      unlinkSync(join(fx.sessionsDir, fx.newBucket, "subagent-artifacts", "run-0_worker_output.md"));
      const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
      assert.equal(v.status, 7, v.stderr + v.stdout);
      assert.ok(JSON.parse(v.stdout).failures.some((f) => f.rule === "V6" && /artifacts file missing/.test(f.detail)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // orphan companion dir must not be moved: removing it fails V6
  {
    const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: true });
    try {
      const txid = applyAndGetTx(fx);
      rmSync(fx.orphanDir, { recursive: true, force: true });
      const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
      assert.equal(v.status, 7, v.stderr + v.stdout);
      assert.ok(JSON.parse(v.stdout).failures.some((f) => f.rule === "V6" && /orphan companion dir/.test(f.detail)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("copy mode: verify V4 is explicitly exempted with copy-mode-duplicate-id advisory", () => {
  const { root, fx } = setup(minimal);
  try {
    const originalBytes = readFileSync(fx.parentPath);
    const planRun = cli(fx, [
      "plan",
      "--json",
      ...migrateArgs(fx),
      "--from",
      fx.oldCwd,
      "--to",
      fx.newCwd,
      "--mode",
      "copy",
      "--fresh-window",
      "0",
    ]);
    assert.equal(planRun.status, 0, planRun.stderr);
    const planFile = join(root, "copy-plan.json");
    writeFileSync(planFile, planRun.stdout);
    // migrate (move) to create the target, then restore source bytes to simulate copy-mode dual files
    const txid = applyAndGetTx(fx);
    mkdirSync(dirname(fx.parentPath), { recursive: true });
    writeFileSync(fx.parentPath, originalBytes);
    const v = cli(fx, ["verify", "--plan", planFile, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 0, v.stderr + v.stdout);
    const out = JSON.parse(v.stdout);
    assert.equal(out.mode, "copy");
    assert.ok(out.advisories.some((a) => a.includes("copy-mode-duplicate-id")));
    assert.equal(out.failures.some((f) => f.rule === "V4"), false, "V4 exempted in copy mode");
    assert.ok(txid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("advisory only: symlink intermediate bucket does not fail V1", () => {
  const { root, fx } = setup(minimal);
  try {
    const txid = applyAndGetTx(fx);
    const bucketDir = join(fx.sessionsDir, fx.newBucket);
    const realDir = join(fx.sessionsDir, "real-target-bucket");
    renameSync(bucketDir, realDir);
    symlinkSync(realDir, bucketDir);
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 0, v.stderr + v.stdout);
    const out = JSON.parse(v.stdout);
    assert.deepEqual(out.failures, []);
    assert.ok(out.advisories.some((a) => a.includes("symlink-intermediate")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify prechecks: unknown tx, plan checksum mismatch, missing args", () => {
  const { root, fx } = setup(minimal);
  try {
    const noArgs = cli(fx, ["verify", ...migrateArgs(fx)]);
    assert.equal(noArgs.status, 2);
    const unknownTx = cli(fx, ["verify", "--tx", "does-not-exist", ...migrateArgs(fx), "--json"]);
    assert.equal(unknownTx.status, 7, unknownTx.stderr);
    assert.equal(JSON.parse(unknownTx.stdout).code, "tx-not-found");

    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--fresh-window", "0"]);
    const plan = JSON.parse(planRun.stdout);
    plan.items[0].sessionId = "tampered-id";
    const planFile = join(root, "tampered.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const badChecksum = cli(fx, ["verify", "--plan", planFile, ...migrateArgs(fx), "--json"]);
    assert.equal(badChecksum.status, 7);
    assert.equal(JSON.parse(badChecksum.stdout).code, "plan-checksum-mismatch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
