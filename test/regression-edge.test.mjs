import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildMigrateFixture,
  migrateArgs,
  quietLivenessArgs,
  REPO_ROOT,
  runCli,
} from "./helpers.mjs";
import { acquireLock, lockDirFor, releaseLock } from "../lib/lock.mjs";
import { parseCliMappings } from "../lib/mapping.mjs";
import { buildPlan, verifyPlanChecksum } from "../lib/plan.mjs";
import { scanSessions } from "../lib/scan.mjs";
import { classifyResiduals } from "../lib/residual.mjs";
import { snapshotDirListing, diffDirListings, snapshotTree } from "../lib/snapshot.mjs";
import { encodeBucketName } from "../lib/paths.mjs";

function fixture(prefix, options = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const fx = buildMigrateFixture(root, options);
  return { root, fx };
}
function cli(fx, args, env = {}) {
  return runCli(args, { env: { HOME: fx.home, ...env } });
}
function applyArgs(fx, extra = []) {
  return ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), "--from", fx.oldCwd, "--to", fx.newCwd, "--json", ...extra];
}

test("lock: a live same-host holder is never stolen by age; fresh empty dir is busy, old empty dir is reclaimed", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-lock-", {
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const t0 = Date.now();
    const lock = acquireLock({
      stateDir: fx.stateDir,
      sessionsDir: fx.sessionsDir,
      now: t0,
      procDir: fx.noProcDir,
      shared: false,
    });
    try {
      assert.throws(
        () =>
          acquireLock({
            stateDir: fx.stateDir,
            sessionsDir: fx.sessionsDir,
            now: t0 + 60 * 60 * 1000,
            maxAgeMs: 1000,
            procDir: fx.noProcDir,
            shared: false,
          }),
        (error) => error && error.code === "lock-busy",
        "alive same-host holder must block regardless of age",
      );
    } finally {
      releaseLock(lock, { stateDir: fx.stateDir });
    }

    const lockDir = lockDirFor(fx.stateDir, fx.sessionsDir);
    mkdirSync(lockDir, { recursive: true });
    assert.throws(
      () => acquireLock({ stateDir: fx.stateDir, sessionsDir: fx.sessionsDir, procDir: fx.noProcDir, shared: false }),
      (error) => error && error.code === "lock-busy",
      "fresh holder-missing lock dir must be treated as busy (creation race)",
    );
    const old = new Date(Date.now() - 60 * 1000);
    utimesSync(lockDir, old, old);
    const reclaimed = acquireLock({
      stateDir: fx.stateDir,
      sessionsDir: fx.sessionsDir,
      procDir: fx.noProcDir,
      shared: false,
    });
    releaseLock(reclaimed, { stateDir: fx.stateDir });
    assert.equal(existsSync(lockDir), false, "old empty lock dir was reclaimed and released");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recoverUnfinished: skips tx belonging to another sessionsDir; quarantines empty journal instead of deadlocking", () => {
  const rootA = mkdtempSync(join(tmpdir(), "pi-session-rehome-reg-tx-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "pi-session-rehome-reg-tx-b-"));
  const sharedState = mkdtempSync(join(tmpdir(), "pi-session-rehome-reg-tx-state-"));
  try {
    const a = buildMigrateFixture(rootA, { includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
    const b = buildMigrateFixture(rootB, { includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
    // A's unfinished tx (begin only) must not be touched by B's apply.
    const aTx = join(sharedState, "tx", "tx-a-unfinished");
    mkdirSync(aTx, { recursive: true });
    writeFileSync(join(aTx, "meta.json"), JSON.stringify({ txid: "tx-a-unfinished", sessionsDir: a.sessionsDir }));
    writeFileSync(join(aTx, "journal.jsonl"), `${JSON.stringify({ event: "begin", txid: "tx-a-unfinished", sessionsDir: a.sessionsDir })}\n`);
    // B's empty-journal tx is quarantined and does not block B's apply.
    const bEmpty = join(sharedState, "tx", "tx-b-empty");
    mkdirSync(bEmpty, { recursive: true });
    writeFileSync(join(bEmpty, "meta.json"), JSON.stringify({ txid: "tx-b-empty", sessionsDir: b.sessionsDir }));
    writeFileSync(join(bEmpty, "journal.jsonl"), "");

    const argsB = [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--agent-dir",
      b.agentDir,
      "--sessions-dir",
      b.sessionsDir,
      "--state-dir",
      sharedState,
      "--proc-dir",
      b.noProcDir,
      "--hub-dir",
      b.noHubDir,
      "--pi-web-dir",
      b.noWebDir,
      "--pan-sync-dir",
      b.noPanDir,
      "--from",
      b.oldCwd,
      "--to",
      b.newCwd,
      "--json",
    ];
    const r = cli(b, argsB);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.ok(out.recovered.some((x) => x.txid === "tx-b-empty" && x.action === "quarantine"));
    assert.ok(!out.recovered.some((x) => x.txid === "tx-a-unfinished"), "foreign sessionsDir tx skipped");
    const aJournal = readFileSync(join(aTx, "journal.jsonl"), "utf8");
    assert.ok(!aJournal.includes('"event":"done"'), "foreign tx untouched");
    assert.equal(existsSync(bEmpty), false, "empty tx quarantined out of tx dir");
    assert.ok(readdirSync(join(sharedState, "quarantine")).length >= 1);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
    rmSync(sharedState, { recursive: true, force: true });
  }
});

test("mapping: self-containing subtree rejected; exact mapping inside another target is not a false chain", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-reg-map-"));
  try {
    assert.throws(
      () => parseCliMappings([{ from: join(root, "a"), to: join(root, "a", "old"), mode: "subtree" }]),
      (error) => error && error.exitCode === 3 && error.conflictClass === "mapping-chain-ambiguous",
    );
    const mappings = parseCliMappings([
      { from: join(root, "a"), to: join(root, "b", "c"), mode: "exact" },
      { from: join(root, "b"), to: join(root, "d"), mode: "exact" },
    ]);
    assert.equal(mappings.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("header cwd: empty or relative cwd is a skipped conflict, never resolved against process cwd", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-cwd-", {
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const bucketDir = join(fx.sessionsDir, fx.oldBucket);
    writeFileSync(
      join(bucketDir, "2026-01-01T00-00-03-000Z_empty-cwd.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "empty-cwd", timestamp: "t", cwd: "" })}\n{"type":"message","id":"e1"}\n`,
    );
    writeFileSync(
      join(bucketDir, "2026-01-01T00-00-04-000Z_rel-cwd.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "rel-cwd", timestamp: "t", cwd: "relative/proj" })}\n{"type":"message","id":"r1"}\n`,
    );
    const mappings = parseCliMappings([{ from: process.cwd(), to: join(root, "never"), mode: "exact" }, { from: fx.oldCwd, to: fx.newCwd, mode: "exact" }]);
    const plan = buildPlan({
      inventory: scanSessions({ sessionsDir: fx.sessionsDir }),
      mappings,
      options: {
        agentDir: fx.agentDir,
        env: { HOME: fx.home },
        homeDir: fx.home,
        procDir: fx.noProcDir,
        hubDir: fx.noHubDir,
        piWebDir: fx.noWebDir,
        panSyncDir: fx.noPanDir,
      },
    });
    const empty = plan.items.find((it) => it.sessionId === "empty-cwd");
    const rel = plan.items.find((it) => it.sessionId === "rel-cwd");
    assert.equal(empty.status, "conflict-missing-header-cwd");
    assert.equal(rel.status, "conflict-missing-header-cwd");
    assert.ok(!plan.items.some((it) => it.sessionId === "empty-cwd" && it.status === "move"));
    assert.ok(!plan.items.some((it) => it.sessionId === "rel-cwd" && it.status === "move"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planChecksum covers written header targets, nested targets, mode and blocking conflicts", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-checksum-");
  try {
    const mappings = parseCliMappings([{ from: fx.oldCwd, to: fx.newCwd, mode: "exact" }]);
    const plan = buildPlan({
      inventory: scanSessions({ sessionsDir: fx.sessionsDir }),
      mappings,
      options: {
        agentDir: fx.agentDir,
        env: { HOME: fx.home },
        homeDir: fx.home,
        procDir: fx.noProcDir,
        hubDir: fx.noHubDir,
        piWebDir: fx.noWebDir,
        panSyncDir: fx.noPanDir,
      },
    });
    assert.equal(verifyPlanChecksum(plan), true);
    const moveItem = plan.items.find((it) => it.status === "move");
    assert.ok(moveItem);
    const tamperHeader = JSON.parse(JSON.stringify(plan));
    tamperHeader.items.find((it) => it.status === "move").header.parentSession.to = join(root, "evil-parent.jsonl");
    assert.equal(verifyPlanChecksum(tamperHeader), false, "header target tamper detected");
    const tamperMode = JSON.parse(JSON.stringify(plan));
    tamperMode.mode = plan.mode === "move" ? "copy" : "move";
    assert.equal(verifyPlanChecksum(tamperMode), false, "mode tamper detected");
    const tamperConflict = JSON.parse(JSON.stringify(plan));
    tamperConflict.conflicts = [
      ...(tamperConflict.conflicts ?? []),
      { class: "target-companion-exists", path: join(root, "x"), detail: "tampered" },
    ];
    assert.equal(verifyPlanChecksum(tamperConflict), false, "blocking conflict tamper detected");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli validation: boolean inline values, --, extra positional, empty inline value, no command, doctor repair flags", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-cli-", {
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const home = fx.home;
    const cases = [
      [["apply", "--yes=false", "--plan", join(root, "p.json")], /boolean flag --yes/],
      [["apply", "--ignore-fresh=false"], /boolean flag --ignore-fresh/],
      [["scan", "--", "--json"], /unexpected positional/],
      [["verify", "--tx", "tx1", "extra"], /unexpected positional/],
      [["apply", "--plan=", "--yes"], /missing value for --plan/],
      [["scan", "--doctor", "--repair-all"], /apply to plan\/apply only/],
      [[], /Usage:/],
    ];
    for (const [args, pattern] of cases) {
      const r = runCli(args, { env: { HOME: home } });
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}${r.stdout}`);
      assert.match(r.stderr + r.stdout, pattern, args.join(" "));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor: missing stateDir reports disk info without spurious ENOENT; snapshotDirListing hashes non-jsonl content", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-doc-", {
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const missingState = join(root, "missing-state");
    const r = runCli(
      ["scan", "--doctor", "--json", ...quietLivenessArgs(fx), "--state-dir", missingState],
      { env: { HOME: fx.home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.disk.stateDir.exists, false);
    assert.equal(report.disk.stateDir.error, undefined, "missing stateDir must resolve ancestor fs, not ENOENT");

    const dir = join(root, "bucket");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "output.md");
    writeFileSync(file, "same-length-A");
    const before = snapshotDirListing(dir);
    writeFileSync(file, "same-length-B");
    const diffs = diffDirListings(before, snapshotDirListing(dir));
    assert.ok(diffs.includes("content-changed:output.md"), `non-jsonl equal-size change detected: ${diffs}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback: acquires sessions lock and refuses concurrent rollback (exit 4, zero session writes)", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-rblock-");
  try {
    const applied = cli(fx, applyArgs(fx));
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    const txid = JSON.parse(applied.stdout).txid;
    const lock = acquireLock({
      stateDir: fx.stateDir,
      sessionsDir: fx.sessionsDir,
      agentDir: fx.agentDir,
      txid: "concurrent-test",
      shared: false,
    });
    try {
      const before = snapshotTree(fx.sessionsDir);
      const rb = cli(fx, ["rollback", "--tx", txid, ...migrateArgs(fx), "--json"]);
      assert.equal(rb.status, 4, rb.stderr + rb.stdout);
      assert.match(rb.stderr, /lock is held/);
      assert.deepEqual(snapshotTree(fx.sessionsDir), before, "no session writes while lock held");
    } finally {
      releaseLock(lock, { stateDir: fx.stateDir });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("residual: orphan companion containing symlink is report-only (not repairable)", async () => {
  const { root, fx } = fixture("pi-session-rehome-reg-symlink-");
  try {
    const applied = cli(fx, applyArgs(fx));
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    const orphan = join(fx.sessionsDir, fx.oldBucket, fx.parentFileName.replace(/\.jsonl$/, ""));
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "keep.txt"), "x");
    const target = join(root, "outside.txt");
    writeFileSync(target, "outside");
    symlinkSync(target, join(orphan, "link.txt"));
    const mappings = parseCliMappings([{ from: fx.oldCwd, to: fx.newCwd, mode: "exact" }]);
    const residuals = classifyResiduals({
      inventory: scanSessions({ sessionsDir: fx.sessionsDir }),
      mappings,
    });
    const entry = residuals.find((r) => r.class === "orphan-companion-dir" && r.path === orphan);
    assert.ok(entry);
    assert.equal(entry.repairable, false);
    assert.equal(entry.blockedBy, "symlink-in-companion-dir");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify V6: nested header id tamper and leftover paired companion source dir are caught", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-verify-");
  try {
    const applied = cli(fx, applyArgs(fx));
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    const txid = JSON.parse(applied.stdout).txid;
    const newStem = fx.parentFileName.replace(/\.jsonl$/, "");
    const targetNested = join(fx.sessionsDir, fx.newBucket, newStem, "run-0", "session.jsonl");
    const text = readFileSync(targetNested, "utf8");
    writeFileSync(targetNested, text.replace('"id":"sess-nested"', '"id":"sess-hacked"'));
    const oldCompanion = join(fx.sessionsDir, fx.oldBucket, newStem);
    mkdirSync(oldCompanion, { recursive: true });
    writeFileSync(join(oldCompanion, "output.md"), "leftover");
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 7, v.stderr + v.stdout);
    const failures = JSON.parse(v.stdout).failures;
    assert.ok(failures.some((f) => /nested header id/.test(f.detail)), failures.map((f) => f.detail).join(" | "));
    assert.ok(
      failures.some((f) => /paired companion source dir still exists/.test(f.detail)),
      failures.map((f) => f.detail).join(" | "),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scan tail UTF-8: multibyte character split across 256 KiB chunk boundary is not reported malformed", () => {
  const { root, fx } = fixture("pi-session-rehome-reg-utf8-", {
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const bucketDir = join(fx.sessionsDir, fx.oldBucket);
    const file = join(bucketDir, "2026-01-01T00-00-05-000Z_big-utf8.jsonl");
    const header = `${JSON.stringify({ type: "session", version: 3, id: "big-utf8", timestamp: "t", cwd: fx.oldCwd })}\n`;
    // Put a 3-byte UTF-8 character exactly across the 262144-byte chunk boundary.
    const prefix = `{"t":"`;
    const padding = "a".repeat(262144 - Buffer.byteLength(prefix));
    const line = `${prefix}${padding}汉"}\n`;
    writeFileSync(file, header + line);
    const mappings = parseCliMappings([{ from: fx.oldCwd, to: fx.newCwd, mode: "exact" }]);
    const plan = buildPlan({
      inventory: scanSessions({ sessionsDir: fx.sessionsDir }),
      mappings,
      options: {
        agentDir: fx.agentDir,
        env: { HOME: fx.home },
        homeDir: fx.home,
        procDir: fx.noProcDir,
        hubDir: fx.noHubDir,
        piWebDir: fx.noWebDir,
        panSyncDir: fx.noPanDir,
      },
    });
    const item = plan.items.find((it) => it.sessionId === "big-utf8");
    assert.ok(item);
    assert.equal(item.warnings.some((w) => w.startsWith("malformed-line") || w === "torn-tail"), false, item.warnings.join(","));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check-hardcode: unreadable/corrupt compressed file fails instead of being silently skipped", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-reg-hardcode-"));
  try {
    const bad = join(root, "corrupt.jsonl.gz");
    writeFileSync(bad, "not a gzip archive");
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs"), bad], {
      encoding: "utf8",
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /unreadable-or-corrupt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
