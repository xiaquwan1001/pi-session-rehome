import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectLiveness, parseHubBootRefs } from "../lib/preflight.mjs";
import { buildMigrateFixture, runCli } from "./helpers.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function writeText(filePath, text) {
  ensureDir(dirname(filePath));
  writeFileSync(filePath, text);
}

function writeJson(filePath, value) {
  writeText(filePath, `${JSON.stringify(value)}\n`);
}

function formatLocalAt(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-hubboot-"));
  const fx = buildMigrateFixture(root, {
    includeCompanion: false,
    includeNested: false,
    includeArtifacts: false,
    includeOrphan: false,
    includeChild: false,
  });
  const hubDir = join(root, "hub");
  ensureDir(hubDir);
  const fakeHome = join(root, "fake-home");
  ensureDir(fakeHome);
  const base = {
    agentDir: fx.agentDir,
    sessionsDir: fx.sessionsDir,
    mappings: [{ from: fx.oldCwd, to: fx.newCwd, mode: "exact" }],
    sessionIds: ["sess-parent"],
    sessionPaths: [fx.parentPath],
    sessionCwds: [fx.oldCwd],
    mailboxDir: join(root, "no-mailbox"),
    autoStateDir: join(root, "no-auto"),
    procDir: join(root, "no-proc"),
    hubDir,
    piWebDir: join(root, "no-web"),
    panSyncDir: join(root, "no-pan"),
    env: {},
    homeDir: fakeHome,
    freshnessEntries: [],
    nowMs: NOW_MS,
  };
  return { root, fx, hubDir, fakeHome, base };
}

function writeBootSessions(hubDir, sessions) {
  writeJson(join(hubDir, "boot-sessions.json"), { version: 1, sessions });
}

function applyArgs(fx, hubDir) {
  return [
    "apply",
    "--yes",
    "--ignore-fresh",
    "--json",
    "--agent-dir",
    fx.agentDir,
    "--sessions-dir",
    fx.sessionsDir,
    "--state-dir",
    fx.stateDir,
    "--proc-dir",
    fx.noProcDir,
    "--hub-dir",
    hubDir,
    "--pi-web-dir",
    fx.noWebDir,
    "--pan-sync-dir",
    fx.noPanDir,
    "--from",
    fx.oldCwd,
    "--to",
    fx.newCwd,
  ];
}

function writeFakeProcStat(procDir, pid, startTime) {
  const dir = join(procDir, String(pid));
  ensureDir(dir);
  const fields = Array(20).fill("0");
  fields[0] = "S";
  fields[19] = String(startTime);
  writeFileSync(join(dir, "stat"), `${pid} (node) ${fields.join(" ")}`);
}

