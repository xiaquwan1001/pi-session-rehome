import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildFixture } from "../lib/selftest-fixtures.mjs";
import { scanSessions, summarizeInventory, buildMismatchGroups } from "../lib/scan.mjs";
import {
  buildPlan,
  canonicalJson,
  compareCodePoints,
  computePlanChecksum,
  planChecksumInput,
  verifyPlanChecksum,
  PLAN_SCHEMA,
} from "../lib/plan.mjs";
import { parseCliMappings } from "../lib/mapping.mjs";
import { encodeBucketName } from "../lib/paths.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-plan-"));
  const fixture = buildFixture(root);
  const mappings = parseCliMappings([
    { from: fixture.oldApp, to: fixture.newApp, mode: "exact" },
    { from: fixture.fullApp, to: "/home/u/new-full", mode: "exact" },
  ]);
  return { root, fixture, mappings };
}

function planOpts(fixture, overrides = {}) {
  return {
    agentDir: fixture.agentDir,
    env: {},
    homeDir: fixture.home,
    procDir: fixture.procDir,
    hubDir: fixture.hubDir,
    piWebDir: fixture.piWebDir,
    panSyncDir: fixture.panSyncDir,
    ...overrides,
  };
}

test("scan inventory: companions, nested, transcripts, orphan, mismatch groups, stray, custom dir", () => {
  const { root, fixture } = setup();
  try {
    const inv = scanSessions({ sessionsDir: fixture.sessionsDir, customSessionDir: fixture.customSessionDir });
    const summary = summarizeInventory(inv);
    assert.ok(summary.buckets >= 5);
    assert.equal(summary.companionDirs, 2);
    assert.equal(summary.orphanCompanionDirs, 1);
    assert.ok(summary.nestedSessions >= 2);
    assert.ok(summary.transcripts >= 2);
    assert.equal(summary.strayFiles, 1);
    assert.equal(summary.customSessionDirFiles, 1);
    assert.equal(summary.emptyFiles, 1);
    assert.equal(summary.unparsable, 1);
    assert.equal(summary.missingHeaderCwd, 1);
    assert.equal(summary.headerKeyAmbiguous, 2);
    assert.equal(summary.noTrailingNewline, 1);
    assert.equal(summary.oldVersionHeaders, 1);
    const groups = buildMismatchGroups(inv.sessions);
    const stayGroup = groups.find((g) => g.claimedCwd === fixture.stays);
    assert.ok(stayGroup && stayGroup.count >= 1);
    assert.ok(stayGroup.currentBuckets.includes("--home-u-mismatch--"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan schema/items/parentRefs/conflicts/liveness and zero writes", () => {
  const { root, fixture, mappings } = setup();
  try {
    const before = snapshotTree(root);
    const inv = scanSessions({ sessionsDir: fixture.sessionsDir, customSessionDir: fixture.customSessionDir });
    const plan = buildPlan({ inventory: inv, mappings, options: planOpts(fixture) });
    assert.equal(plan.schema, PLAN_SCHEMA);
    assert.equal(plan.schema, "pi-session-rehome.plan/v2");
    assert.equal(plan.mappings.length, 2);
    assert.ok(plan.planChecksum.startsWith("sha256:"));
    assert.equal(verifyPlanChecksum(plan), true);

    const byPath = new Map(plan.items.map((it) => [it.sourcePath, it]));
    // required item fields
    for (const item of plan.items) {
      assert.ok("sourceSize" in item);
      assert.ok("sourceMtimeMs" in item);
      assert.ok("hashes" in item);
      assert.ok("moveMapSource" in item);
      assert.ok("parentRef" in item);
    }
    const parent = byPath.get(fixture.files.parentPath);
    assert.equal(parent.status, "move");
    assert.equal(parent.moveMapSource, "mapping-derived");
    assert.equal(parent.header.cwd.from, fixture.oldApp);
    assert.equal(parent.header.cwd.to, fixture.newApp);
    assert.equal(parent.targetPath, join(fixture.sessionsDir, fixture.newBucket, fixture.parentFileName));
    assert.ok(parent.companionDir && parent.companionDir.paired === true);
    assert.ok(parent.companionDir.to.startsWith(join(fixture.sessionsDir, fixture.newBucket)));
    assert.equal(parent.nestedSessions.length, 1);
    assert.equal(parent.nestedSessions[0].sessionId, "nested-sess-1");
    assert.equal(parent.nestedSessions[0].cwd.to, `${fixture.oldApp}/.pi/agent`);
    assert.ok(parent.hashes.plannedTargetSha256 !== parent.hashes.sourceSha256);

    // source file byte-level: non-header bytes untouched by rewrite plan (recompute from header info)
    const sourceBuf = readFileSync(fixture.files.parentPath);
    const sourceHash = createHash("sha256").update(sourceBuf).digest("hex");
    assert.equal(parent.hashes.sourceSha256, sourceHash);

    // parentRefs four states
    assert.ok(plan.parentRefs["parent-stays"] >= 1);
    assert.ok(plan.parentRefs["parent-dangling"] >= 1);
    assert.ok(plan.parentRefs["parent-outside-root"] >= 1);
    assert.ok(plan.parentRefs["parent-moved"] >= 1);
    const parentStaysItem = byPath.get(fixture.files.parentStaysPath);
    assert.equal(parentStaysItem.parentRef, "parent-stays");
    assert.equal(parentStaysItem.header.parentSession.to, fixture.files.staysActualPath);
    const danglingItem = byPath.get(fixture.files.parentDanglingPath);
    assert.equal(danglingItem.parentRef, "parent-dangling");
    assert.equal(danglingItem.header.parentSession.to, danglingItem.header.parentSession.from);

    // child-not-moved-parent-moved (R2): listed, not rewritten, not blocking
    const childLoses = plan.parentRefs.childrenLosingParent.find((c) => c.sessionPath === fixture.files.childStaysPath);
    assert.ok(childLoses);
    assert.ok(plan.conflicts.some((c) => c.class === "child-not-moved-parent-moved"));
    const childItem = byPath.get(fixture.files.childStaysPath);
    assert.equal(childItem.status, "skip-unmapped");
    assert.equal(childItem.header.parentSession.from, childItem.header.parentSession.to);

    // already-migrated rerun (E2 + parent rewrite)
    const already = byPath.get(fixture.files.alreadyTargetPath);
    assert.equal(already.status, "already-migrated");
    assert.equal(already.moveMapSource, "scanned-target");
    assert.equal(already.sourcePath, already.targetPath);
    const alreadyChild = byPath.get(fixture.files.alreadyChildPath);
    assert.equal(alreadyChild.status, "move");
    assert.equal(alreadyChild.parentRef, "parent-moved");
    assert.equal(alreadyChild.header.parentSession.to, fixture.files.alreadyTargetPath);

    // conflicts classes
    const classes = new Set(plan.conflicts.map((c) => c.class));
    for (const expected of [
      "empty-file",
      "unparsable-header",
      "missing-header-cwd",
      "header-key-ambiguous",
      "orphan-companion-dir",
      "artifact-partial",
      "child-not-moved-parent-moved",
      "custom-session-dir",
    ]) {
      assert.ok(classes.has(expected), `missing conflict class ${expected}`);
    }
    // transcript not mistaken for nested session / no conflict
    assert.ok(!plan.items.some((it) => it.sourcePath === fixture.files.transcriptPath));
    assert.ok(!plan.conflicts.some((c) => String(c.path ?? "").includes("transcript")));
    assert.ok(plan.summary.transcriptsUntouched >= 1);
    // orphan companion dir is not attached to any item
    assert.ok(!plan.items.some((it) => it.companionDir && it.companionDir.from === fixture.files.orphanCompanionPath));
    // full bucket artifacts counted, no conflict for full bucket
    assert.equal(plan.summary.artifactsDirs, 1);
    assert.ok(!plan.conflicts.some((c) => c.class === "artifact-partial" && String(c.path).includes(fixture.fullBucket)));

    // liveness panel shape
    assert.ok(Array.isArray(plan.liveness.checked));
    assert.equal(typeof plan.liveness.coverage, "string");
    assert.ok(plan.liveness.blindSpots.some((b) => b.includes("--no-extensions")));
    assert.ok(plan.liveness.blindSpots.some((b) => b.includes("non-local")));
    assert.ok(plan.liveness.blindSpots.some((b) => b.includes("new pi process")));
    const classes2 = new Set(plan.liveness.live.map((l) => l.class));
    for (const expected of [
      "proc-cwd-cmdline",
      "active-owner-or-claim",
      "live-presence",
      "live-auto",
      "hub-boot-cwd",
      "pi-web-sessiond",
      "pan-sync-lock",
      "recently-modified",
    ]) {
      assert.ok(classes2.has(expected), `missing liveness class ${expected}`);
    }
    assert.ok(!plan.liveness.live.some((l) => String(l.detail).includes(String(fixture.deadPid))), "dead pid ignored");

    const after = snapshotTree(root);
    assert.deepEqual(diffSnapshots(before, after), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R3 nested cwd mapped by its own cwd, not parent new cwd (--from-root subtree)", () => {
  const { root, fixture } = setup();
  try {
    const rootMappings = parseCliMappings([{ from: fixture.rootOld, to: fixture.rootNew, mode: "subtree" }]);
    const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
    const plan = buildPlan({
      inventory: inv,
      mappings: rootMappings,
      options: planOpts(fixture, {
        procDir: join(fixture.root, "no-proc"),
        hubDir: join(fixture.root, "no-hub"),
        piWebDir: join(fixture.root, "no-web"),
        panSyncDir: join(fixture.root, "no-pan"),
      }),
    });
    const parent = plan.items.find((it) => it.sourcePath === fixture.files.parentPath);
    const nested = parent.nestedSessions.find((n) => n.sessionId === "nested-sess-1");
    assert.equal(nested.cwd.from, `${fixture.oldApp}/.pi/agent`);
    assert.equal(nested.cwd.to, `${fixture.rootNew}/old-app/.pi/agent`);
    assert.equal(nested.parentRef, "parent-moved");
    assert.equal(
      nested.parentSession.to,
      join(fixture.sessionsDir, encodeBucketName(`${fixture.rootNew}/old-app`), fixture.parentFileName),
    );
    // parent itself gets /home/v/old-app not /home/v
    assert.equal(parent.header.cwd.to, `${fixture.rootNew}/old-app`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planChecksum: stable, ignores generatedAt/summary/warnings/liveness, reacts to hash/size/mtime (D7)", () => {
  const { root, fixture, mappings } = setup();
  try {
    const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
    const opts = {
      agentDir: fixture.agentDir,
      env: {},
      homeDir: fixture.home,
      procDir: join(fixture.root, "no-proc"),
      hubDir: join(fixture.root, "no-hub"),
      piWebDir: join(fixture.root, "no-web"),
      panSyncDir: join(fixture.root, "no-pan"),
    };
    const p1 = buildPlan({ inventory: inv, mappings, options: opts });
    const p2 = buildPlan({ inventory: inv, mappings, options: opts });
    assert.equal(p1.planChecksum, p2.planChecksum);
    const p3 = {
      ...p1,
      generatedAt: "2000-01-01T00:00:00.000Z",
      warnings: ["noise"],
      summary: { sessions: 12345 },
      liveness: { live: ["noise"] },
      conflicts: [],
    };
    assert.equal(computePlanChecksum(p3), p1.planChecksum, "excluded fields do not affect checksum");
    assert.equal(verifyPlanChecksum(p1), true);

    const input = planChecksumInput(p1);
    assert.equal(input.schema, PLAN_SCHEMA);
    assert.ok(input.items.every((it) => "sourceSize" in it && "sourceMtimeMs" in it));
    assert.ok(input.items.every((it) => it.hashes && "sourceSha256" in it.hashes && "nonHeaderSha256" in it.hashes));
    assert.equal(canonicalJson({ z: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"z":1}');

    const hashTampered = JSON.parse(JSON.stringify(p1));
    hashTampered.items[0].hashes.sourceSha256 = "0".repeat(64);
    assert.notEqual(computePlanChecksum(hashTampered), p1.planChecksum);
    assert.equal(verifyPlanChecksum(hashTampered), false);

    const sizeTampered = JSON.parse(JSON.stringify(p1));
    sizeTampered.items[0].sourceSize += 1;
    assert.notEqual(computePlanChecksum(sizeTampered), p1.planChecksum);

    const mtimeTampered = JSON.parse(JSON.stringify(p1));
    mtimeTampered.items[0].sourceMtimeMs += 1;
    assert.notEqual(computePlanChecksum(mtimeTampered), p1.planChecksum);

    // mapping order is canonicalized: reversed mapping input yields same checksum
    const reversed = [...mappings].reverse();
    const pReversed = buildPlan({ inventory: inv, mappings: reversed, options: opts });
    assert.equal(pReversed.planChecksum, p1.planChecksum);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("copy mode plan exposes copy-mode-duplicate-id warning (D6/E5 preview)", () => {
  const { root, fixture, mappings } = setup();
  try {
    const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
    const plan = buildPlan({
      inventory: inv,
      mappings,
      options: planOpts(fixture, {
        mode: "copy",
        procDir: join(fixture.root, "no-proc"),
        hubDir: join(fixture.root, "no-hub"),
        piWebDir: join(fixture.root, "no-web"),
        panSyncDir: join(fixture.root, "no-pan"),
      }),
    });
    assert.ok(plan.conflicts.some((c) => c.class === "copy-mode-duplicate-id"));
    assert.ok(plan.items.filter((it) => it.status === "move").every((it) => it.warnings.includes("copy-mode-duplicate-id")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeJsonl(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

function quietPlanOpts(root, extra = {}) {
  return {
    env: {},
    homeDir: join(root, "fake-home"),
    procDir: join(root, "no-proc"),
    hubDir: join(root, "no-hub"),
    piWebDir: join(root, "no-web"),
    panSyncDir: join(root, "no-pan"),
    ...extra,
  };
}

test("P1 moveMap: nested session parent pointing at another nested session resolves parent-moved", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-nested2nested-"));
  try {
    const sessionsDir = join(root, "agent", "sessions");
    const oldCwd = join(root, "old-app");
    const newCwd = join(root, "new-app");
    const oldBucket = encodeBucketName(oldCwd);
    const newBucket = encodeBucketName(newCwd);
    const parentPath = join(sessionsDir, oldBucket, "p.jsonl");
    writeJsonl(
      parentPath,
      `${JSON.stringify({ type: "session", version: 3, id: "top", cwd: oldCwd })}\n{"type":"message","id":"m1"}\n`,
    );
    const companionDir = join(sessionsDir, oldBucket, "p");
    const nestedParentPath = join(companionDir, "run-0", "nested-parent.jsonl");
    writeJsonl(
      nestedParentPath,
      `${JSON.stringify({ type: "session", version: 3, id: "nested-parent", cwd: oldCwd })}\n{"type":"message","id":"np1"}\n`,
    );
    const nestedChildPath = join(companionDir, "run-0", "nested-child.jsonl");
    writeJsonl(
      nestedChildPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "nested-child",
        cwd: oldCwd,
        parentSession: nestedParentPath,
      })}\n{"type":"message","id":"nc1"}\n`,
    );

    const mappings = parseCliMappings([{ from: oldCwd, to: newCwd, mode: "exact" }]);
    const inv = scanSessions({ sessionsDir });
    const plan = buildPlan({ inventory: inv, mappings, options: quietPlanOpts(root) });
    const parent = plan.items.find((it) => it.sourcePath === parentPath);
    assert.equal(parent.status, "move");
    const nestedParent = parent.nestedSessions.find((n) => n.sessionId === "nested-parent");
    const nestedChild = parent.nestedSessions.find((n) => n.sessionId === "nested-child");
    assert.ok(nestedParent && nestedChild);
    assert.equal(nestedChild.parentRef, "parent-moved");
    assert.equal(
      nestedChild.parentSession.to,
      join(sessionsDir, newBucket, "p", "run-0", "nested-parent.jsonl"),
    );
    assert.equal(nestedChild.cwd.to, newCwd);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2 conflicts: nested header-key-ambiguous and missing-header-cwd are reported with hierarchy", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-nested-conflict-"));
  try {
    const sessionsDir = join(root, "agent", "sessions");
    const oldCwd = join(root, "old-app");
    const newCwd = join(root, "new-app");
    const oldBucket = encodeBucketName(oldCwd);
    const parentPath = join(sessionsDir, oldBucket, "p.jsonl");
    writeJsonl(
      parentPath,
      `${JSON.stringify({ type: "session", version: 3, id: "top", cwd: oldCwd })}\n{"type":"message","id":"m1"}\n`,
    );
    const companionDir = join(sessionsDir, oldBucket, "p");
    const ambiguousPath = join(companionDir, "run-0", "ambiguous.jsonl");
    writeJsonl(
      ambiguousPath,
      `{"type":"session","version":3,"id":"nested-amb","cwd":"${oldCwd}","cwd":"/other"}\n{"type":"message"}\n`,
    );
    const missingPath = join(companionDir, "run-0", "missing.jsonl");
    writeJsonl(
      missingPath,
      `${JSON.stringify({ type: "session", version: 3, id: "nested-missing" })}\n{"type":"message"}\n`,
    );

    const mappings = parseCliMappings([{ from: oldCwd, to: newCwd, mode: "exact" }]);
    const inv = scanSessions({ sessionsDir });
    const plan = buildPlan({ inventory: inv, mappings, options: quietPlanOpts(root) });
    const ambiguousConflict = plan.conflicts.find(
      (c) => c.class === "header-key-ambiguous" && c.path === ambiguousPath,
    );
    assert.ok(ambiguousConflict, "nested header-key-ambiguous conflict reported");
    assert.equal(ambiguousConflict.nested, true);
    assert.equal(ambiguousConflict.parentSessionPath, parentPath);
    assert.equal(ambiguousConflict.relativePath, "run-0/ambiguous.jsonl");
    assert.match(ambiguousConflict.detail, /nested session under/);
    const missingConflict = plan.conflicts.find(
      (c) => c.class === "missing-header-cwd" && c.path === missingPath,
    );
    assert.ok(missingConflict, "nested missing-header-cwd conflict reported");
    assert.equal(missingConflict.nested, true);
    assert.equal(missingConflict.parentSessionPath, parentPath);
    assert.equal(missingConflict.relativePath, "run-0/missing.jsonl");
    assert.match(missingConflict.detail, /nested session under/);
    const parent = plan.items.find((it) => it.sourcePath === parentPath);
    assert.equal(parent.nestedSessions.find((n) => n.sessionId === "nested-amb").keyAmbiguous, true);
    assert.equal(parent.nestedSessions.find((n) => n.sessionId === "nested-missing").missingHeaderCwd, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2 advisory: target project .pi/settings.json sessionDir warns without blocking; invalid JSON ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-settings-"));
  try {
    const sessionsDir = join(root, "agent", "sessions");
    const oldCwd = join(root, "old-app");
    const newCwd = join(root, "new-app");
    writeJsonl(join(newCwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: "local-sessions" }));
    const oldBucket = encodeBucketName(oldCwd);
    const sessionPath = join(sessionsDir, oldBucket, "s.jsonl");
    writeJsonl(
      sessionPath,
      `${JSON.stringify({ type: "session", version: 3, id: "s", cwd: oldCwd })}\n{"type":"message"}\n`,
    );
    const mappings = parseCliMappings([{ from: oldCwd, to: newCwd, mode: "exact" }]);

    const inv = scanSessions({ sessionsDir });
    const plan = buildPlan({ inventory: inv, mappings, options: quietPlanOpts(root) });
    const item = plan.items.find((it) => it.sourcePath === sessionPath);
    assert.equal(item.status, "move", "advisory must not block move");
    assert.ok(item.warnings.includes("target-has-project-sessiondir"));
    const conflict = plan.conflicts.find((c) => c.class === "target-has-project-sessiondir");
    assert.ok(conflict, "advisory conflict reported");
    assert.equal(conflict.advisory, true);
    assert.match(conflict.detail, /local-sessions/);
    assert.ok(conflict.path.endsWith(join(".pi", "settings.json")));

    writeJsonl(join(newCwd, ".pi", "settings.json"), "{ not valid json");
    const inv2 = scanSessions({ sessionsDir });
    const plan2 = buildPlan({ inventory: inv2, mappings, options: quietPlanOpts(root) });
    assert.equal(plan2.items.find((it) => it.sourcePath === sessionPath).status, "move");
    assert.ok(!plan2.conflicts.some((c) => c.class === "target-has-project-sessiondir"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2 advisory: realpath(cwd) != lexical cwd emits warning without changing mapping/bucket semantics", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-realpath-"));
  try {
    const sessionsDir = join(root, "agent", "sessions");
    const realOld = join(root, "real-old");
    mkdirSync(realOld, { recursive: true });
    const linkOld = join(root, "link-old");
    symlinkSync(realOld, linkOld);
    const newCwd = join(root, "new-app");
    const oldBucket = encodeBucketName(linkOld);
    const sessionPath = join(sessionsDir, oldBucket, "s.jsonl");
    writeJsonl(
      sessionPath,
      `${JSON.stringify({ type: "session", version: 3, id: "s", cwd: linkOld })}\n{"type":"message"}\n`,
    );
    const mappings = parseCliMappings([{ from: linkOld, to: newCwd, mode: "exact" }]);
    const inv = scanSessions({ sessionsDir });
    const plan = buildPlan({ inventory: inv, mappings, options: quietPlanOpts(root) });
    const item = plan.items.find((it) => it.sourcePath === sessionPath);
    assert.equal(item.status, "move");
    assert.ok(
      item.warnings.some((w) => w.startsWith("cwd-realpath-differs:") && w.includes(linkOld)),
      "realpath mismatch warning present",
    );
    assert.equal(item.targetPath, join(sessionsDir, encodeBucketName(newCwd), "s.jsonl"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2/E2: already-migrated unresolved target reports warning and is not added to moveMap", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-e2-"));
  try {
    const sessionsDir = join(root, "agent", "sessions");
    const oldCwd = join(root, "old-app");
    const newCwd = join(root, "new-app");
    const oldBucket = encodeBucketName(oldCwd);
    const newBucket = encodeBucketName(newCwd);

    // Target file exists but header has no cwd (cannot confirm new cwd).
    const targetMissingCwd = join(sessionsDir, newBucket, "sess-broken.jsonl");
    writeJsonl(
      targetMissingCwd,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-broken" })}\n{"type":"message"}\n`,
    );
    // Target file exists in target bucket but header still carries the old cwd.
    const targetOldCwd = join(sessionsDir, newBucket, "sess-old-cwd.jsonl");
    writeJsonl(
      targetOldCwd,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-old-cwd", cwd: oldCwd })}\n{"type":"message"}\n`,
    );
    // Target file exists but header is not a parseable session header at all.
    const targetUnparsable = join(sessionsDir, newBucket, "sess-unparsable.jsonl");
    writeJsonl(targetUnparsable, `{"type":"message","id":"not-a-header"}\n`);
    // Missing old source path inferred from the mapping.
    const expectedOldPath = join(sessionsDir, oldBucket, "sess-broken.jsonl");
    // Child in old bucket points at the (missing) old parent path.
    const childPath = join(sessionsDir, oldBucket, "child.jsonl");
    writeJsonl(
      childPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "child",
        cwd: oldCwd,
        parentSession: expectedOldPath,
      })}\n{"type":"message"}\n`,
    );

    const mappings = parseCliMappings([{ from: oldCwd, to: newCwd, mode: "exact" }]);
    const inv = scanSessions({ sessionsDir });
    const plan = buildPlan({ inventory: inv, mappings, options: quietPlanOpts(root) });

    const unresolved = plan.conflicts.filter((c) => c.class === "already-migrated-unresolved-parent");
    assert.equal(unresolved.length, 3);
    const brokenConflict = unresolved.find((c) => c.path === targetMissingCwd);
    assert.ok(brokenConflict);
    assert.equal(brokenConflict.expectedOldPath, expectedOldPath);
    assert.equal(brokenConflict.expectedNewCwd, newCwd);
    assert.match(brokenConflict.detail, /missing-header-cwd/);
    const oldCwdConflict = unresolved.find((c) => c.path === targetOldCwd);
    assert.ok(oldCwdConflict);
    assert.match(oldCwdConflict.detail, /non-new header cwd/);
    const unparsableConflict = unresolved.find((c) => c.path === targetUnparsable);
    assert.ok(unparsableConflict);
    assert.match(unparsableConflict.detail, /unparsable-header/);

    const brokenItem = plan.items.find((it) => it.sourcePath === targetMissingCwd);
    assert.equal(brokenItem.status, "conflict-missing-header-cwd");
    assert.ok(brokenItem.warnings.includes("already-migrated-unresolved-parent"));
    const oldCwdItem = plan.items.find((it) => it.sourcePath === targetOldCwd);
    assert.equal(oldCwdItem.status, "conflict-already-migrated-unresolved-parent");
    assert.ok(oldCwdItem.warnings.includes("already-migrated-unresolved-parent"));

    const child = plan.items.find((it) => it.sourcePath === childPath);
    assert.equal(child.status, "move");
    assert.equal(child.parentRef, "parent-dangling", "unresolved target not in moveMap");
    assert.equal(child.header.parentSession.to, expectedOldPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2 planChecksum canonical ordering uses code points, not localeCompare", () => {
  assert.equal(compareCodePoints("B", "a"), -1, "code point B < a unlike locale collation");
  assert.equal(compareCodePoints("\u{1F600}", "\uFFFD"), 1, "astral code point compares after U+FFFD");
  assert.equal(compareCodePoints("a", "a"), 0);
  const keys = ["\uFFFD", "\u{1F600}", "B", "a"].sort(compareCodePoints);
  assert.deepEqual(keys, ["B", "a", "\uFFFD", "\u{1F600}"]);
  const canonical = canonicalJson({ "\u{1F600}": 1, "\uFFFD": 2, B: 3, a: 4 });
  assert.equal(
    canonical,
    `{${JSON.stringify("B")}:3,${JSON.stringify("a")}:4,${JSON.stringify("\uFFFD")}:2,${JSON.stringify("\u{1F600}")}:1}`,
  );
});
