import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeBucketName } from "../lib/paths.mjs";
import { REPO_ROOT, runCli } from "./helpers.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

function setupRename({ oldName = "old-app", newName = "new-app" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-rename-"));
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const stateDir = join(root, "state");
  const oldCwd = join(root, oldName);
  const newCwd = join(root, newName);
  const oldBucket = encodeBucketName(oldCwd);
  const newBucket = encodeBucketName(newCwd);
  const fileName = "2026-01-01T00-00-00-000Z_sess-rename.jsonl";
  const sourcePath = join(sessionsDir, oldBucket, fileName);
  mkdirSync(dirname(sourcePath), { recursive: true });
  writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "session", version: 3, id: "sess-rename", timestamp: "t", cwd: oldCwd })}\n{"type":"message","id":"m1"}\n`,
  );
  const fakeHome = join(root, "fake-home");
  mkdirSync(fakeHome, { recursive: true });
  return {
    root,
    agentDir,
    sessionsDir,
    stateDir,
    oldCwd,
    newCwd,
    oldBucket,
    newBucket,
    fileName,
    sourcePath,
    fakeHome,
    noProcDir: join(root, "no-proc"),
    noHubDir: join(root, "no-hub"),
    noWebDir: join(root, "no-web"),
    noPanDir: join(root, "no-pan"),
  };
}

function livenessArgs(fx, overrides = {}) {
  return [
    "--agent-dir",
    fx.agentDir,
    "--sessions-dir",
    fx.sessionsDir,
    "--state-dir",
    fx.stateDir,
    "--proc-dir",
    overrides.procDir ?? fx.noProcDir,
    "--hub-dir",
    overrides.hubDir ?? fx.noHubDir,
    "--pi-web-dir",
    overrides.piWebDir ?? fx.noWebDir,
    "--pan-sync-dir",
    overrides.panSyncDir ?? fx.noPanDir,
  ];
}

function mapArgs(fx) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd];
}

function cli(fx, args, env = {}) {
  return runCli(args, { env: { HOME: fx.fakeHome, ...env } });
}

test("rename liveness: forged /proc cwd, presence, state/auto and hub-boot pointing at target cwd block apply exit 5 with scope evidence", () => {
  const fx = setupRename();
  try {
    mkdirSync(fx.newCwd, { recursive: true });

    // Forgery: /proc/<pid>/cwd points at the NEW cwd (rename gap: previously only old/from roots matched).
    const procPid = 700123;
    const procDir = join(fx.root, "proc");
    mkdirSync(join(procDir, String(procPid)), { recursive: true });
    symlinkSync(fx.newCwd, join(procDir, String(procPid), "cwd"));
    writeFileSync(join(procDir, String(procPid), "cmdline"), ["node", "pi"].join("\0") + "\0");

    // Mailbox presence: target cwd, old cwd (source control), target session path, and unrelated sibling.
    const mailboxDir = join(fx.root, "mailbox");
    const presenceDir = join(mailboxDir, "presence");
    mkdirSync(presenceDir, { recursive: true });
    writeFileSync(
      join(presenceDir, "target.json"),
      JSON.stringify({ pid: process.pid, sessionId: null, sessionFile: null, cwd: fx.newCwd }),
    );
    writeFileSync(
      join(presenceDir, "source.json"),
      JSON.stringify({ pid: process.pid, sessionId: null, sessionFile: null, cwd: fx.oldCwd }),
    );
    const targetSessionPath = join(fx.sessionsDir, fx.newBucket, fx.fileName);
    writeFileSync(
      join(presenceDir, "target-session-file.json"),
      JSON.stringify({ pid: process.pid, sessionId: null, sessionFile: targetSessionPath, cwd: null }),
    );
    writeFileSync(
      join(presenceDir, "unrelated.json"),
      JSON.stringify({ pid: process.pid, sessionId: null, sessionFile: null, cwd: `${fx.newCwd}-sibling` }),
    );

    // state/auto waiting entry referencing target cwd.
    const autoDir = join(fx.root, "auto");
    mkdirSync(join(autoDir, "waiting"), { recursive: true });
    writeFileSync(
      join(autoDir, "waiting", `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: null, cwd: fx.newCwd }),
    );

    // hub-boot entry referencing target cwd (newCwd exists => blocking hub-boot-cwd).
    const hubDir = join(fx.root, "hub");
    mkdirSync(hubDir, { recursive: true });
    writeFileSync(
      join(hubDir, "boot-sessions.json"),
      JSON.stringify({ version: 1, sessions: [{ cwd: fx.newCwd, every: "*/30 * * * *" }] }),
    );

    const env = { PI_MAILBOX_DIR: mailboxDir, PI_AUTO_AGENT_STATE: autoDir };
    const liveness = livenessArgs(fx, { procDir, hubDir });

    const planRun = cli(fx, ["plan", "--json", ...liveness, "--fresh-window", "0", ...mapArgs(fx)], env);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    assert.ok(plan.liveness.roots.mapped.source.includes(fx.oldCwd), "source mapping root recorded");
    assert.ok(plan.liveness.roots.mapped.target.includes(fx.newCwd), "target mapping root recorded");

    const procLive = plan.liveness.live.find((l) => l.class === "proc-cwd-cmdline" && l.pid === procPid);
    assert.ok(procLive, "forged /proc target cwd is live");
    assert.equal(procLive.scope, "target");
    assert.equal(procLive.matchedRoot, fx.newCwd);
    assert.match(procLive.detail, /target-root/);

    const presenceLive = plan.liveness.live.filter((l) => l.class === "live-presence");
    assert.ok(
      presenceLive.some((l) => l.cwd === fx.newCwd && l.scope === "target"),
      "presence with target cwd is live and tagged target",
    );
    assert.ok(
      presenceLive.some((l) => l.cwd === fx.oldCwd && l.scope === "source"),
      "presence with source cwd is live and tagged source",
    );
    assert.ok(
      presenceLive.some((l) => l.sessionFile === targetSessionPath && l.scope === "target"),
      "presence referencing target session path is live and tagged target",
    );
    assert.equal(
      presenceLive.some((l) => l.cwd === `${fx.newCwd}-sibling`),
      false,
      "sibling prefix is not within the target root",
    );

    const autoLive = plan.liveness.live.find((l) => l.class === "live-auto");
    assert.ok(autoLive, "state/auto target cwd is live");
    assert.equal(autoLive.scope, "target");

    const hubLive = plan.liveness.live.find((l) => l.class === "hub-boot-cwd");
    assert.ok(hubLive, "hub-boot target cwd is live");
    assert.equal(hubLive.scope, "target");
    assert.match(hubLive.detail, /mapped target cwd/);

    // plan default reports only; --fail-on-live opts into exit 5.
    const failRun = cli(fx, ["plan", "--json", ...liveness, "--fresh-window", "0", "--fail-on-live", ...mapArgs(fx)], env);
    assert.equal(failRun.status, 5, failRun.stderr + failRun.stdout);

    // apply still blocks exit 5 with zero writes and no tx.
    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(
      fx,
      ["apply", "--yes", "--ignore-fresh", "--json", ...liveness, ...mapArgs(fx)],
      env,
    );
    assert.equal(applyRun.status, 5, applyRun.stderr + applyRun.stdout);
    assert.match(applyRun.stderr, /live activity/);
    assert.match(applyRun.stderr, /scope=target/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero session writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx created");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("target-bucket merge advisory is non-blocking; duplicate sessionId in target bucket stays blocking", () => {
  // Advisory + successful merge
  {
    const fx = setupRename();
    try {
      const targetBucketDir = join(fx.sessionsDir, fx.newBucket);
      mkdirSync(targetBucketDir, { recursive: true });
      for (const [name, id] of [
        ["existing-a.jsonl", "sess-existing-a"],
        ["existing-b.jsonl", "sess-existing-b"],
      ]) {
        writeFileSync(
          join(targetBucketDir, name),
          `${JSON.stringify({ type: "session", version: 3, id, timestamp: "t", cwd: fx.newCwd })}\n{"type":"message"}\n`,
        );
      }

      const planRun = cli(fx, ["plan", "--json", ...livenessArgs(fx), "--fresh-window", "0", ...mapArgs(fx)]);
      assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
      const plan = JSON.parse(planRun.stdout);
      const advisory = plan.conflicts.find((c) => c.class === "target-bucket-has-new-cwd-sessions");
      assert.ok(advisory, "target-bucket merge advisory reported");
      assert.equal(advisory.advisory, true, "merge advisory is non-blocking");
      assert.equal(advisory.count, 2);
      assert.ok(Array.isArray(advisory.examples) && advisory.examples.length === 2);
      assert.ok(advisory.examples.some((p) => p.endsWith("existing-a.jsonl")));
      assert.match(advisory.detail, /merging is allowed/);
      assert.equal(plan.conflicts.some((c) => c.class === "target-bucket-other-cwd"), false);
      assert.equal(plan.items.find((it) => it.sourcePath === fx.sourcePath).status, "move");

      const applyRun = cli(
        fx,
        ["apply", "--yes", "--ignore-fresh", "--json", ...livenessArgs(fx), ...mapArgs(fx)],
      );
      assert.equal(applyRun.status, 0, applyRun.stderr + applyRun.stdout);
      const out = JSON.parse(applyRun.stdout);
      assert.equal(out.status, "applied");
      assert.ok(typeof out.txid === "string" && out.txid.length > 0);
      assert.equal(existsSync(fx.sourcePath), false, "source moved");
      assert.equal(existsSync(join(targetBucketDir, fx.fileName)), true, "merged into target bucket");

      const verifyRun = cli(fx, ["verify", "--tx", out.txid, "--json", ...livenessArgs(fx)]);
      assert.equal(verifyRun.status, 0, verifyRun.stderr + verifyRun.stdout);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }

  // Duplicate sessionId stays blocking (plan/apply exit 3, zero writes).
  {
    const fx = setupRename();
    try {
      const targetBucketDir = join(fx.sessionsDir, fx.newBucket);
      mkdirSync(targetBucketDir, { recursive: true });
      writeFileSync(
        join(targetBucketDir, "other-file.jsonl"),
        `${JSON.stringify({ type: "session", version: 3, id: "sess-rename", timestamp: "t", cwd: fx.newCwd })}\n{"type":"message"}\n`,
      );

      const planRun = cli(fx, ["plan", "--json", ...livenessArgs(fx), "--fresh-window", "0", ...mapArgs(fx)]);
      assert.equal(planRun.status, 3, planRun.stderr + planRun.stdout);
      const plan = JSON.parse(planRun.stdout);
      const dup = plan.conflicts.find((c) => c.class === "target-bucket-duplicate-session-id");
      assert.ok(dup, "duplicate sessionId conflict reported");
      assert.equal(dup.blocking, true);
      assert.match(dup.detail, /verify V4/);

      const before = snapshotTree(fx.sessionsDir);
      const applyRun = cli(
        fx,
        ["apply", "--yes", "--ignore-fresh", "--json", ...livenessArgs(fx), ...mapArgs(fx)],
      );
      assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
      assert.match(applyRun.stderr, /target-bucket-duplicate-session-id/);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
      assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test("same-bucket in-place rename (a-b -> a:b) stays blocking with zero writes", () => {
  const fx = setupRename({ oldName: "a-b", newName: "a:b" });
  try {
    assert.equal(encodeBucketName(fx.oldCwd), encodeBucketName(fx.newCwd), "fixture old/new share one bucket");

    const planRun = cli(fx, ["plan", "--json", ...livenessArgs(fx), "--fresh-window", "0", ...mapArgs(fx)]);
    assert.equal(planRun.status, 3, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    const conflict = plan.conflicts.find((c) => c.class === "target-equals-source");
    assert.ok(conflict, "target-equals-source conflict reported");
    assert.equal(conflict.blocking, true);
    const item = plan.items.find((it) => it.sourcePath === fx.sourcePath);
    assert.equal(item.status, "conflict-target-equals-source");
    assert.equal(item.targetPath, item.sourcePath, "same bucket + same basename => target equals source");

    const before = snapshotTree(fx.sessionsDir);
    const applyRun = cli(
      fx,
      ["apply", "--yes", "--ignore-fresh", "--json", ...livenessArgs(fx), ...mapArgs(fx)],
    );
    assert.equal(applyRun.status, 3, applyRun.stderr + applyRun.stdout);
    assert.match(applyRun.stderr, /target-equals-source/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("swap and chained rename mappings exit 3 mapping-chain-ambiguous with zero writes", () => {
  const fx = setupRename();
  try {
    const before = snapshotTree(fx.root);
    const swapArgs = ["--from", fx.oldCwd, "--to", fx.newCwd, "--from", fx.newCwd, "--to", fx.oldCwd];

    const swapPlan = cli(fx, ["plan", "--json", ...livenessArgs(fx), ...swapArgs]);
    assert.equal(swapPlan.status, 3, swapPlan.stderr + swapPlan.stdout);
    assert.match(swapPlan.stderr, /mapping-chain-ambiguous/);

    const swapApply = cli(fx, ["apply", "--yes", "--ignore-fresh", ...livenessArgs(fx), ...swapArgs]);
    assert.equal(swapApply.status, 3, swapApply.stderr + swapApply.stdout);
    assert.match(swapApply.stderr, /mapping-chain-ambiguous/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.root)), [], "zero writes");

    const third = join(fx.root, "third-app");
    const chainPlan = cli(fx, [
      "plan",
      "--json",
      ...livenessArgs(fx),
      "--from",
      fx.oldCwd,
      "--to",
      fx.newCwd,
      "--from",
      fx.newCwd,
      "--to",
      third,
    ]);
    assert.equal(chainPlan.status, 3, chainPlan.stderr + chainPlan.stdout);
    assert.match(chainPlan.stderr, /mapping-chain-ambiguous/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("custom sessionDir stays skip/report-only (Phase 3 opt-in) and docs record rename decisions", () => {
  const fx = setupRename();
  try {
    const customDir = join(fx.root, "custom-sessions");
    const customPath = join(customDir, "bucket-like", "custom.jsonl");
    mkdirSync(dirname(customPath), { recursive: true });
    const customText = `${JSON.stringify({ type: "session", version: 3, id: "sess-custom", cwd: fx.oldCwd })}\n{"type":"message","id":"cm1"}\n`;
    writeFileSync(customPath, customText);

    const planRun = cli(fx, [
      "plan",
      "--json",
      ...livenessArgs(fx),
      "--fresh-window",
      "0",
      "--session-dir",
      customDir,
      ...mapArgs(fx),
    ]);
    assert.equal(planRun.status, 0, planRun.stderr + planRun.stdout);
    const plan = JSON.parse(planRun.stdout);
    const customItem = plan.items.find((it) => it.sourcePath === customPath);
    assert.ok(customItem, "custom session file reported");
    assert.equal(customItem.status, "skip-custom-session-dir");
    assert.ok(plan.conflicts.some((c) => c.class === "custom-session-dir" && c.path === customPath));

    const applyRun = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--json",
      ...livenessArgs(fx),
      "--session-dir",
      customDir,
      ...mapArgs(fx),
    ]);
    assert.equal(applyRun.status, 0, applyRun.stderr + applyRun.stdout);
    assert.equal(readFileSync(customPath, "utf8"), customText, "custom session file untouched");
    assert.equal(existsSync(fx.sourcePath), false, "default bucket session moved");

    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    for (const needle of [
      "Rename follow-up decisions (Phase 1)",
      "target-bucket-has-new-cwd-sessions",
      "target-bucket-duplicate-session-id",
      "target-equals-source",
      "mapping-chain-ambiguous",
      "tmp-a",
      "--rewrite-custom-session-dir-headers",
      "scope: \"source\" | \"target\" | \"both\"",
    ]) {
      assert.ok(readme.includes(needle), `README documents ${needle}`);
    }
    const design = readFileSync(join(REPO_ROOT, "docs", "design.md"), "utf8");
    for (const needle of [
      "Rename follow-up Phase 1",
      "target-bucket-has-new-cwd-sessions",
      "target-bucket-duplicate-session-id",
      "target-equals-source",
      "mapping-chain-ambiguous",
      "MVP-b",
      "Phase 3 opt-in",
      "targetSessionPaths",
    ]) {
      assert.ok(design.includes(needle), `docs/design.md documents ${needle}`);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