test("hub-boot enabled:false is advisory only (negative control: blocking enabled:false turns this red)", () => {
  const { root, fx, hubDir, fakeHome, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    writeBootSessions(hubDir, [{ cwd: fx.oldCwd, enabled: false, every: "*/30 * * * *" }]);

    const refs = parseHubBootRefs({ hubDir, nowMs: NOW_MS });
    assert.equal(
      refs.some((ref) => ref.class === "hub-boot-cwd"),
      false,
      "negative control: enabled:false must not be classified as blocking hub-boot-cwd",
    );
    assert.ok(refs.some((ref) => ref.class === "hub-boot-disabled"), "enabled:false classified as hub-boot-disabled");

    const liveness = collectLiveness(base);
    assert.equal(liveness.live.some((entry) => entry.class === "hub-boot-cwd"), false, "no blocking hub-boot-cwd");
    assert.ok(
      liveness.advisories.some((entry) => entry.class === "hub-boot-disabled" && entry.cwd === fx.oldCwd),
      "hub-boot-disabled advisory present",
    );

    const run = runCli(applyArgs(fx, hubDir), { env: { HOME: fakeHome } });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(JSON.parse(run.stdout).status, "applied");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hub-boot missing enabled defaults to true and blocks apply exit 5 with zero writes", () => {
  const { root, fx, hubDir, fakeHome, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    writeBootSessions(hubDir, [{ cwd: fx.oldCwd, every: "*/30 * * * *" }]);

    const liveness = collectLiveness(base);
    assert.ok(liveness.live.some((entry) => entry.class === "hub-boot-cwd"), "implicit enabled=true blocks");

    const before = snapshotTree(fx.sessionsDir);
    const run = runCli(applyArgs(fx, hubDir), { env: { HOME: fakeHome } });
    assert.equal(run.status, 5, run.stderr + run.stdout);
    assert.match(run.stderr, /hub-boot-cwd|live activity/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero session writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hub-boot enabled with no at/every and enabled with every both block", () => {
  for (const entry of [
    { cwd: null, enabled: true },
    { cwd: null, enabled: true, every: "*/5 * * * *" },
  ]) {
    const { root, fx, hubDir, base } = setup();
    try {
      ensureDir(fx.oldCwd);
      writeBootSessions(hubDir, [{ ...entry, cwd: fx.oldCwd }]);
      const liveness = collectLiveness(base);
      assert.ok(
        liveness.live.some((liveEntry) => liveEntry.class === "hub-boot-cwd" && liveEntry.cwd === fx.oldCwd),
        `entry ${JSON.stringify(entry)} blocks`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("hub-boot at: within 23h blocks, older than 23h is hub-boot-expired advisory", () => {
  const { root, fx, hubDir, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    const boundaryAt = formatLocalAt(NOW_MS - 23 * HOUR_MS);
    writeBootSessions(hubDir, [{ cwd: fx.oldCwd, enabled: true, at: boundaryAt }]);
    const within = collectLiveness(base);
    assert.ok(within.live.some((entry) => entry.class === "hub-boot-cwd"), "at exactly 23h old still blocks");

    const expiredAt = formatLocalAt(NOW_MS - (23 * HOUR_MS + 60_000));
    writeBootSessions(hubDir, [{ cwd: fx.oldCwd, enabled: true, at: expiredAt }]);
    const expired = collectLiveness(base);
    assert.equal(expired.live.some((entry) => entry.class === "hub-boot-cwd"), false, "expired at does not block");
    assert.ok(
      expired.advisories.some((entry) => entry.class === "hub-boot-expired" && entry.cwd === fx.oldCwd),
      "hub-boot-expired advisory present",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hub-boot at+every config error is advisory only and never blocks", () => {
  const { root, fx, hubDir, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    writeBootSessions(hubDir, [
      { cwd: fx.oldCwd, enabled: true, at: formatLocalAt(NOW_MS), every: "*/5 * * * *" },
    ]);
    const refs = parseHubBootRefs({ hubDir, nowMs: NOW_MS });
    assert.ok(refs.some((ref) => ref.class === "hub-boot-config-error"), "config error ref");
    const liveness = collectLiveness(base);
    assert.equal(liveness.live.some((entry) => entry.class === "hub-boot-cwd"), false, "config error not blocking");
    assert.ok(liveness.advisories.some((entry) => entry.class === "hub-boot-config-error"), "config error advisory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hub-boot missing cwd is hub-boot-missing-dir advisory even when enabled", () => {
  const { root, fx, hubDir, fakeHome, base } = setup();
  try {
    const absent = join(root, "missing-parent", "app");
    writeBootSessions(hubDir, [{ cwd: absent }]);
    assert.equal(parseHubBootRefs({ hubDir })[0].class, "hub-boot-missing-dir");

    writeBootSessions(hubDir, [{ cwd: fx.oldCwd, enabled: true, every: "*/30 * * * *" }]);
    const refs = parseHubBootRefs({ hubDir, nowMs: NOW_MS });
    assert.ok(refs.some((ref) => ref.class === "hub-boot-missing-dir"), "missing dir ref");

    const liveness = collectLiveness(base);
    assert.equal(liveness.live.some((entry) => entry.class === "hub-boot-cwd"), false, "missing dir not blocking");
    assert.ok(
      liveness.advisories.some((entry) => entry.class === "hub-boot-missing-dir"),
      "hub-boot-missing-dir advisory present",
    );

    const run = runCli(applyArgs(fx, hubDir), { env: { HOME: fakeHome } });
    assert.equal(run.status, 0, run.stderr + run.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("boot-list only participates via referenced aliases; @at expiry rules and missing paths are advisory", () => {
  const { root, fx, hubDir, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    const ghostCwd = join(fx.oldCwd, "ghost-app");
    writeText(
      join(hubDir, "boot-aliases.tsv"),
      `old\t${fx.oldCwd}\nunused\t${fx.oldCwd}\nghost\t${ghostCwd}\n`,
    );

    // Referenced alias with @at inside 23h blocks.
    writeText(join(hubDir, "boot-list.txt"), `@at ${formatLocalAt(NOW_MS - HOUR_MS)}\nold\n`);
    const within = collectLiveness(base);
    assert.ok(within.live.some((entry) => entry.class === "hub-boot-cwd" && entry.cwd === fx.oldCwd));

    // No @at defaults to next 09:00, which cannot be proven expired => conservative block.
    writeText(join(hubDir, "boot-list.txt"), "old\n");
    const noAt = collectLiveness(base);
    assert.ok(noAt.live.some((entry) => entry.class === "hub-boot-cwd" && entry.cwd === fx.oldCwd));

    // @at older than 23h is advisory only.
    writeText(join(hubDir, "boot-list.txt"), `@at ${formatLocalAt(NOW_MS - (23 * HOUR_MS + 60_000))}\nold\n`);
    const expired = collectLiveness(base);
    assert.equal(expired.live.some((entry) => entry.class === "hub-boot-cwd"), false);
    assert.ok(expired.advisories.some((entry) => entry.class === "hub-boot-expired" && entry.cwd === fx.oldCwd));

    // Referenced alias with a nonexistent path is missing-dir advisory, not blocking.
    writeText(join(hubDir, "boot-list.txt"), `@at ${formatLocalAt(NOW_MS)}\nghost\n`);
    const ghost = collectLiveness(base);
    assert.equal(ghost.live.some((entry) => entry.class === "hub-boot-cwd"), false);
    assert.ok(ghost.advisories.some((entry) => entry.class === "hub-boot-missing-dir" && entry.cwd === ghostCwd));

    // Unknown alias / unreferenced aliases never produce blocking entries.
    writeText(join(hubDir, "boot-list.txt"), "nobody\n");
    const unreferenced = collectLiveness(base);
    assert.equal(unreferenced.live.some((entry) => entry.class === "hub-boot-cwd"), false);
    assert.equal(
      unreferenced.advisories.some((entry) => entry.class.startsWith("hub-boot-")),
      false,
      "unreferenced aliases produce no hub-boot refs",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("boot-aliases.tsv isolated path without a referencing boot-list entry never blocks", () => {
  const { root, fx, hubDir, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    writeText(join(hubDir, "boot-aliases.tsv"), `isolated\t${fx.oldCwd}\n`);
    const refs = parseHubBootRefs({ hubDir, nowMs: NOW_MS });
    assert.deepEqual(refs, []);
    const liveness = collectLiveness(base);
    assert.equal(liveness.live.some((entry) => entry.class === "hub-boot-cwd"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("boot-sessions only reads sessions[].cwd; nested prompt/extra absolute paths are ignored", () => {
  const { root, fx, hubDir, base } = setup();
  try {
    ensureDir(fx.oldCwd);
    const otherCwd = join(root, "other-app");
    ensureDir(otherCwd);
    writeJson(join(hubDir, "boot-sessions.json"), {
      version: 1,
      sessions: [{ cwd: otherCwd, enabled: true, prompt: `please work in ${fx.oldCwd}` }],
      extra: { cwd: fx.oldCwd },
    });
    const refs = parseHubBootRefs({ hubDir, nowMs: NOW_MS });
    assert.equal(refs.length, 1);
    assert.equal(refs[0].cwd, otherCwd);
    const liveness = collectLiveness(base);
    assert.equal(liveness.live.some((entry) => entry.class === "hub-boot-cwd"), false, "nested/prompt cwd ignored");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pi-web sessiond processStartTime mismatch is not live; missing field remains tolerated", () => {
  const { root, base } = setup();
  try {
    const webDir = join(root, "web");
    const procDir = join(root, "fake-proc");
    const ownerPath = join(webDir, "sessiond-owner.json");
    const pid = process.pid;

    writeFakeProcStat(procDir, pid, "12345");
    writeJson(ownerPath, { pid, processStartTime: "99999" });
    const mismatch = collectLiveness({ ...base, piWebDir: webDir, procDir });
    assert.equal(mismatch.live.some((entry) => entry.class === "pi-web-sessiond"), false, "mismatched starttime not live");
    assert.ok(mismatch.advisories.some((entry) => entry.class === "pi-web-sessiond-stale"), "stale advisory present");

    // Missing processStartTime keeps old fixtures working.
    writeJson(ownerPath, { pid });
    const missingField = collectLiveness({ ...base, piWebDir: webDir, procDir });
    assert.ok(missingField.live.some((entry) => entry.class === "pi-web-sessiond"), "missing starttime tolerated");

    // Matching starttime remains live.
    writeJson(ownerPath, { pid, processStartTime: 12345 });
    const matching = collectLiveness({ ...base, piWebDir: webDir, procDir });
    assert.ok(matching.live.some((entry) => entry.class === "pi-web-sessiond"), "matching starttime live");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pan-sync lock: stale mtime without pan-sync process is advisory; fresh lock or pan-sync process stays live", () => {
  const { root, base } = setup();
  try {
    const panDir = join(root, "pan");
    ensureDir(panDir);
    const lockPath = join(panDir, "pan-sync.lock");
    writeText(lockPath, "");

    const staleDate = new Date(NOW_MS - 2 * HOUR_MS);
    utimesSync(lockPath, staleDate, staleDate);
    const stale = collectLiveness({ ...base, panSyncDir: panDir, procDir: join(root, "no-proc") });
    assert.equal(stale.live.some((entry) => entry.class === "pan-sync-lock"), false, "stale lock not live");
    assert.ok(
      stale.advisories.some((entry) => entry.class === "pan-sync-lock" && /stale/i.test(entry.detail)),
      "stale pan-sync advisory present",
    );

    const freshDate = new Date(NOW_MS - 10_000);
    utimesSync(lockPath, freshDate, freshDate);
    const fresh = collectLiveness({ ...base, panSyncDir: panDir, procDir: join(root, "no-proc") });
    assert.ok(fresh.live.some((entry) => entry.class === "pan-sync-lock"), "fresh lock remains live");

    // Stale lock plus a pan-sync process cmdline is live evidence.
    utimesSync(lockPath, staleDate, staleDate);
    const procDir = join(root, "pan-proc");
    writeText(join(procDir, "4242", "cmdline"), ["node", "/opt/tools/pan-sync.mjs", "--once"].join("\0") + "\0");
    const withProc = collectLiveness({ ...base, panSyncDir: panDir, procDir });
    assert.ok(
      withProc.live.some((entry) => entry.class === "pan-sync-lock" && /4242/.test(entry.detail)),
      "pan-sync process keeps live class",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
