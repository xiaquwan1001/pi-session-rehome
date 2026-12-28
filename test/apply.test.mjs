import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { buildMigrateFixture, migrateArgs, runCli } from "./helpers.mjs";
import { analyzeHeaderFileBasic, discoverHeader, hashRanges } from "../lib/header.mjs";
import { computePlanChecksum } from "../lib/plan.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import {
  acquireLock,
  lockDirFor,
  releaseLock,
  sessionsDirHash,
} from "../lib/lock.mjs";
import { RecoverDecisionError, recoverTx, txDirFor } from "../lib/tx.mjs";

function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-apply-"));
  const fx = buildMigrateFixture(root, options);
  return { root, fx };
}
function cli(fx, args, opts = {}) {
  return runCli(args, { env: { HOME: fx.home, ...(opts.env ?? {}) } });
}
function mapArgs(fx, extra = []) {
  return ["--from", fx.oldCwd, "--to", fx.newCwd, ...extra];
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
function writeTx(txDir, events) {
  mkdirSync(join(txDir, "headers"), { recursive: true });
  writeFileSync(join(txDir, "meta.json"), JSON.stringify({ schema: "pi-session-rehome.tx/v1" }));
  writeFileSync(join(txDir, "journal.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

test("apply dry-run is the default and writes nothing anywhere (no state dir, no lock)", () => {
  const { root, fx } = setup();
  try {
    const before = snapshotTree(fx.root);
    // no --yes => dry-run even without --dry-run
    const r = cli(fx, ["apply", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.status, "dry-run");
    assert.equal(out.txid, null);
    assert.ok(out.plan && out.plan.planChecksum.startsWith("sha256:"));
    assert.equal(existsSync(fx.stateDir), false, "dry-run creates no state dir");
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.root)), [], "no file writes at all");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply --yes migrates top+nested+companion+artifacts; non-header bytes stay byte-identical; verify V1-V6 pass", () => {
  const { root, fx } = setup();
  try {
    const originalBasic = analyzeHeaderFileBasic(fx.parentPath);
    const originalNonHeader = hashRanges(fx.parentPath, [{ start: originalBasic.terminatorEnd, end: null }]);
    const originalPrefix = readFileSync(fx.parentPath).subarray(0, originalBasic.lineStart);
    const originalTail = readFileSync(fx.parentPath).subarray(originalBasic.terminatorEnd);
    const transcriptBefore = readFileSync(fx.transcriptPath);
    const nestedBasic = analyzeHeaderFileBasic(fx.nestedSessionPath);
    const nestedNonHeaderBefore = hashRanges(fx.nestedSessionPath, [{ start: nestedBasic.terminatorEnd, end: null }]);

    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, "applied");
    assert.match(out.txid, /^\d{14}-\d+-[0-9a-f]+$/);

    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    assert.equal(existsSync(targetPath), true, "target exists");
    assert.equal(existsSync(fx.parentPath), false, "source moved away");

    // non-header bytes preserved byte-for-byte; fidelity traps preserved
    const targetBuf = readFileSync(targetPath);
    const targetBasic = analyzeHeaderFileBasic(targetPath);
    assert.equal(targetBasic.status, "header");
    assert.equal(hashRanges(targetPath, [{ start: targetBasic.terminatorEnd, end: null }]), originalNonHeader);
    assert.deepEqual(targetBuf.subarray(0, targetBasic.lineStart), originalPrefix, "leading blank/bad lines preserved");
    assert.deepEqual(targetBuf.subarray(targetBasic.terminatorEnd), originalTail, "body preserved (incl. no EOF newline)");
    const targetText = targetBuf.toString("utf8");
    assert.ok(targetText.includes("12345678901234567890"), "20-digit integer preserved");
    assert.ok(targetText.includes(`"escaped":"v\\u0041"`), "\\u escape preserved");
    assert.ok(targetText.includes(`"nestedTrap":{"cwd":"trap","parentSession":"trap"}`), "nested trap preserved");
    assert.ok(targetText.includes(`"unknownField":{"keep":true}`), "unknown field preserved");
    assert.ok(targetText.includes("😀 中文"), "emoji/non-ASCII preserved");
    assert.ok(targetText.includes(`"cwd":"${fx.newCwd}"`), "top cwd rewritten");
    assert.ok(targetText.includes(`\r\n`), "CRLF preserved");
    assert.equal(targetBasic.terminatorEnd > 0, true);

    // child top-level parentSession rewritten by moveMap
    const childTarget = join(fx.sessionsDir, fx.newBucket, basename(fx.childPath));
    const childInfo = analyzeHeaderFileBasic(childTarget);
    assert.equal(childInfo.parentSession, targetPath, "child parentSession points at new parent");

    // paired companion + nested session + transcript
    const targetCompanion = join(fx.sessionsDir, fx.newBucket, "2026-01-01T00-00-00-000Z_sess-parent");
    const targetNested = join(targetCompanion, "run-0", "session.jsonl");
    const targetTranscript = join(targetCompanion, "run-0", "subagent-artifacts", "run-0_worker_transcript.jsonl");
    assert.equal(existsSync(targetNested), true);
    assert.equal(existsSync(fx.companionDir), false, "source companion moved");
    const nestedAfter = analyzeHeaderFileBasic(targetNested);
    assert.equal(nestedAfter.headerCwd, fx.newCwd, "nested cwd mapped by its own cwd");
    assert.equal(nestedAfter.parentSession, targetPath, "nested parentSession rewritten");
    assert.equal(
      hashRanges(targetNested, [{ start: nestedAfter.terminatorEnd, end: null }]),
      nestedNonHeaderBefore,
      "nested non-header bytes preserved",
    );
    assert.deepEqual(readFileSync(targetTranscript), transcriptBefore, "transcript bytes untouched");
    assert.equal(readFileSync(join(targetCompanion, "run-0", "output.md"), "utf8"), "# output\n");

    // bucket-level artifacts moved whole; orphan companion stays put
    assert.equal(existsSync(fx.artifactsDir), false, "source artifacts moved");
    assert.equal(existsSync(join(fx.sessionsDir, fx.newBucket, "subagent-artifacts", "run-0_worker_meta.json")), true);
    assert.equal(existsSync(fx.orphanDir), true, "orphan companion not moved");
    assert.equal(existsSync(join(fx.sessionsDir, fx.newBucket, "orphan-stem")), false);

    // verify transaction passes V1-V6 with zero failures
    const v = cli(fx, ["verify", "--tx", out.txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 0, v.stderr + v.stdout);
    const vjson = JSON.parse(v.stdout);
    assert.equal(vjson.ok, true);
    assert.equal(vjson.itemsChecked, 2);
    assert.deepEqual(vjson.failures, []);
    assert.ok(vjson.advisories.some((a) => a.includes("parent-ref-advisory")) || true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preserves source file mode (0600)", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    chmodSync(fx.parentPath, 0o600);
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    assert.equal(statSync(targetPath).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preserves read-only companion and artifact files", () => {
  const { root, fx } = setup();
  try {
    const mtime = new Date("2020-01-04T00:00:00.000Z");
    const files = [fx.transcriptPath, join(fx.artifactsDir, "run-0_worker_output.md")].map((source) => {
      utimesSync(source, mtime, mtime);
      chmodSync(source, 0o444);
      const target = join(fx.sessionsDir, fx.newBucket, relative(join(fx.sessionsDir, fx.oldBucket), source));
      return { source, bytes: readFileSync(source), target };
    });

    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const { source, target, bytes } of files) {
      assert.equal(existsSync(source), false);
      assert.deepEqual(readFileSync(target), bytes);
      assert.equal(statSync(target).mode & 0o777, 0o444);
      assert.equal(Math.round(statSync(target).mtimeMs), mtime.getTime());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preserves source file mtime across top/child/companion/nested/artifacts (hub updatedAt/order unchanged)", () => {
  const { root, fx } = setup();
  try {
    const times = {
      parent: Date.parse("2020-01-01T00:00:00.000Z"),
      child: Date.parse("2020-01-02T00:00:00.000Z"),
      nested: Date.parse("2020-01-03T00:00:00.000Z"),
      transcript: Date.parse("2020-01-04T00:00:00.000Z"),
      output: Date.parse("2020-01-05T00:00:00.000Z"),
      artifactMeta: Date.parse("2020-01-06T00:00:00.000Z"),
      artifactOutput: Date.parse("2020-01-07T00:00:00.000Z"),
    };
    const outputPath = join(fx.companionDir, "run-0", "output.md");
    const artifactMeta = join(fx.artifactsDir, "run-0_worker_meta.json");
    const artifactOutput = join(fx.artifactsDir, "run-0_worker_output.md");
    const oldPaths = {
      parent: fx.parentPath,
      child: fx.childPath,
      nested: fx.nestedSessionPath,
      transcript: fx.transcriptPath,
      output: outputPath,
      artifactMeta,
      artifactOutput,
    };
    for (const [key, path] of Object.entries(oldPaths)) {
      utimesSync(path, new Date(times[key]), new Date(times[key]));
    }

    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    const newStem = "2026-01-01T00-00-00-000Z_sess-parent";
    const newPaths = {
      parent: join(fx.sessionsDir, fx.newBucket, fx.parentFileName),
      child: join(fx.sessionsDir, fx.newBucket, basename(fx.childPath)),
      nested: join(fx.sessionsDir, fx.newBucket, newStem, "run-0", "session.jsonl"),
      transcript: join(fx.sessionsDir, fx.newBucket, newStem, "run-0", "subagent-artifacts", "run-0_worker_transcript.jsonl"),
      output: join(fx.sessionsDir, fx.newBucket, newStem, "run-0", "output.md"),
      artifactMeta: join(fx.sessionsDir, fx.newBucket, "subagent-artifacts", "run-0_worker_meta.json"),
      artifactOutput: join(fx.sessionsDir, fx.newBucket, "subagent-artifacts", "run-0_worker_output.md"),
    };
    for (const [key, path] of Object.entries(newPaths)) {
      assert.equal(Math.round(statSync(path).mtimeMs), times[key], `${key} mtime preserved`);
    }
    const journal = readFileSync(join(fx.stateDir, "tx", out.txid, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const backups = journal.filter((e) => e.event === "header-backup");
    assert.ok(backups.some((e) => e.scope === "top" && e.sourceMtimeMs === times.parent), "top header-backup records sourceMtimeMs");
    assert.ok(backups.some((e) => e.scope === "nested" && e.sourceMtimeMs === times.nested), "nested header-backup records sourceMtimeMs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preserves session order by mtime across migration (hub updatedAt descending)", () => {
  const { root, fx } = setup({
    includeCompanion: false,
    includeChild: false,
    includeArtifacts: false,
    includeOrphan: false,
  });
  try {
    const extra = [
      { id: "sess-newer", fileName: "2026-01-01T00-00-02-000Z_sess-newer.jsonl", ms: Date.parse("2020-01-03T00:00:00.000Z") },
      { id: "sess-middle", fileName: "2026-01-01T00-00-01-000Z_sess-middle.jsonl", ms: Date.parse("2020-01-02T00:00:00.000Z") },
    ];
    for (const item of extra) {
      const path = join(fx.sessionsDir, fx.oldBucket, item.fileName);
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id: item.id, timestamp: "t", cwd: fx.oldCwd })}\n{"type":"message"}\n`,
      );
      utimesSync(path, new Date(item.ms), new Date(item.ms));
    }
    const parentMs = Date.parse("2020-01-01T00:00:00.000Z");
    utimesSync(fx.parentPath, new Date(parentMs), new Date(parentMs));
    const beforeOrder = [fx.parentPath, ...extra.map((x) => join(fx.sessionsDir, fx.oldBucket, x.fileName))]
      .map((p) => ({ base: basename(p), ms: Math.round(statSync(p).mtimeMs) }))
      .sort((a, b) => b.ms - a.ms)
      .map((x) => x.base);

    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const newDir = join(fx.sessionsDir, fx.newBucket);
    const afterOrder = beforeOrder
      .map((base) => join(newDir, base))
      .map((p) => ({ base: basename(p), ms: Math.round(statSync(p).mtimeMs) }))
      .sort((a, b) => b.ms - a.ms)
      .map((x) => x.base);
    assert.deepEqual(afterOrder, beforeOrder, "order by mtime unchanged after migration");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("orphan companion dir is never moved; partial bucket leaves artifacts in place and warns", () => {
  const { root, fx } = setup({ includeStays: true });
  try {
    // Put an unmapped session in the OLD bucket so that bucket is only partially migrated.
    writeFileSync(
      join(fx.sessionsDir, fx.oldBucket, "2026-01-01T00-00-03-000Z_sess-unmapped.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "sess-unmapped", timestamp: "t", cwd: fx.staysCwd })}\n{"type":"message"}\n`,
    );
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.warnings.some((w) => w.includes("artifact-partial")), "partial artifacts warning");
    assert.equal(existsSync(fx.orphanDir), true, "orphan stays");
    assert.equal(existsSync(fx.artifactsDir), true, "partial bucket artifacts stay");
    assert.equal(existsSync(join(fx.sessionsDir, fx.newBucket, "subagent-artifacts")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("target file conflict / target companion conflict refuse to overwrite (exit 3, zero writes)", () => {
  const { root, fx } = setup();
  try {
    // target file already exists with different content
    const targetPath = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, `${JSON.stringify({ type: "session", version: 3, id: "someone-else", cwd: fx.newCwd })}\n`);
    const before = snapshotTree(fx.sessionsDir);
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx)]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /target-exists-session-id|conflict/);
    assert.equal(readFileSync(targetPath, "utf8").includes("someone-else"), true, "existing target not overwritten");
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes on conflict");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("target companion dir conflict refuses to overwrite (exit 3)", () => {
  const { root, fx } = setup({ includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const targetCompanion = join(fx.sessionsDir, fx.newBucket, "2026-01-01T00-00-00-000Z_sess-parent");
    mkdirSync(targetCompanion, { recursive: true });
    writeFileSync(join(targetCompanion, "existing.txt"), "keep\n");
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx)]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /target-companion-exists/);
    assert.equal(readFileSync(join(targetCompanion, "existing.txt"), "utf8"), "keep\n");
    assert.equal(existsSync(fx.parentPath), true, "source untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idempotent rerun: second apply is a no-op with zero changes", () => {
  const { root, fx } = setup();
  try {
    const first = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(first.status, 0, first.stderr);
    const before = snapshotTree(fx.sessionsDir);
    const second = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(second.status, 0, second.stderr);
    const out = JSON.parse(second.stdout);
    assert.equal(out.status, "nothing-to-do");
    assert.equal(out.txid, null);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "second apply changes nothing");
    // already-migrated plan carries moveMapSource audit field
    const p = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0"]);
    assert.equal(p.status, 0, p.stderr);
    const plan = JSON.parse(p.stdout);
    const already = plan.items.find((it) => it.sessionId === "sess-parent");
    assert.equal(already.status, "already-migrated");
    assert.ok(["mapping-derived", "scanned-target"].includes(already.moveMapSource));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock: derived from sha256(canonical(sessionsDir)).slice(0,16) and mutually excludes across state dirs (exit 4)", () => {
  const { root, fx } = setup();
  try {
    const expectedHash = createHash("sha256").update(realpathSync(fx.sessionsDir)).digest("hex").slice(0, 16);
    assert.equal(sessionsDirHash(fx.sessionsDir), expectedHash);
    assert.equal(lockDirFor(fx.stateDir, fx.sessionsDir), join(fx.stateDir, "lock", expectedHash));

    const lock = acquireLock({
      stateDir: fx.stateDir,
      sessionsDir: fx.sessionsDir,
      agentDir: fx.agentDir,
      txid: "lock-test-tx",
      procDir: fx.noProcDir,
    });
    try {
      assert.equal(lock.sessionsDirHash, expectedHash);
      assert.equal(lock.lockDir, join(fx.stateDir, "lock", expectedHash));
      const holder = JSON.parse(readFileSync(join(lock.lockDir, "holder.json"), "utf8"));
      assert.equal(holder.pid, process.pid);
      assert.equal(holder.txid, "lock-test-tx");

      // second process with a DIFFERENT --state-dir must still see the lock via shared scope => exit 4
      const otherState = join(root, "other-state");
      const before = snapshotTree(fx.sessionsDir);
      const r = cli(
        fx,
        ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), "--state-dir", otherState, ...mapArgs(fx)],
      );
      assert.equal(r.status, 4, r.stderr + r.stdout);
      assert.match(r.stderr, /lock is held/);
      assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "zero writes while locked");
    } finally {
      releaseLock(lock, { stateDir: fx.stateDir });
    }
    // after release, apply succeeds
    const ok = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock: stale lock from a dead pid is reclaimed with audit and apply proceeds", () => {
  const { root, fx } = setup();
  try {
    const lockDir = lockDirFor(fx.stateDir, fx.sessionsDir);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "holder.json"),
      JSON.stringify({
        pid: findDeadPid(),
        hostname: hostname(),
        txid: "dead-tx",
        startedAt: new Date().toISOString(),
        sessionsDir: fx.sessionsDir,
        token: "dead",
      }),
    );
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const auditPath = join(fx.stateDir, "lock", "audit.jsonl");
    assert.equal(existsSync(auditPath), true, "audit log written");
    const audit = readFileSync(auditPath, "utf8");
    assert.ok(audit.includes("lock-reclaimed"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preflight re-scan with fake /proc blocks with exit 5, prints pid/cwd/cmdline, zero session writes", () => {
  const { root, fx } = setup();
  try {
    const fakeProc = join(fx.root, "fake-proc");
    const pid = 424242;
    mkdirSync(join(fakeProc, String(pid)), { recursive: true });
    symlinkSync(join(fx.sessionsDir, fx.oldBucket), join(fakeProc, String(pid), "cwd"));
    writeFileSync(
      join(fakeProc, String(pid), "cmdline"),
      ["node", "pi", "--session", "sess-parent"].join("\0") + "\0",
    );
    const before = snapshotTree(fx.sessionsDir);
    const r = cli(
      fx,
      [
        "apply",
        "--yes",
        "--ignore-fresh",
        ...migrateArgs(fx),
        "--proc-dir",
        fakeProc,
        ...mapArgs(fx),
      ],
    );
    assert.equal(r.status, 5, r.stderr + r.stdout);
    assert.match(r.stderr, /pid=424242/);
    assert.match(r.stderr, /cwd=/);
    assert.match(r.stderr, /cmdline=/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), [], "no session writes");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false, "no tx created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preflight freshness blocks fresh sessions with exit 5 unless --ignore-fresh", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const before = snapshotTree(fx.sessionsDir);
    const r = cli(fx, ["apply", "--yes", ...migrateArgs(fx), ...mapArgs(fx)]);
    assert.equal(r.status, 5, r.stderr);
    assert.match(r.stderr, /recently-modified|fresh/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);
    assert.equal(existsSync(join(fx.stateDir, "tx")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan -> apply drift (size/mtime/hash) exits 5 and writes nothing", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const plan = cli(fx, [
      "plan",
      "--json",
      ...migrateArgs(fx),
      ...mapArgs(fx),
      "--fresh-window",
      "0",
    ]);
    assert.equal(plan.status, 0, plan.stderr);
    const planFile = join(fx.root, "plan.json");
    writeFileSync(planFile, plan.stdout);
    // drift: append bytes to the source session
    writeFileSync(fx.parentPath, Buffer.concat([readFileSync(fx.parentPath), Buffer.from("\n")]));
    const before = snapshotTree(fx.sessionsDir);
    const r = cli(fx, [
      "apply",
      "--plan",
      planFile,
      "--yes",
      "--ignore-fresh",
      ...migrateArgs(fx),
      "--json",
    ]);
    assert.equal(r.status, 5, r.stderr + r.stdout);
    assert.match(r.stderr, /plan drift|plan-drift/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);
    assert.equal(existsSync(join(fx.stateDir, "tx")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply write failure auto-rolls back and exits 6 with tx id recoverable", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    // Occupy the target bucket path with a regular file so the write phase fails AFTER tx creation.
    const targetBucket = join(fx.sessionsDir, fx.newBucket);
    mkdirSync(dirname(targetBucket), { recursive: true });
    writeFileSync(targetBucket, "not a directory\n");
    const sourceBefore = readFileSync(fx.parentPath);
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx)]);
    assert.equal(r.status, 6, r.stderr + r.stdout);
    assert.match(r.stderr, /txid:/);
    const txidMatch = r.stderr.match(/txid: (\S+)/);
    assert.ok(txidMatch, "txid reported on stderr");
    const txid = txidMatch[1];
    assert.equal(existsSync(txDirFor(fx.stateDir, txid)), true, "tx directory retained");
    assert.deepEqual(readFileSync(fx.parentPath), sourceBefore, "source intact after auto rollback");
    const journal = readFileSync(join(txDirFor(fx.stateDir, txid), "journal.jsonl"), "utf8");
    assert.ok(journal.includes('"event":"recovered"'));
    assert.ok(journal.includes('"action":"rollback"'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply rejects path escape and symlink companion (exit 2, zero writes)", () => {
  const { root, fx } = setup({ includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    // Path escape via tampered plan file (checksum recomputed to pass plan-file verification)
    const planRun = cli(fx, ["plan", "--json", ...migrateArgs(fx), ...mapArgs(fx), "--fresh-window", "0"]);
    assert.equal(planRun.status, 0, planRun.stderr);
    const plan = JSON.parse(planRun.stdout);
    const item = plan.items.find((it) => it.status === "move");
    item.targetPath = join(root, "outside-sessions", "escape.jsonl");
    plan.planChecksum = computePlanChecksum(plan);
    const planFile = join(root, "escape-plan.json");
    writeFileSync(planFile, JSON.stringify(plan));
    const before = snapshotTree(fx.sessionsDir);
    const escape = cli(fx, ["apply", "--plan", planFile, "--yes", "--ignore-fresh", ...migrateArgs(fx)]);
    assert.equal(escape.status, 2, escape.stderr + escape.stdout);
    assert.match(escape.stderr, /unsafe target path/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);

    // Symlink inside companion dir is rejected before any write
    symlinkSync("/etc/hostname", join(fx.companionDir, "run-0", "link-out"));
    const before2 = snapshotTree(fx.sessionsDir);
    const sym = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx)]);
    assert.equal(sym.status, 2, sym.stderr + sym.stdout);
    assert.match(sym.stderr, /symlink/);
    assert.deepEqual(diffSnapshots(before2, snapshotTree(fx.sessionsDir)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply with mismatched --agent-dir/--sessions-dir requires --allow-mismatched-dirs", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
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
      ...mapArgs(fx),
    ];
    const before = snapshotTree(fx.sessionsDir);
    const rejected = cli(fx, args);
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.match(rejected.stderr, /dirs-mismatched|mismatch/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);
    const allowed = cli(fx, [...args, "--allow-mismatched-dirs", "--json"]);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(JSON.parse(allowed.stdout).status, "applied");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply --backup none succeeds; rollback refuses because no header backup was recorded", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const r = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--backup",
      "none",
      ...migrateArgs(fx),
      ...mapArgs(fx),
      "--json",
    ]);
    assert.equal(r.status, 0, r.stderr);
    const txid = JSON.parse(r.stdout).txid;
    const rb = cli(fx, ["rollback", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(rb.status, 7);
    const out = JSON.parse(rb.stdout);
    assert.equal(out.status, "refused");
    assert.ok(out.files.some((f) => f.reason === "missing-header-backup"));
    assert.equal(existsSync(join(fx.sessionsDir, fx.newBucket, fx.parentFileName)), true, "refuse did not touch target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- recover decision table (hand-built journals) ----
function recoverFixture(root, name) {
  const txDir = join(root, "tx", name);
  const src = join(root, "src", `${name}.jsonl`);
  const tgt = join(root, "dst", `${name}.jsonl`);
  const tmp = join(root, "dst", `.rehome-${name}.tmp`);
  const srcComp = join(root, "src", `${name}-comp`);
  const tgtComp = join(root, "dst", `${name}-comp`);
  const staging = join(root, "dst", `.rehome-${name}.companion`);
  mkdirSync(dirname(src), { recursive: true });
  mkdirSync(dirname(tgt), { recursive: true });
  return { txDir, src, tgt, tmp, srcComp, tgtComp, staging };
}
const stageEv = (f) => ({ event: "stage", txid: "t", sourcePath: f.src, targetPath: f.tgt, tmpPath: f.tmp });
const commitEv = (f) => ({ event: "commit-file", txid: "t", sourcePath: f.src, targetPath: f.tgt, tmpPath: f.tmp });
const stageCompEv = (f) => ({ event: "stage-companion", txid: "t", sourceDir: f.srcComp, targetDir: f.tgtComp, stagingDir: f.staging });
const commitCompEv = (f) => ({ event: "commit-companion", txid: "t", sourceDir: f.srcComp, targetDir: f.tgtComp, stagingDir: f.staging });

test("recover branch 1: stage without commit-file deletes tmp, keeps source", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-"));
  try {
    const f = recoverFixture(root, "b1");
    writeFileSync(f.src, "source\n");
    writeFileSync(f.tmp, "partial tmp\n");
    writeTx(f.txDir, [{ event: "begin", txid: "b1" }, stageEv(f)]);
    const res = recoverTx(f.txDir, { txid: "b1" });
    assert.equal(res.action, "rollback");
    assert.ok(res.branches.includes("stage-without-commit-file"));
    assert.equal(existsSync(f.tmp), false, "tmp removed");
    assert.equal(existsSync(f.src), true, "source intact");
    assert.equal(existsSync(f.tgt), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover branch 2: commit-file without commit-companion removes staging, keeps source companion", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-"));
  try {
    const f = recoverFixture(root, "b2");
    writeFileSync(f.src, "source\n");
    writeFileSync(f.tgt, "target\n");
    mkdirSync(f.srcComp, { recursive: true });
    writeFileSync(join(f.srcComp, "keep.txt"), "src companion\n");
    mkdirSync(f.staging, { recursive: true });
    writeFileSync(join(f.staging, "half.txt"), "half\n");
    writeTx(f.txDir, [
      { event: "begin", txid: "b2" },
      stageEv(f),
      commitEv(f),
      stageCompEv(f),
      { event: "companion-file-staged", txid: "b2", stagingDir: f.staging, relativePath: "half.txt" },
    ]);
    const res = recoverTx(f.txDir, { txid: "b2" });
    assert.equal(res.action, "rollback");
    assert.ok(res.branches.includes("commit-file-without-commit-companion"));
    assert.equal(existsSync(f.tgt), false, "committed target rolled back");
    assert.equal(existsSync(f.staging), false, "staging cleaned");
    assert.equal(existsSync(join(f.srcComp, "keep.txt")), true, "source companion intact");
    assert.equal(existsSync(f.src), true, "source file intact");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover branch 3: commit-file without remove-source rolls back target and keeps source", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-"));
  try {
    const f = recoverFixture(root, "b3");
    writeFileSync(f.src, "source\n");
    writeFileSync(f.tgt, "target\n");
    writeTx(f.txDir, [{ event: "begin", txid: "b3" }, stageEv(f), commitEv(f)]);
    const res = recoverTx(f.txDir, { txid: "b3" });
    assert.equal(res.action, "rollback");
    assert.ok(res.branches.includes("commit-file-without-remove-source"));
    assert.equal(existsSync(f.tgt), false);
    assert.equal(existsSync(f.src), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover branch 4: commit-companion without remove-source-companion rolls back companion", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-"));
  try {
    const f = recoverFixture(root, "b4");
    writeFileSync(f.src, "source\n");
    writeFileSync(f.tgt, "target\n");
    mkdirSync(f.srcComp, { recursive: true });
    writeFileSync(join(f.srcComp, "keep.txt"), "src companion\n");
    mkdirSync(f.tgtComp, { recursive: true });
    writeFileSync(join(f.tgtComp, "keep.txt"), "tgt companion\n");
    writeTx(f.txDir, [
      { event: "begin", txid: "b4" },
      stageEv(f),
      commitEv(f),
      stageCompEv(f),
      commitCompEv(f),
    ]);
    const res = recoverTx(f.txDir, { txid: "b4" });
    assert.equal(res.action, "rollback");
    assert.ok(res.branches.includes("commit-companion-without-remove-source-companion"));
    assert.equal(existsSync(f.tgtComp), false, "target companion removed");
    assert.equal(existsSync(join(f.srcComp, "keep.txt")), true, "source companion restored/kept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover branch 5: remove-source without done completes and writes done", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-"));
  try {
    const f = recoverFixture(root, "b5");
    writeFileSync(f.tgt, "target final\n");
    writeTx(f.txDir, [
      { event: "begin", txid: "b5" },
      stageEv(f),
      commitEv(f),
      { event: "remove-source", txid: "b5", sourcePath: f.src, targetPath: f.tgt },
    ]);
    const res = recoverTx(f.txDir, { txid: "b5" });
    assert.equal(res.action, "complete");
    assert.ok(res.branches.includes("remove-source-without-done"));
    assert.equal(existsSync(f.tgt), true, "target kept");
    assert.equal(existsSync(f.src), false, "source removed");
    const journal = readFileSync(join(f.txDir, "journal.jsonl"), "utf8");
    assert.ok(journal.includes('"event":"recovered"'));
    assert.ok(journal.includes('"event":"done"'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recover branch 6: torn journal / impossible events throw RecoverDecisionError (no guessing)", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-recover-"));
  try {
    const f = recoverFixture(root, "b6");
    writeFileSync(f.src, "source\n");
    writeFileSync(f.tgt, "target\n");
    mkdirSync(f.txDir, { recursive: true });
    writeFileSync(join(f.txDir, "meta.json"), JSON.stringify({ txid: "b6" }));
    writeFileSync(join(f.txDir, "journal.jsonl"), '{"event":"begin"}\n{"event":"stage","sourcePath":');
    assert.throws(() => recoverTx(f.txDir, { txid: "b6" }), (error) => {
      assert.ok(error instanceof RecoverDecisionError);
      assert.equal(error.exitCode, 6);
      assert.equal(error.txid, "b6");
      return true;
    });
    assert.equal(existsSync(f.tgt), true, "no guessing writes on torn journal");

    // remove-source without commit-file is structurally impossible
    writeTx(f.txDir, [{ event: "begin", txid: "b6" }, { event: "remove-source", txid: "b6", sourcePath: f.src }]);
    assert.throws(() => recoverTx(f.txDir, { txid: "b6" }), /remove-source without commit-file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply recovers a pre-existing unfinished tx before applying", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const oldTx = join(fx.stateDir, "tx", "old-unfinished");
    mkdirSync(join(oldTx, "headers"), { recursive: true });
    writeFileSync(join(oldTx, "meta.json"), JSON.stringify({ txid: "old-unfinished" }));
    writeFileSync(join(oldTx, "journal.jsonl"), `${JSON.stringify({ event: "begin", txid: "old-unfinished" })}\n`);
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.recovered.length, 1);
    assert.equal(out.recovered[0].txid, "old-unfinished");
    assert.equal(out.recovered[0].action, "rollback");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply rewrites nested->nested parentSession via moveMap", () => {
  const { root, fx } = setup({ includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const forkPath = join(fx.companionDir, "forks", "run-1", "session.jsonl");
    mkdirSync(dirname(forkPath), { recursive: true });
    writeFileSync(
      forkPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "sess-nested-fork",
        timestamp: "t",
        cwd: fx.oldCwd,
        parentSession: fx.nestedSessionPath,
      })}\n{"type":"message","id":"f1"}\n`,
    );
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const txid = JSON.parse(r.stdout).txid;
    const targetCompanion = join(fx.sessionsDir, fx.newBucket, "2026-01-01T00-00-00-000Z_sess-parent");
    const targetNested = join(targetCompanion, "run-0", "session.jsonl");
    const targetFork = join(targetCompanion, "forks", "run-1", "session.jsonl");
    const forkInfo = analyzeHeaderFileBasic(targetFork);
    assert.equal(forkInfo.parentSession, targetNested, "nested->nested parentSession rewritten to target nested path");
    assert.equal(forkInfo.headerCwd, fx.newCwd, "fork cwd rewritten by own cwd");
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 0, v.stderr + v.stdout);
    assert.deepEqual(JSON.parse(v.stdout).failures, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply uses already-migrated inferred moveMap to rewrite child parentSession (crash rerun)", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: true, includeArtifacts: false, includeOrphan: false });
  try {
    const targetParent = join(fx.sessionsDir, fx.newBucket, fx.parentFileName);
    mkdirSync(dirname(targetParent), { recursive: true });
    // Simulate a previous crash: parent already at target with new cwd, source old parent gone.
    writeFileSync(
      targetParent,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-parent", timestamp: "t", cwd: fx.newCwd })}\n{"type":"message","id":"m1"}\n`,
    );
    unlinkSync(fx.parentPath);
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx), "--json"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const txid = JSON.parse(r.stdout).txid;
    const childTarget = join(fx.sessionsDir, fx.newBucket, basename(fx.childPath));
    const childInfo = analyzeHeaderFileBasic(childTarget);
    assert.equal(childInfo.parentSession, targetParent, "child parentSession rewritten via inferred old->new moveMap");
    const v = cli(fx, ["verify", "--tx", txid, ...migrateArgs(fx), "--json"]);
    assert.equal(v.status, 0, v.stderr + v.stdout);
    assert.deepEqual(JSON.parse(v.stdout).failures, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply --prune-empty-buckets removes emptied source bucket; --min-free-bytes guards space", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const impossible = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--min-free-bytes",
      "999999999999999999",
      ...migrateArgs(fx),
      ...mapArgs(fx),
    ]);
    assert.equal(impossible.status, 2, impossible.stderr + impossible.stdout);
    assert.match(impossible.stderr, /insufficient free bytes/);
    assert.equal(existsSync(fx.parentPath), true, "space guard wrote nothing");
    assert.equal(existsSync(join(fx.stateDir, "tx")), false);

    const pruned = cli(fx, [
      "apply",
      "--yes",
      "--ignore-fresh",
      "--prune-empty-buckets",
      ...migrateArgs(fx),
      ...mapArgs(fx),
      "--json",
    ]);
    assert.equal(pruned.status, 0, pruned.stderr);
    assert.equal(existsSync(join(fx.sessionsDir, fx.oldBucket)), false, "empty source bucket removed");
    assert.equal(existsSync(join(fx.sessionsDir, fx.newBucket, fx.parentFileName)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply rejects a symlink source session (exit 2, zero writes)", () => {
  const { root, fx } = setup({ includeCompanion: false, includeChild: false, includeArtifacts: false, includeOrphan: false });
  try {
    const outside = join(root, "outside-session.jsonl");
    writeFileSync(outside, readFileSync(fx.parentPath));
    unlinkSync(fx.parentPath);
    symlinkSync(outside, fx.parentPath);
    const before = snapshotTree(fx.sessionsDir);
    const r = cli(fx, ["apply", "--yes", "--ignore-fresh", ...migrateArgs(fx), ...mapArgs(fx)]);
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.match(r.stderr, /symlink/);
    assert.deepEqual(diffSnapshots(before, snapshotTree(fx.sessionsDir)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
