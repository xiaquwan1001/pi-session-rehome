import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBucketName } from "../lib/paths.mjs";
import { runCli, REPO_ROOT } from "./helpers.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}
function writeText(filePath, text) {
  ensureDir(join(filePath, ".."));
  writeFileSync(filePath, text);
}
function writeJsonFile(filePath, value) {
  writeText(filePath, JSON.stringify(value));
}

function findDeadPid() {
  for (let pid = 999999; pid > 1000; pid--) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error && error.code === "ESRCH") return pid;
    }
  }
  return 2147483646;
}

function setupMinimal() {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-f1f4-"));
  const agentDir = join(root, "custom-agent");
  const sessionsDir = join(agentDir, "sessions");
  const oldCwd = join(root, "old-app");
  const newCwd = join(root, "new-app");
  const bucket = encodeBucketName(oldCwd);
  const sessionPath = join(sessionsDir, bucket, "s.jsonl");
  ensureDir(join(sessionsDir, bucket));
  writeText(
    sessionPath,
    `${JSON.stringify({ type: "session", version: 3, id: "sess-f1", timestamp: "t", cwd: oldCwd })}\n{"type":"message","id":"m1"}\n`,
  );
  const fakeHome = join(root, "fake-home");
  ensureDir(fakeHome);
  const quiet = [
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
  ];
  const baseArgs = ["--agent-dir", agentDir, "--sessions-dir", sessionsDir, ...quiet];
  const mapArgs = ["--from", oldCwd, "--to", newCwd];
  return { root, agentDir, sessionsDir, oldCwd, newCwd, sessionPath, fakeHome, baseArgs, mapArgs, alivePid: process.pid, deadPid: findDeadPid() };
}

