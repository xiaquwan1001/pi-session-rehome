import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixture } from "../lib/selftest-fixtures.mjs";
import { scanSessions, summarizeInventory, buildMismatchGroups } from "../lib/scan.mjs";
import {
  buildPlan,
  canonicalJson,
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
