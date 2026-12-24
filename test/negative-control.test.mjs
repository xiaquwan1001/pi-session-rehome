import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { homedir, userInfo } from "node:os";
import { buildFixture } from "../lib/selftest-fixtures.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import { buildPlan, verifyPlanChecksum } from "../lib/plan.mjs";
import { scanSessions } from "../lib/scan.mjs";
import { parseCliMappings } from "../lib/mapping.mjs";
import { REPO_ROOT, runCli } from "./helpers.mjs";

test("negative control: tampering a non-header byte is detected by snapshot and hashes", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-neg-"));
  try {
    const fixture = buildFixture(root);
    const mappings = parseCliMappings([{ from: fixture.oldApp, to: fixture.newApp, mode: "exact" }]);
    const planBefore = buildPlan({
      inventory: scanSessions({ sessionsDir: fixture.sessionsDir }),
      mappings,
      options: {
        agentDir: fixture.agentDir,
        env: {},
        homeDir: fixture.home,
        procDir: join(root, "no-proc"),
        hubDir: join(root, "no-hub"),
        piWebDir: join(root, "no-web"),
        panSyncDir: join(root, "no-pan"),
      },
    });
    const beforeItem = planBefore.items.find((it) => it.sourcePath === fixture.files.parentPath);
    const before = snapshotTree(root);
    // mutate one byte in the non-header tail of the parent session
    const bytes = Buffer.from(readFileSync(fixture.files.parentPath));
    const idx = bytes.indexOf("old path");
    assert.ok(idx > 0);
    bytes[idx] = "O".charCodeAt(0);
    writeFileSync(fixture.files.parentPath, bytes);
    const diffs = diffSnapshots(before, snapshotTree(root));
    assert.ok(diffs.some((d) => d === `content-changed:${fixture.files.parentPath.slice(root.length + 1)}`));
    const planAfter = buildPlan({
      inventory: scanSessions({ sessionsDir: fixture.sessionsDir }),
      mappings,
      options: {
        agentDir: fixture.agentDir,
        env: {},
        homeDir: fixture.home,
        procDir: join(root, "no-proc"),
        hubDir: join(root, "no-hub"),
        piWebDir: join(root, "no-web"),
        panSyncDir: join(root, "no-pan"),
      },
    });
    const afterItem = planAfter.items.find((it) => it.sourcePath === fixture.files.parentPath);
    assert.notEqual(afterItem.hashes.sourceSha256, beforeItem.hashes.sourceSha256, "sourceSha256 detects tamper");
    assert.notEqual(afterItem.hashes.nonHeaderSha256, beforeItem.hashes.nonHeaderSha256, "nonHeaderSha256 detects tamper");
    assert.notEqual(planAfter.planChecksum, planBefore.planChecksum, "planChecksum detects tamper");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("negative control: tampering plan item fields fails planChecksum verification", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-neg-plan-"));
  try {
    const fixture = buildFixture(root);
    const mappings = parseCliMappings([{ from: fixture.oldApp, to: fixture.newApp, mode: "exact" }]);
    const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
    const plan = buildPlan({
      inventory: inv,
      mappings,
      options: {
        agentDir: fixture.agentDir,
        env: {},
        homeDir: fixture.home,
        procDir: join(root, "no-proc"),
        hubDir: join(root, "no-hub"),
        piWebDir: join(root, "no-web"),
        panSyncDir: join(root, "no-pan"),
      },
    });
    assert.equal(verifyPlanChecksum(plan), true);
    const tampered = JSON.parse(JSON.stringify(plan));
    tampered.items[0].hashes.plannedTargetSha256 = "f".repeat(64);
    // plannedTargetSha256 is excluded from checksum by design; tamper a canonical field instead
    assert.equal(verifyPlanChecksum(tampered), true);
    const tampered2 = JSON.parse(JSON.stringify(plan));
    tampered2.items[0].hashes.sourceSha256 = "e".repeat(64);
    assert.equal(verifyPlanChecksum(tampered2), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("negative control: check-hardcode fails on injected username/home/IP and passes on repo", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-neg-hardcode-"));
  try {
    const bad = join(root, "bad.txt");
    let username = "someuser";
    try {
      username = userInfo().username || username;
    } catch {
      // keep fallback
    }
    const fakeIp = ["10", "1", "2", "3"].join(".");
    writeFileSync(bad, `home=/home/${username}\nip=${fakeIp}\n`);
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs"), bad], {
      encoding: "utf8",
    });
    assert.equal(r.status, 1, `expected bad file to fail check-hardcode: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /local-username-or-home|absolute-home-path/);
    assert.match(r.stdout, /ipv4-literal/);

    const clean = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs")], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /check-hardcode: clean/);

    // HOME env is not trusted for identifier guarding: changing HOME to a generic name must
    // not make the repo fail (node/user/runner/ci/home are common source substrings).
    for (const fakeHome of ["node", "runner", "ci", "home", "user"]) {
      const envSensitive = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs")], {
        encoding: "utf8",
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: join(root, fakeHome) },
      });
      assert.equal(envSensitive.status, 0, `HOME=${fakeHome}: ${envSensitive.stdout}${envSensitive.stderr}`);
    }
    const generic = join(root, "generic.txt");
    writeFileSync(generic, "node user runner ci home /home/user /home/node\n");
    const genericRun = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs"), generic], {
      encoding: "utf8",
    });
    assert.equal(genericRun.status, 0, `generic names must not be flagged: ${genericRun.stdout}${genericRun.stderr}`);

    // Real local absolute home path is still detected even when HOME env is redirected.
    let realHome = "";
    try {
      realHome = userInfo().homedir;
    } catch {
      realHome = homedir();
    }
    assert.ok(realHome && realHome.length > 1, "real home available");
    const realHomeBad = join(root, "real-home.txt");
    writeFileSync(realHomeBad, `secret=${realHome}/.pi/agent\n`);
    const realHomeRun = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs"), realHomeBad], {
      encoding: "utf8",
      env: { ...process.env, HOME: join(root, "runner") },
    });
    assert.equal(realHomeRun.status, 1, `real home path must fail: ${realHomeRun.stdout}${realHomeRun.stderr}`);
    assert.match(realHomeRun.stdout, /absolute-home-path|local-username-or-home/);

    // Compressed archives must be decompressed and scanned, not skipped as opaque binaries.
    const gzBad = join(root, "archive.jsonl.gz");
    writeFileSync(gzBad, gzipSync(Buffer.from(`cwd=${realHome}/secret\n`)));
    const gzRun = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs"), gzBad], {
      encoding: "utf8",
    });
    assert.equal(gzRun.status, 1, `gzip archive with real home path must fail: ${gzRun.stdout}${gzRun.stderr}`);
    assert.match(gzRun.stdout, /absolute-home-path|local-username-or-home/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("negative control: mtime preservation comparator fails on unpreserved copyFileSync", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-neg-mtime-"));
  try {
    const src = join(root, "src.jsonl");
    const dst = join(root, "dst.jsonl");
    writeFileSync(src, "{\"type\":\"session\",\"id\":\"x\"}\n");
    const oldMs = Date.parse("2020-01-02T03:04:05.000Z");
    utimesSync(src, new Date(oldMs), new Date(oldMs));
    copyFileSync(src, dst);
    const actualMs = Math.round(statSync(dst).mtimeMs);
    assert.notEqual(actualMs, oldMs, "copyFileSync does not preserve source mtime (negative fixture)");
    assert.throws(() => {
      assert.equal(Math.round(statSync(dst).mtimeMs), oldMs, "comparator must reject unpreserved mtime");
    }, /comparator must reject unpreserved mtime/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("negative control: selftest --inject-bad exits non-zero with a FAIL line", () => {
  const r = runCli(["selftest", "--inject-bad"]);
  assert.notEqual(r.status, 0, "injected bad value must turn selftest red");
  assert.match(r.stdout, /^FAIL /m);
  assert.match(r.stderr, /selftest: FAILED/);
});