function runPlan(fx, env = {}, extra = []) {
  const r = runCli(["plan", "--json", ...fx.baseArgs, ...fx.mapArgs, ...extra], { env: { HOME: fx.fakeHome, ...env } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function runDoctor(fx, env = {}) {
  const r = runCli(
    ["scan", "--doctor", "--json", ...fx.baseArgs, "--state-dir", join(fx.root, "doctor-state")],
    { env: { HOME: fx.fakeHome, ...env } },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("F1 mailbox root: fake HOME default hits presence with custom --agent-dir; old <agentDir>/mailbox is not the root", () => {
  const fx = setupMinimal();
  try {
    const presence = {
      pid: fx.alivePid,
      sessionFile: null,
      sessionId: "sess-f1",
      cwd: fx.oldCwd,
      heartbeatAt: "2026-01-01T00:00:00.000Z",
    };
    // Place presence only in the wrong old path <agentDir>/mailbox: default fake HOME must not read it.
    writeJsonFile(join(fx.agentDir, "mailbox", "presence", `${fx.alivePid}.json`), presence);
    const planWrong = runPlan(fx);
    assert.equal(planWrong.liveness.live.some((l) => l.class === "live-presence"), false, "old <agentDir>/mailbox path must not be the root");
    assert.equal(planWrong.liveness.roots.mailbox.path, join(fx.fakeHome, ".pi", "agent", "mailbox"));
    assert.equal(planWrong.liveness.roots.mailbox.source, "default");

    // Place presence in the real rule root under fake HOME: hit with custom --agent-dir.
    writeJsonFile(join(fx.fakeHome, ".pi", "agent", "mailbox", "presence", `${fx.alivePid}.json`), presence);
    const planDefault = runPlan(fx);
    assert.ok(planDefault.liveness.live.some((l) => l.class === "live-presence"), "fake HOME default root presence hits");
    const doctor = runDoctor(fx);
    assert.equal(doctor.paths.mailbox.path, join(fx.fakeHome, ".pi", "agent", "mailbox"));
    assert.equal(doctor.paths.mailbox.source, "default");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F1 mailbox root: PI_MAILBOX_DIR override hits and doctor records env source", () => {
  const fx = setupMinimal();
  try {
    const customMailbox = join(fx.root, "custom-mailbox");
    writeJsonFile(join(customMailbox, "presence", `${fx.alivePid}.json`), {
      pid: fx.alivePid,
      sessionFile: fx.sessionPath,
      sessionId: "sess-f1",
      cwd: fx.oldCwd,
    });
    const env = { PI_MAILBOX_DIR: customMailbox };
    const plan = runPlan(fx, env);
    assert.ok(plan.liveness.live.some((l) => l.class === "live-presence"), "PI_MAILBOX_DIR presence hits");
    assert.equal(plan.liveness.roots.mailbox.path, customMailbox);
    assert.equal(plan.liveness.roots.mailbox.source, "env:PI_MAILBOX_DIR");
    const doctor = runDoctor(fx, env);
    assert.equal(doctor.paths.mailbox.path, customMailbox);
    assert.equal(doctor.paths.mailbox.source, "env:PI_MAILBOX_DIR");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F2 state/auto: scans session-*.json + timers/bg/waiting, ignores dead pids", () => {
  const fx = setupMinimal();
  try {
    const autoDir = join(fx.agentDir, "state", "auto");
    const record = { pid: fx.alivePid, cwd: fx.oldCwd, sessionId: "sess-f1" };
    writeJsonFile(join(autoDir, `session-${fx.alivePid}.json`), record);
    for (const area of ["timers", "bg", "waiting"]) {
      writeJsonFile(join(autoDir, area, `${fx.alivePid}.json`), record);
    }
    // dead entries in subdirs must not block/report
    writeJsonFile(join(autoDir, "timers", `${fx.deadPid}.json`), {
      pid: fx.deadPid,
      cwd: fx.oldCwd,
      sessionId: "sess-f1",
    });
    const plan = runPlan(fx);
    const autoLive = plan.liveness.live.filter((l) => l.class === "live-auto");
    const areas = new Set(autoLive.map((l) => l.area));
    for (const area of ["session", "timers", "bg", "waiting"]) {
      assert.ok(areas.has(area), `state/auto area ${area} scanned`);
    }
    assert.equal(autoLive.some((l) => String(l.detail).includes(String(fx.deadPid))), false, "dead pid ignored");
    assert.equal(plan.liveness.roots.autoState.path, autoDir);
    assert.equal(plan.liveness.roots.autoState.source, "derived:<agent-dir>/state/auto");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F2 state/auto: PI_AUTO_AGENT_STATE override hits when agentDir default root is empty", () => {
  const fx = setupMinimal();
  try {
    const autoOverride = join(fx.root, "override-auto");
    writeJsonFile(join(autoOverride, "waiting", `${fx.alivePid}.json`), {
      pid: fx.alivePid,
      cwd: fx.oldCwd,
      sessionId: "sess-f1",
    });
    const env = { PI_AUTO_AGENT_STATE: autoOverride };
    const plan = runPlan(fx, env);
    const autoLive = plan.liveness.live.filter((l) => l.class === "live-auto");
    assert.ok(autoLive.some((l) => l.area === "waiting"), "override waiting entry hits");
    assert.equal(plan.liveness.roots.autoState.path, autoOverride);
    assert.equal(plan.liveness.roots.autoState.source, "env:PI_AUTO_AGENT_STATE");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F2 state/auto: audit.log/boot-consumed/boot-done not scanned; next marker orphan is advisory only and never blocks apply", () => {
  const fx = setupMinimal();
  try {
    const autoDir = join(fx.agentDir, "state", "auto");
    const record = { pid: fx.alivePid, cwd: fx.oldCwd, sessionId: "sess-f1" };
    writeText(join(autoDir, "audit.log"), `${JSON.stringify(record)}\n`);
    ensureDir(join(autoDir, "boot-consumed", "home-u-old-app-0c013f8b"));
    writeText(
      join(autoDir, "boot-done", "sess-f1-0c013f8b.json"),
      JSON.stringify({ version: 1, at: "2026-01-01T00:00:00.000Z", cwd: fx.oldCwd, sessionId: "sess-f1" }),
    );
    const tag = createHash("sha256").update(fx.oldCwd).digest("hex").slice(0, 8);
    const markerPath = join(autoDir, "next", `${tag}.json`);
    const markerText = JSON.stringify({ version: 1, pid: fx.deadPid, sessionId: "sess-f1", cwd: fx.oldCwd, next: "continue" });
    writeText(markerPath, markerText);

    const plan = runPlan(fx);
    assert.equal(plan.liveness.live.some((l) => l.class === "live-auto"), false, "audit.log/boot-*/next not reported as live-auto");
    assert.ok(plan.liveness.advisories.some((a) => a.class === "auto-next-marker-orphan"), "next marker orphan advisory present");
    const conflict = plan.conflicts.find((c) => c.class === "auto-next-marker-orphan");
    assert.ok(conflict && conflict.advisory === true, "plan reports advisory conflict");

    const doctor = runDoctor(fx);
    assert.equal(doctor.autoState.inventory.auditLog.exists, true);
    assert.equal(doctor.autoState.inventory.bootConsumed.dirs, 1);
    assert.equal(doctor.autoState.inventory.bootDone.files, 1, "boot-done counts files");
    assert.equal(doctor.autoState.inventory.bootDone.dirs, 0, "boot-done dirs not misused for files");
    assert.ok(doctor.autoState.inventory.nextMarkers.some((m) => m.file === `${tag}.json` && m.cwd === fx.oldCwd));
    assert.equal(doctor.liveness.live.some((l) => l.class === "live-auto"), false);
    assert.ok(doctor.liveness.advisories.some((a) => a.class === "auto-next-marker-orphan"));

    // advisory must not block apply; next marker is not rewritten
    const stateDir = join(fx.root, "apply-state");
    const applyRun = runCli(
      ["apply", "--yes", "--ignore-fresh", "--json", ...fx.baseArgs, "--state-dir", stateDir, ...fx.mapArgs],
      { env: { HOME: fx.fakeHome } },
    );
    assert.equal(applyRun.status, 0, applyRun.stderr + applyRun.stdout);
    assert.equal(JSON.parse(applyRun.stdout).status, "applied");
    assert.equal(readFileSync(markerPath, "utf8"), markerText, "next marker untouched");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F2 state/auto v2 envelope: live pid entries[0] match blocks plan live-auto and apply exit 5 zero writes", () => {
  for (const area of ["timers", "bg"]) {
    const fx = setupMinimal();
    try {
      const envelope = {
        v: 2,
        pid: fx.alivePid,
        procStart: null,
        entries: [
          {
            id: `${area}-entry-0`,
            dueAt: 1767225600000,
            note: "v2 envelope",
            createdAt: "2026-01-01T00:00:00.000Z",
            pid: fx.alivePid,
            command: "echo hi",
            cwd: fx.oldCwd,
            sessionId: "sess-f1",
            origin: "session",
          },
        ],
      };
      writeJsonFile(join(fx.agentDir, "state", "auto", area, `${fx.alivePid}.json`), envelope);
      assert.equal("cwd" in envelope, false, "v2 envelope itself has no cwd");
      assert.equal("sessionId" in envelope, false, "v2 envelope itself has no sessionId");

      const plan = runPlan(fx);
      const autoLive = plan.liveness.live.filter((l) => l.class === "live-auto");
      assert.ok(
        autoLive.some((l) => l.area === area && l.entry === `${fx.alivePid}.json` && l.pid === fx.alivePid),
        `${area} v2 entry hit reported as live-auto`,
      );
      // The preflight report is live; apply must block before any write/tx.
      const before = snapshotTree(fx.sessionsDir);
      const stateDir = join(fx.root, "apply-state");
      const applyRun = runCli(
        ["apply", "--yes", "--ignore-fresh", "--json", ...fx.baseArgs, "--state-dir", stateDir, ...fx.mapArgs],
        { env: { HOME: fx.fakeHome } },
      );
      assert.equal(applyRun.status, 5, `${area}: ${applyRun.stderr}${applyRun.stdout}`);
      assert.match(applyRun.stderr, /live-auto|live activity/);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], `${area}: zero writes`);
      assert.equal(existsSync(join(stateDir, "tx")), false, `${area}: no tx created`);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test("F2 state/auto v2 waiting envelope matches envelope sessionId as live-auto", () => {
  const fx = setupMinimal();
  try {
    writeJsonFile(join(fx.agentDir, "state", "auto", "waiting", `${fx.alivePid}.json`), {
      contractVersion: 3,
      pid: fx.alivePid,
      procStart: null,
      sessionId: "sess-f1",
      entries: [{ source: "mailbox", ref: "ref-1", since: "2026-01-01T00:00:00.000Z", deadline: null }],
    });
    const plan = runPlan(fx);
    assert.ok(
      plan.liveness.live.some((l) => l.class === "live-auto" && l.area === "waiting" && l.sessionId === "sess-f1"),
      "waiting envelope sessionId hit",
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F2 state/auto v2 envelope: non-matching entry does not block; dead pid envelope does not block", () => {
  // alive pid but entries[0] targets an unrelated session/cwd => no block, apply succeeds
  {
    const fx = setupMinimal();
    try {
      writeJsonFile(join(fx.agentDir, "state", "auto", "timers", `${fx.alivePid}.json`), {
        v: 2,
        pid: fx.alivePid,
        procStart: null,
        entries: [
          {
            id: "other-session",
            dueAt: 1767225600000,
            note: "unrelated",
            createdAt: "2026-01-01T00:00:00.000Z",
            cwd: join(fx.root, "unrelated-cwd"),
            sessionId: "sess-unrelated",
          },
        ],
      });
      const plan = runPlan(fx);
      assert.equal(plan.liveness.live.some((l) => l.class === "live-auto"), false, "non-matching entry not hot");
      const stateDir = join(fx.root, "apply-state");
      const applyRun = runCli(
        ["apply", "--yes", "--ignore-fresh", "--json", ...fx.baseArgs, "--state-dir", stateDir, ...fx.mapArgs],
        { env: { HOME: fx.fakeHome } },
      );
      assert.equal(applyRun.status, 0, applyRun.stderr + applyRun.stdout);
      assert.equal(JSON.parse(applyRun.stdout).status, "applied");
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }
  // dead pid envelope with matching entries => not reported, apply succeeds
  {
    const fx = setupMinimal();
    try {
      writeJsonFile(join(fx.agentDir, "state", "auto", "bg", `${fx.deadPid}.json`), {
        v: 2,
        pid: fx.deadPid,
        procStart: null,
        entries: [
          {
            id: "dead-bg",
            pid: fx.deadPid,
            command: "sleep 1",
            cwd: fx.oldCwd,
            log: "x",
            rcFile: "y",
            startedAt: "2026-01-01T00:00:00.000Z",
            sessionId: "sess-f1",
          },
        ],
      });
      const plan = runPlan(fx);
      assert.equal(plan.liveness.live.some((l) => l.class === "live-auto"), false, "dead pid ignored");
      const stateDir = join(fx.root, "apply-state");
      const applyRun = runCli(
        ["apply", "--yes", "--ignore-fresh", "--json", ...fx.baseArgs, "--state-dir", stateDir, ...fx.mapArgs],
        { env: { HOME: fx.fakeHome } },
      );
      assert.equal(applyRun.status, 0, applyRun.stderr + applyRun.stdout);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test("F2 doctor state/auto inventory: boot-done files, waiting/by-session, heartbeat, timers/*.json.bad; by-session not scanned", () => {
  const fx = setupMinimal();
  try {
    const autoDir = join(fx.agentDir, "state", "auto");
    writeText(join(autoDir, "timers", `${fx.alivePid}.json.bad`), "{not-json\n");
    writeJsonFile(join(autoDir, "timers", `${fx.alivePid}.json`), {
      v: 2,
      pid: fx.alivePid,
      procStart: null,
      entries: [],
    });
    writeJsonFile(join(autoDir, "waiting", "by-session", "sess-f1.json"), {
      contractVersion: 3,
      sessionId: "sess-f1",
      entries: [{ source: "mailbox", ref: "offline-ref", since: "2026-01-01T00:00:00.000Z", deadline: null }],
    });
    writeJsonFile(join(autoDir, "heartbeat", `${fx.alivePid}.json`), { pid: fx.alivePid });
    writeJsonFile(join(autoDir, "boot-done", "sess-f1-hash.json"), { version: 1, sessionId: "sess-f1", cwd: fx.oldCwd });
    ensureDir(join(autoDir, "boot-consumed", "home-u-old-app-0c013f8b"));

    const doctor = runDoctor(fx);
    const inv = doctor.autoState.inventory;
    assert.equal(inv.timers, 1, "timers counts only *.json");
    assert.equal(inv.timersBad, 1, "timers/*.json.bad counted separately");
    assert.equal(inv.waitingBySession, 1, "waiting/by-session files counted");
    assert.equal(inv.heartbeat.exists, true);
    assert.equal(inv.heartbeat.files, 1, "heartbeat inventory counted");
    assert.equal(inv.bootDone.files, 1, "boot-done files counted");
    assert.equal(inv.bootDone.dirs, 0);
    assert.equal(inv.bootConsumed.dirs, 1);
    assert.equal(doctor.liveness.live.some((l) => l.class === "live-auto"), false, "waiting/by-session not scanned (offline no pid)");

    const plan = runPlan(fx);
    assert.equal(plan.liveness.live.some((l) => l.class === "live-auto"), false, "plan does not treat by-session as live");

    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    for (const needle of ["waiting/by-session/<sessionId>.json", "heartbeat/", "timers/*.json.bad", "by-session"]) {
      assert.ok(readme.includes(needle), `README documents ${needle}`);
    }
    const design = readFileSync(join(REPO_ROOT, "docs", "design.md"), "utf8");
    for (const needle of ["waiting/by-session/<sessionId>.json", "heartbeat/", "timers/*.json.bad", "by-session"]) {
      assert.ok(design.includes(needle), `docs/design.md documents ${needle}`);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F4: plan --fail-on-live and apply proceed with readers alone, not a writing follower", () => {
  const fx = setupMinimal();
  try {
    const dir = join(fx.agentDir, "session-integrity");
    const base = { pid: fx.alivePid, sessionFile: fx.sessionPath };
    writeJsonFile(join(dir, "owners", "a.owner.json"), { ...base, mode: "viewer" });
    const claim = join(dir, "claims", "a-1.json");
    const apply = () => runCli(["apply", "--yes", "--json", ...fx.baseArgs, ...fx.mapArgs,
      "--state-dir", join(fx.root, "state")], { env: { HOME: fx.fakeHome } });
    writeJsonFile(claim, { ...base, mode: "follower-writing" });
    assert.equal(apply().status, 5);
    assert.ok(existsSync(fx.sessionPath));
    writeJsonFile(claim, { ...base, mode: "follower" });
    const plan = runPlan(fx, {}, ["--fail-on-live"]);
    assert.equal(plan.liveness.live.length, 0);
    assert.equal(plan.conflicts.filter(c => c.advisory && c.class === "integrity-reader").length, 2);
    const moved = apply();
    assert.equal(moved.status, 0, moved.stderr);
    assert.equal(JSON.parse(moved.stdout).status, "applied");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("F4: viewer and follower pointers are advisory even alongside writers; lock files are ignored", () => {
  const fx = setupMinimal();
  try {
    const integrity = join(fx.agentDir, "session-integrity");
    const owners = join(integrity, "owners");
    const claims = join(integrity, "claims");
    const ownerKey = "1".repeat(32);
    const viewerKey = "2".repeat(32);
    const deadKey = "3".repeat(32);
    const claimKey = "4".repeat(32);
    const followerKey = "5".repeat(32);
    const viewerClaimKey = "6".repeat(32);
    const base = { pid: fx.alivePid, sessionFile: fx.sessionPath, cwd: fx.oldCwd };
    writeJsonFile(join(owners, `${ownerKey}.owner.json`), { ...base, mode: "owner" });
    writeJsonFile(join(owners, `${viewerKey}.owner.json`), { ...base, mode: "viewer" });
    writeJsonFile(join(owners, `${deadKey}.owner.json`), { pid: fx.deadPid, sessionFile: fx.sessionPath, cwd: fx.oldCwd, mode: "owner" });
    writeJsonFile(join(owners, `${ownerKey}.lock`, "holder.json"), { ...base, mode: "owner" });
    writeText(
      join(owners, "lock-steals.log"),
      `${JSON.stringify({ ...base, mode: "owner" })}\n`,
    );
    writeJsonFile(join(claims, `${claimKey}-${fx.alivePid}.json`), { ...base, mode: "session" });
    writeJsonFile(join(claims, `${followerKey}-${fx.alivePid}-inst.json`), { ...base, mode: "follower" });
    writeJsonFile(join(claims, `${viewerClaimKey}-${fx.alivePid}.json`), { ...base, mode: "viewer" });

    writeJsonFile(join(claims, `${claimKey}-${fx.alivePid}-writing.json`), { ...base, mode: "follower-writing" });
    const plan = runPlan(fx);
    const active = plan.liveness.live.filter((l) => l.class === "active-owner-or-claim");
    assert.deepEqual(active.map(l => l.role).sort(), ["follower-writing", "owner", "session"]);
    const readers = plan.liveness.advisories.filter(a => a.class === "integrity-reader");
    assert.deepEqual(readers.map(a => a.role).sort(), ["follower", "viewer", "viewer"]);
    assert.equal(
      active.some((l) => String(l.detail).includes("lock-steals.log") || String(l.detail).includes(".lock")),
      false,
      "lock dir and lock-steals.log are skipped",
    );
    assert.equal(active.some((l) => String(l.detail).includes(String(fx.deadPid))), false, "dead owner ignored");

    const doctor = runDoctor(fx);
    assert.ok(doctor.integrityPolicy.skipped.includes("owners/lock-steals.log"));
    assert.deepEqual(doctor.integrityPolicy.advisory, ["viewer", "follower"]);

    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    for (const needle of ["PI_MAILBOX_DIR", "PI_AUTO_AGENT_STATE", "viewer", "follower", "lock-steals.log", "next"]) {
      assert.ok(readme.includes(needle), `README documents ${needle}`);
    }
    const design = readFileSync(join(REPO_ROOT, "docs", "design.md"), "utf8");
    for (const needle of ["pi-peer-agent/src/state.mjs", "task_members", "next", "PI_MAILBOX_DIR", "PI_AUTO_AGENT_STATE"]) {
      assert.ok(design.includes(needle), `docs/design.md documents ${needle}`);
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
