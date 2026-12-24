import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildFixture } from "../lib/selftest-fixtures.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import { runCli, isolatedArgs, quietLivenessArgs } from "./helpers.mjs";
import { encodeBucketName } from "../lib/paths.mjs";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-cli-"));
  const fixture = buildFixture(root);
  const home = join(root, "fake-home");
  return { root, fixture, home };
}

test("--version and first-screen help: 5 commands only, selftest hidden", () => {
  const version = runCli(["--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^pi-session-rehome \d+\.\d+\.\d+/);

  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  for (const cmd of ["scan", "plan", "apply", "verify", "rollback"]) {
    assert.ok(help.stdout.includes(cmd), `help lists ${cmd}`);
  }
  assert.ok(help.stdout.includes("scan --doctor"), "doctor alias line present");
  assert.ok(!/\bselftest\b/.test(help.stdout), "selftest must not be in first-screen help");
  assert.ok(!help.stdout.includes("--inject-bad"), "dev flag not in first-screen help");
  assert.ok(help.stdout.includes("--yes"), "apply --yes documented");
  assert.ok(help.stdout.includes("--rollback-policy"), "rollback policy documented");
  assert.ok(!help.stdout.includes("not implemented"), "no placeholder wording in MVP-1 help");

  const all = runCli(["--help", "--all"]);
  assert.equal(all.status, 0);
  assert.ok(all.stdout.includes("selftest"), "--help --all exposes selftest");
  assert.ok(all.stdout.includes("--inject-bad"));
});

test("apply defaults to dry-run (no writes); verify/rollback require arguments (exit 2)", () => {
  const { root, fixture, home } = setup();
  try {
    const beforeFixture = snapshotTree(fixture.root);
    const stateDir = join(root, "state-should-not-exist");

    const applyDry = runCli(
      [
        "apply",
        ...isolatedArgs(fixture),
        "--state-dir",
        stateDir,
        "--from",
        fixture.oldApp,
        "--to",
        fixture.newApp,
        "--json",
      ],
      { env: { HOME: home } },
    );
    assert.equal(applyDry.status, 0, applyDry.stderr);
    const out = JSON.parse(applyDry.stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.status, "dry-run");
    assert.equal(out.txid, null);

    const verifyNoArgs = runCli(["verify", ...isolatedArgs(fixture), "--state-dir", stateDir], {
      env: { HOME: home },
    });
    assert.equal(verifyNoArgs.status, 2);
    assert.match(verifyNoArgs.stderr, /verify requires --tx/);

    const rollbackNoTx = runCli(["rollback", ...isolatedArgs(fixture), "--state-dir", stateDir], {
      env: { HOME: home },
    });
    assert.equal(rollbackNoTx.status, 2);
    assert.match(rollbackNoTx.stderr, /rollback requires --tx/);

    assert.equal(existsSync(stateDir), false, "state dir not created");
    assert.deepEqual(diffSnapshots(beforeFixture, snapshotTree(fixture.root)), []);
    assert.deepEqual(snapshotTree(home), {}, "fake home untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan --json --sessions-dir <tmp> runs, reports, and writes nothing", () => {
  const { root, fixture, home } = setup();
  try {
    const before = snapshotTree(fixture.root);
    const r = runCli(["scan", "--json", "--sessions-dir", fixture.sessionsDir], { env: { HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    const json = JSON.parse(r.stdout);
    assert.equal(json.schema, "pi-session-rehome.scan/v1");
    assert.equal(json.sessionsDir, fixture.sessionsDir);
    assert.equal(json.summary.orphanCompanionDirs, 1);
    assert.ok(json.summary.companionDirs >= 2);
    assert.ok(json.summary.mismatchedSessions >= 1);
    assert.ok(json.mismatchGroups.some((g) => g.claimedCwd === fixture.stays));
    assert.ok(json.sessions.some((s) => s.sessionId === "sess-parent"));
    assert.deepEqual(diffSnapshots(before, snapshotTree(fixture.root)), []);
    assert.deepEqual(snapshotTree(home), {}, "no home writes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan --by-claimed-cwd and scan --doctor --json", () => {
  const { root, fixture, home } = setup();
  try {
    const text = runCli(["scan", "--sessions-dir", fixture.sessionsDir, "--by-claimed-cwd"], { env: { HOME: home } });
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes("mismatch groups by claimed cwd"));
    assert.ok(text.stdout.includes(fixture.stays));

    const doctor = runCli(["scan", "--doctor", "--json", ...isolatedArgs(fixture), "--state-dir", join(fixture.agentDir, "state")], {
      env: { HOME: home },
    });
    assert.equal(doctor.status, 0, doctor.stderr);
    const json = JSON.parse(doctor.stdout);
    assert.equal(json.schema, "pi-session-rehome.doctor/v1");
    assert.equal(json.paths.agentDir.path, fixture.agentDir);
    assert.equal(json.tx.unfinished.length, 1);
    assert.ok(json.encodingBaseline.includes("3c8a2cc"));
    assert.ok(json.liveness.live.length > 0);
    assert.ok(json.rollbackWindow.includes("rollback-window"));

    const hiddenDoctor = runCli(["doctor", "--json", ...isolatedArgs(fixture), "--state-dir", join(fixture.agentDir, "state")], {
      env: { HOME: home },
    });
    assert.equal(hiddenDoctor.status, 0, hiddenDoctor.stderr);
    assert.equal(JSON.parse(hiddenDoctor.stdout).schema, "pi-session-rehome.doctor/v1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan --json from CLI: schema v2, rollback-window, planChecksum, no writes, liveness report only", () => {
  const { root, fixture, home } = setup();
  try {
    const before = snapshotTree(fixture.root);
    const stateDir = join(root, "state-not-created");
    const r = runCli(
      [
        "plan",
        "--json",
        ...isolatedArgs(fixture),
        "--state-dir",
        stateDir,
        "--from",
        fixture.oldApp,
        "--to",
        fixture.newApp,
        "--from",
        fixture.fullApp,
        "--to",
        "/home/u/new-full",
      ],
      { env: { HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const plan = JSON.parse(r.stdout);
    assert.equal(plan.schema, "pi-session-rehome.plan/v2");
    assert.match(plan.planChecksum, /^sha256:[0-9a-f]{64}$/);
    assert.ok(plan.liveness.live.length > 0, "live signals reported");
    assert.ok(r.stderr.includes("rollback-window:"), "rollback window line printed");
    assert.equal(existsSync(stateDir), false, "read-only plan creates no state dir");
    assert.deepEqual(diffSnapshots(before, snapshotTree(fixture.root)), []);
    assert.deepEqual(snapshotTree(home), {}, "no ~/.pi or state writes under fake home");
    assert.equal(plan.parentRefs["parent-moved"] >= 1, true);
    assert.equal(plan.items[0].hashes.sourceSha256.length, 64);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan --print-checksum-input emits canonical input without generatedAt", () => {
  const { root, fixture, home } = setup();
  try {
    const r = runCli(
      [
        "plan",
        "--print-checksum-input",
        ...quietLivenessArgs(fixture),
        "--from",
        fixture.oldApp,
        "--to",
        fixture.newApp,
      ],
      { env: { HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const input = JSON.parse(r.stdout.trim());
    assert.equal(input.schema, "pi-session-rehome.plan/v2");
    assert.ok(Array.isArray(input.items));
    assert.equal("generatedAt" in input, false);
    assert.equal("summary" in input, false);
    assert.equal("liveness" in input, false);
    assert.ok(input.items.every((it) => "sourceSize" in it && "sourceMtimeMs" in it));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan default exits 0 with live signals; --fail-on-live exits 5", () => {
  const { root, fixture, home } = setup();
  try {
    const baseArgs = [
      "plan",
      "--json",
      "--from",
      fixture.oldApp,
      "--to",
      fixture.newApp,
    ];
    const liveRun = runCli([...baseArgs, ...isolatedArgs(fixture)], { env: { HOME: home } });
    assert.equal(liveRun.status, 0, "plan does not exit 5 by default even with live signals");
    assert.ok(JSON.parse(liveRun.stdout).liveness.live.length > 0);

    const failRun = runCli([...baseArgs, ...isolatedArgs(fixture), "--fail-on-live"], { env: { HOME: home } });
    assert.equal(failRun.status, 5);

    // With isolated empty agent + no proc + fresh-window 0 => no live signals => exit 0
    const emptyAgent = join(root, "empty-agent");
    const quietRun = runCli(
      [
        ...baseArgs,
        "--agent-dir",
        emptyAgent,
        "--sessions-dir",
        fixture.sessionsDir,
        "--proc-dir",
        join(root, "no-proc"),
        "--hub-dir",
        join(root, "no-hub"),
        "--pi-web-dir",
        join(root, "no-web"),
        "--pan-sync-dir",
        join(root, "no-pan"),
        "--fresh-window",
        "0",
        "--fail-on-live",
      ],
      { env: { HOME: home } },
    );
    assert.equal(quietRun.status, 0, quietRun.stderr);
    assert.equal(JSON.parse(quietRun.stdout).liveness.live.length, 0);
    assert.ok(JSON.parse(quietRun.stdout).liveness.blindSpots.some((b) => b.includes("process-scan-unavailable")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan CLI exit codes for mapping errors: 2 usage, 3 chain/overlap", () => {
  const { root, fixture, home } = setup();
  try {
    const noMap = runCli(["plan", "--json", "--sessions-dir", fixture.sessionsDir], { env: { HOME: home } });
    assert.equal(noMap.status, 2);
    const relative = runCli(
      ["plan", "--json", "--sessions-dir", fixture.sessionsDir, "--from", "rel/old", "--to", "/abs/new"],
      { env: { HOME: home } },
    );
    assert.equal(relative.status, 2);
    const chain = runCli(
      [
        "plan",
        "--json",
        "--sessions-dir",
        fixture.sessionsDir,
        "--from-root",
        "/a",
        "--to-root",
        "/b",
        "--from-root",
        "/b",
        "--to-root",
        "/c",
      ],
      { env: { HOME: home } },
    );
    assert.equal(chain.status, 3);
    assert.match(chain.stderr, /mapping-chain-ambiguous/);
    const overlap = runCli(
      [
        "plan",
        "--json",
        "--sessions-dir",
        fixture.sessionsDir,
        "--from-root",
        "/a",
        "--to-root",
        "/b",
        "--from",
        "/a/sub",
        "--to",
        "/c",
      ],
      { env: { HOME: home } },
    );
    assert.equal(overlap.status, 3);
    assert.match(overlap.stderr, /overlapping-mappings/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan --map JSON file and --mode copy warnings", () => {
  const { root, fixture, home } = setup();
  try {
    const mapFile = join(root, "map.json");
    writeFileSync(
      mapFile,
      JSON.stringify({
        version: 1,
        mappings: [{ from: fixture.oldApp, to: fixture.newApp, mode: "exact" }],
      }),
    );
    const r = runCli(
      ["plan", "--json", "--map", mapFile, "--mode", "copy", ...quietLivenessArgs(fixture)],
      { env: { HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const plan = JSON.parse(r.stdout);
    assert.ok(plan.conflicts.some((c) => c.class === "copy-mode-duplicate-id"));
    assert.equal(plan.summary.moveable > 0, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unknown command / unknown option exit 2 without writes", () => {
  const unknown = runCli(["bogus"]);
  assert.equal(unknown.status, 2);
  const badOpt = runCli(["scan", "--nope"]);
  assert.equal(badOpt.status, 2);
});

test("PI_CODING_AGENT_SESSION_DIR / --session-dir custom dir is custom/skip; --sessions-dir override unchanged", () => {
  const { root, fixture, home } = setup();
  try {
    const customDir = join(root, "custom-session-dir");
    const nestedCustomPath = join(customDir, encodeBucketName(fixture.oldApp), "x.jsonl");
    mkdirSync(dirname(nestedCustomPath), { recursive: true });
    writeFileSync(
      nestedCustomPath,
      `${JSON.stringify({ type: "session", version: 3, id: "custom-x", cwd: fixture.oldApp })}\n{"type":"message"}\n`,
    );

    const baseArgs = quietLivenessArgs(fixture);
    const withoutSessionsDir = [];
    for (let i = 0; i < baseArgs.length; i++) {
      if (baseArgs[i] === "--sessions-dir") {
        i += 1;
        continue;
      }
      withoutSessionsDir.push(baseArgs[i]);
    }

    // env custom session dir (no --sessions-dir): default <agent-dir>/sessions is scanned,
    // nested bucket-looking file under custom dir must be reported as skip-custom-session-dir.
    const envRun = runCli(
      ["plan", "--json", ...withoutSessionsDir, "--from", fixture.oldApp, "--to", fixture.newApp],
      { env: { HOME: home, PI_CODING_AGENT_SESSION_DIR: customDir } },
    );
    assert.equal(envRun.status, 0, envRun.stderr);
    const envPlan = JSON.parse(envRun.stdout);
    const envCustom = envPlan.items.find((it) => it.sourcePath === nestedCustomPath);
    assert.ok(envCustom, "nested custom dir file reported");
    assert.equal(envCustom.status, "skip-custom-session-dir");
    assert.ok(envPlan.conflicts.some((c) => c.class === "custom-session-dir" && c.path === nestedCustomPath));
    assert.equal(envPlan.items.find((it) => it.sourcePath === fixture.files.parentPath).status, "move");
    assert.ok(!envPlan.items.some((it) => it.sourcePath === nestedCustomPath && it.status === "move"));

    // --session-dir option behaves the same.
    const optionRun = runCli(
      [
        "plan",
        "--json",
        ...baseArgs,
        "--session-dir",
        customDir,
        "--from",
        fixture.oldApp,
        "--to",
        fixture.newApp,
      ],
      { env: { HOME: home } },
    );
    assert.equal(optionRun.status, 0, optionRun.stderr);
    const optionPlan = JSON.parse(optionRun.stdout);
    assert.equal(
      optionPlan.items.find((it) => it.sourcePath === nestedCustomPath).status,
      "skip-custom-session-dir",
    );

    // Explicit --sessions-dir pointing at that dir keeps the override semantics: scanned as bucket root.
    const overrideRun = runCli(
      [
        "plan",
        "--json",
        ...quietLivenessArgs(fixture),
        "--sessions-dir",
        customDir,
        "--from",
        fixture.oldApp,
        "--to",
        fixture.newApp,
      ],
      { env: { HOME: home } },
    );
    assert.equal(overrideRun.status, 0, overrideRun.stderr);
    const overridePlan = JSON.parse(overrideRun.stdout);
    const overrideItem = overridePlan.items.find((it) => it.sourcePath === nestedCustomPath);
    assert.ok(overrideItem);
    assert.equal(overrideItem.status, "move", "explicit --sessions-dir still treats dir as bucket tree root");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
