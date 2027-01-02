/**
 * Hidden `selftest` command: dev/CI only.
 * Builds temp-dir fixtures via mkdtemp, never touches real ~/.pi/agent, never uses network.
 * `injectBad` is the D11 negative-control switch: it must make selftest fail (exit 1).
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeHeaderFileWithHashes,
  discoverHeader,
  rewriteHeaderLine,
  scanTopLevelKeys,
} from "./header.mjs";
import {
  applyMapping,
  parseCliMappings,
  parseMappingFile,
  MappingError,
  findMapping,
  validateMappings,
} from "./mapping.mjs";
import {
  encodeBucketName,
  isPathWithin,
  pathsEqual,
  resolvePath,
} from "./paths.mjs";
import { scanSessions, summarizeInventory, buildMismatchGroups } from "./scan.mjs";
import { buildPlan, computePlanChecksum, verifyPlanChecksum, planChecksumInput, canonicalJson } from "./plan.mjs";
import { buildDoctorReport } from "./doctor.mjs";
import { buildFixture } from "./selftest-fixtures.mjs";
import { snapshotTree, diffSnapshots } from "./snapshot.mjs";
import { runApply } from "./apply.mjs";
import { runVerify } from "./verify.mjs";
import { runRollback } from "./rollback.mjs";

export const SKIP = "SKIP";

function check(results, name, fn) {
  try {
    const outcome = fn();
    if (outcome && typeof outcome === "object" && outcome.status === SKIP) {
      results.push({ name, status: SKIP, detail: outcome.detail ?? "" });
      return;
    }
    if (outcome && typeof outcome === "object" && outcome.detail !== undefined) {
      results.push({ name, status: "PASS", detail: outcome.detail });
      return;
    }
    results.push({ name, status: "PASS", detail: outcome ?? "" });
  } catch (error) {
    results.push({ name, status: "FAIL", detail: error && error.message ? error.message : String(error) });
  }
}

export function selftestResultsOk(results) {
  return results.length > 0 && results.every((r) => r.status === "PASS");
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function runSelftest({ injectBad = false, injectSkip = false } = {}) {
  const results = [];
  const baseTmp = mkdtempSync(join(tmpdir(), "pi-session-rehome-selftest-"));
  try {
    check(results, "paths-bucket-encoding-golden", () => {
      assertEqual(encodeBucketName("/home/u/proj"), "--home-u-proj--", "basic");
      assertEqual(encodeBucketName("/home/u/a/b-c"), "--home-u-a-b-c--", "collision member 1");
      assertEqual(encodeBucketName("/home/u/a-b/c"), "--home-u-a-b-c--", "collision member 2 equal");
      assertEqual(encodeBucketName("/home/u/a-b"), "--home-u-a-b--", "plain dash");
      assertEqual(encodeBucketName("/"), "----", "root");
      assertEqual(encodeBucketName("/home/u/中文 空格"), "--home-u-中文 空格--", "non-ascii + space");
      assertEqual(encodeBucketName(resolvePath("~/proj", "/base", { homeDir: "/home/u" })), "--home-u-proj--", "tilde");
      return "encoding formula mirrors upstream";
    });

    check(results, "paths-prefix-boundary-and-normalization", () => {
      assert(isPathWithin("/home/u", "/home/u/proj"), "sub path inside");
      assert(isPathWithin("/home/u", "/home/u"), "self inside");
      assert(!isPathWithin("/home/u", "/home/u1001"), "sibling prefix not inside");
      assert(!isPathWithin("/home/u", "/home/u-agent-extras"), "hyphen sibling not inside");
      assert(isPathWithin(resolvePath("/home/u/a/../b"), "/home/u/b/c"), "dotdot normalized");
      assert(!pathsEqual(resolvePath("/home/u/"), "/home/u1001"), "trailing slash");
      assert(pathsEqual(resolvePath("/home/u/"), "/home/u"), "trailing slash equal");
      return "separator boundary respected";
    });

    check(results, "header-d1-fidelity-and-ambiguity", () => {
      const dir = join(baseTmp, "header-d1");
      mkdirSync(dir, { recursive: true });
      const rawHeader =
        `{"type":"session","version":3,"id":"x","timestamp":"t","big":12345678901234567890,` +
        `"escaped":"v\\u0041","trap":{"cwd":"nested"},"val":"say \\"cwd\\"","cwd":"/old/app"}`;
      const tail = `\n{"type":"message","id":"m1","text":"tail cwd /old/app"}\n`;
      const file = join(dir, "s.jsonl");
      writeFileSync(file, `${rawHeader}${tail}`);
      const disc = discoverHeader(file);
      assertEqual(disc.status, "header", "header status");
      const scan = scanTopLevelKeys(disc.rawLine);
      assert(scan && !scan.ambiguous, "no ambiguity");
      assertEqual(scan.fields.cwd.valueStart > 0, true, "cwd range found");
      assertEqual(scan.fields.parentSession.present, false, "no parentSession");
      const rewritten = rewriteHeaderLine(disc.rawLine, scan, { newCwd: "/new/app" });
      assert(rewritten.ok, "rewrite ok");
      const newLine = rewritten.buffer.toString("utf8");
      assert(newLine.includes(`"cwd":"/new/app"`), "cwd replaced");
      assert(newLine.includes("12345678901234567890"), "20-digit integer preserved");
      assert(newLine.includes(`"escaped":"v\\u0041"`), "escape preserved");
      assert(newLine.includes(`"trap":{"cwd":"nested"}`), "nested trap preserved");
      assert(newLine.includes(`"val":"say \\"cwd\\""`), "value string with cwd preserved");
      assert(newLine.startsWith(rawHeader.slice(0, scan.fields.cwd.valueStart - 1)), "prefix bytes preserved");
      // duplicates & escaped keys are ambiguous
      const dup = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"d","cwd":"/a","cwd":"/b"}`));
      assert(dup.ambiguous, "duplicate cwd ambiguous");
      const esc = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"e","\\u0063wd":"/a"}`));
      assert(esc.ambiguous, "escaped cwd key ambiguous");
      // CRLF + leading junk preserved
      const crlf = join(dir, "crlf.jsonl");
      writeFileSync(crlf, `\n{broken\n${rawHeader}\r\n{"type":"message"}\r\n`);
      const d2 = discoverHeader(crlf);
      assertEqual(d2.status, "header", "leading junk skipped");
      assertEqual(d2.lineStart > 0, true, "leading bytes offset");
      const scan2 = scanTopLevelKeys(d2.rawLine);
      const rw2 = rewriteHeaderLine(d2.rawLine, scan2, { newCwd: "/new/app" });
      assert(rw2.ok, "crlf rewrite ok");
      // empty + unparsable
      const empty = join(dir, "empty.jsonl");
      writeFileSync(empty, "");
      assertEqual(discoverHeader(empty).status, "empty-file", "empty");
      const bad = join(dir, "bad.jsonl");
      writeFileSync(bad, `{"type":"message","id":"m"}\n`);
      assertEqual(discoverHeader(bad).status, "unparsable-header", "non-session first entry");
      return "token scanner preserves all non-target bytes";
    });

    check(results, "mapping-validation-chain-and-overlap", () => {
      const m = parseCliMappings([{ from: "/home/u/old-app", to: "/home/u/new-app", mode: "exact" }]);
      assertEqual(m.length, 1, "single mapping");
      assertEqual(applyMapping(m[0], "/home/u/old-app"), "/home/u/new-app", "exact target");
      assertEqual(findMapping(m, "/home/u/old-app/sub"), null, "exact does not match sub");
      let chainErr = null;
      try {
        parseCliMappings([
          { from: "/a", to: "/b", mode: "subtree" },
          { from: "/b", to: "/c", mode: "subtree" },
        ]);
      } catch (error) {
        chainErr = error;
      }
      assert(chainErr instanceof MappingError && chainErr.exitCode === 3 && chainErr.conflictClass === "mapping-chain-ambiguous", "chain rejected exit 3");
      let overlapErr = null;
      try {
        parseCliMappings([
          { from: "/a", to: "/b", mode: "subtree" },
          { from: "/a/sub", to: "/c", mode: "exact" },
        ]);
      } catch (error) {
        overlapErr = error;
      }
      assert(overlapErr instanceof MappingError && overlapErr.exitCode === 3 && overlapErr.conflictClass === "overlapping-mappings", "overlap rejected exit 3");
      return "mapping chain/overlap rejected";
    });

    const fixture = buildFixture(join(baseTmp, "fixture"));
    const mappings = parseCliMappings([
      { from: fixture.oldApp, to: fixture.newApp, mode: "exact" },
      { from: fixture.fullApp, to: fixture.home, mode: "exact" },
    ]);
    const beforeSnapshot = snapshotTree(fixture.root);

    check(results, "scan-inventory-and-mismatch-groups", () => {
      const inv = scanSessions({ sessionsDir: fixture.sessionsDir, customSessionDir: fixture.customSessionDir });
      const summary = summarizeInventory(inv);
      assert(summary.buckets >= 5, "buckets scanned");
      assert(summary.companionDirs >= 2, "paired companions");
      assertEqual(summary.orphanCompanionDirs, 1, "orphan companion counted");
      assert(summary.transcripts >= 1, "transcripts counted");
      assert(summary.mismatchedSessions >= 1, "mismatch sessions");
      const groups = buildMismatchGroups(inv.sessions);
      assert(groups.some((g) => g.claimedCwd === fixture.stays && g.count >= 1), "mismatch grouped by claimed cwd");
      assertEqual(summary.strayFiles, 1, "stray reported");
      assertEqual(summary.customSessionDirFiles, 1, "custom session dir file reported");
      return `buckets=${summary.buckets} sessions=${summary.topLevelFiles}`;
    });

    check(results, "plan-parentrefs-companions-transcripts-already", () => {
      const inv = scanSessions({ sessionsDir: fixture.sessionsDir, customSessionDir: fixture.customSessionDir });
      const plan = buildPlan({
        inventory: inv,
        mappings,
        options: {
          agentDir: fixture.agentDir,
          env: {},
          homeDir: fixture.home,
          procDir: fixture.procDir,
          hubDir: fixture.hubDir,
          piWebDir: fixture.piWebDir,
          panSyncDir: fixture.panSyncDir,
          now: Date.now(),
        },
      });
      const byPath = new Map(plan.items.map((it) => [it.sourcePath, it]));
      const parentItem = byPath.get(fixture.files.parentPath);
      assert(parentItem && parentItem.status === "move", "parent moves");
      assert(parentItem.targetPath.startsWith(join(fixture.sessionsDir, fixture.newBucket)), "target bucket correct");
      assert(parentItem.hashes.plannedTargetSha256 !== parentItem.hashes.sourceSha256, "planned target differs from source");
      assert(typeof parentItem.hashes.nonHeaderSha256 === "string" && parentItem.hashes.nonHeaderSha256.length === 64, "nonHeader hash present");
      // nested sessions: transcript untouched, nested session present
      assertEqual(parentItem.nestedSessions.length, 1, "one nested session");
      assertEqual(parentItem.nestedSessions[0].isSessionHeader, true, "nested is session");
      assert(plan.summary.transcriptsUntouched >= 1, "transcript counted untouched");
      // parent refs
      assert(plan.parentRefs["parent-stays"] >= 1, "parent-stays");
      assert(plan.parentRefs["parent-dangling"] >= 1, "parent-dangling");
      assert(plan.parentRefs["parent-outside-root"] >= 1, "parent-outside-root");
      assert(plan.parentRefs["parent-moved"] >= 1, "parent-moved");
      const loses = plan.parentRefs.childrenLosingParent.map((c) => c.sessionPath);
      assert(loses.includes(fixture.files.childStaysPath), "child losing parent listed");
      // invalid/conflict classes
      assertEqual(byPath.get(fixture.files.dupKeyPath).status, "conflict-header-key-ambiguous", "dup key conflict");
      assertEqual(byPath.get(fixture.files.escapedKeyPath).status, "conflict-header-key-ambiguous", "escaped key conflict");
      assertEqual(byPath.get(fixture.files.missingCwdPath).status, "conflict-missing-header-cwd", "missing cwd");
      assertEqual(byPath.get(fixture.files.emptyPath).status, "empty-file", "empty file");
      assertEqual(byPath.get(fixture.files.badHeaderPath).status, "skip-unparsed", "bad header");
      // already-migrated rerun + parent rewrite via moveMap
      const already = byPath.get(fixture.files.alreadyTargetPath);
      assert(already && already.status === "already-migrated", "already migrated");
      assertEqual(already.moveMapSource, "scanned-target", "reverse-inferred source");
      const child = byPath.get(fixture.files.alreadyChildPath);
      assertEqual(child.parentRef, "parent-moved", "child parent rewritten from scanned-target moveMap");
      assertEqual(child.header.parentSession.to, fixture.files.alreadyTargetPath, "parent target rewritten");
      // orphan companion + artifacts
      assert(plan.conflicts.some((c) => c.class === "orphan-companion-dir"), "orphan companion reported");
      assert(plan.conflicts.some((c) => c.class === "artifact-partial"), "partial artifact reported");
      assert(plan.summary.artifactsDirs >= 1, "full bucket artifacts counted");
      // dry-run zero writes
      const afterSnapshot = snapshotTree(fixture.root);
      const diffs = diffSnapshots(beforeSnapshot, afterSnapshot);
      assertEqual(diffs.length, 0, `zero writes in scan/plan (${diffs.join(",")})`);
      if (injectBad) {
        // D11 negative control: deliberately wrong expectation must turn selftest red.
        assertEqual(parentItem.status, "already-migrated", "injected bad expectation");
      }
      return `items=${plan.items.length} conflicts=${plan.conflicts.length}`;
    });

    check(results, "plan-nested-cwd-r3-root-mapping", () => {
      const rootMappings = parseCliMappings([{ from: fixture.rootOld, to: fixture.rootNew, mode: "subtree" }]);
      const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
      const plan = buildPlan({
        inventory: inv,
        mappings: rootMappings,
        options: { agentDir: fixture.agentDir, env: {}, homeDir: fixture.home, procDir: join(baseTmp, "no-proc"), hubDir: join(baseTmp, "no-hub"), piWebDir: join(baseTmp, "no-web"), panSyncDir: join(baseTmp, "no-pan") },
      });
      const parentItem = plan.items.find((it) => it.sourcePath === fixture.files.parentPath);
      const nested = parentItem.nestedSessions.find((n) => n.sessionId === "nested-sess-1");
      assert(nested, "nested session present");
      assertEqual(nested.cwd.from, `${fixture.oldApp}/.pi/agent`, "nested cwd from");
      assertEqual(nested.cwd.to, `${fixture.rootNew}/old-app/.pi/agent`, "nested cwd mapped by itself, not copied from parent");
      assertEqual(nested.parentRef, "parent-moved", "nested parent moved");
      return "nested cwd independent mapping";
    });

    check(results, "plan-liveness-panel-readonly", () => {
      const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
      const plan = buildPlan({
        inventory: inv,
        mappings,
        options: {
          agentDir: fixture.agentDir,
          env: {},
          homeDir: fixture.home,
          procDir: fixture.procDir,
          hubDir: fixture.hubDir,
          piWebDir: fixture.piWebDir,
          panSyncDir: fixture.panSyncDir,
          now: Date.now(),
        },
      });
      const classes = new Set(plan.liveness.live.map((l) => l.class));
      assert(classes.has("proc-cwd-cmdline"), "proc scan hit");
      assert(classes.has("active-owner-or-claim"), "owner/claim hit");
      assert(classes.has("live-presence"), "presence hit");
      assert(classes.has("live-auto"), "state/auto hit");
      assert(classes.has("hub-boot-cwd"), "hub boot hit");
      assert(classes.has("pi-web-sessiond"), "sessiond hit");
      assert(classes.has("pan-sync-lock"), "pan-sync lock hit");
      assert(classes.has("recently-modified"), "freshness hit");
      assert(plan.liveness.blindSpots.some((b) => b.includes("--no-extensions")), "blind spot declared");
      assert(plan.liveness.blindSpots.some((b) => b.includes("non-local")), "network blind spot declared");
      assert(plan.liveness.coverage.includes("proc"), "coverage string");
      assert(!plan.liveness.live.some((l) => String(l.detail).includes(String(fixture.deadPid))), "dead pid ignored");
      const owners = plan.liveness.live.filter((l) => l.class === "active-owner-or-claim");
      for (const role of ["viewer", "follower"]) {
        assert(!owners.some((l) => l.role === role), role + " is not a writer");
        assert(plan.liveness.advisories.some((a) => a.class === "integrity-reader" && a.role === role), role + " advisory");
      }
      assert(!owners.some((l) => String(l.detail).includes("lock-steals.log") || String(l.detail).includes(".lock")), "lock dir and lock-steals.log skipped");
      const autoAreas = new Set(plan.liveness.live.filter((l) => l.class === "live-auto").map((l) => l.area));
      for (const area of ["session", "timers", "bg", "waiting"]) assert(autoAreas.has(area), `state/auto area ${area} scanned`);
      assert(plan.liveness.roots.mailbox.path === fixture.mailboxDir && plan.liveness.roots.mailbox.source === "default", "mailbox default root from fake HOME");
      assert(plan.liveness.advisories.some((a) => a.class === "auto-next-marker-orphan"), "next marker orphan advisory");
      return `live=${plan.liveness.live.length}`;
    });

    check(results, "plan-checksum-stability-and-sensitivity", () => {
      const inv = scanSessions({ sessionsDir: fixture.sessionsDir });
      const opts = {
        agentDir: fixture.agentDir,
        env: {},
        homeDir: fixture.home,
        procDir: join(baseTmp, "no-proc"),
        hubDir: join(baseTmp, "no-hub"),
        piWebDir: join(baseTmp, "no-web"),
        panSyncDir: join(baseTmp, "no-pan"),
      };
      const p1 = buildPlan({ inventory: inv, mappings, options: opts });
      const p2 = buildPlan({ inventory: inv, mappings, options: opts });
      assertEqual(p1.planChecksum, p2.planChecksum, "same input => same checksum");
      const p3 = { ...p1, generatedAt: "1999-01-01T00:00:00.000Z", warnings: ["x"], summary: { sessions: 999 } };
      assertEqual(computePlanChecksum(p3), p1.planChecksum, "generatedAt/summary ignored");
      assert(verifyPlanChecksum(p1), "checksum verifies");
      const tampered = JSON.parse(JSON.stringify(p1));
      tampered.items[0].hashes.sourceSha256 = "deadbeef";
      assert(!verifyPlanChecksum(tampered), "tampered hash detected");
      assert(computePlanChecksum(tampered) !== p1.planChecksum, "tampered hash changes checksum");
      const mtimeTampered = JSON.parse(JSON.stringify(p1));
      mtimeTampered.items[0].sourceMtimeMs = (mtimeTampered.items[0].sourceMtimeMs ?? 0) + 1;
      assert(computePlanChecksum(mtimeTampered) !== p1.planChecksum, "sourceMtimeMs included in checksum");
      const input = planChecksumInput(p1);
      assert(input.items.every((it) => "sourceSize" in it && "sourceMtimeMs" in it), "checksum input has drift basis");
      assert(canonicalJson({ b: 1, a: 2 }) === '{"a":2,"b":1}', "canonical key order");
      return p1.planChecksum.slice(0, 19);
    });

    check(results, "doctor-report-readonly", () => {
      const report = buildDoctorReport({
        agentDir: fixture.agentDir,
        sessionsDir: fixture.sessionsDir,
        stateDir: join(fixture.agentDir, "state"),
        pathsInfo: { agentDirSource: "--agent-dir", sessionsDirSource: "--sessions-dir", stateDirSource: "--state-dir" },
        options: { env: {}, homeDir: fixture.home, procDir: join(baseTmp, "no-proc"), hubDir: join(baseTmp, "no-hub"), piWebDir: join(baseTmp, "no-web"), panSyncDir: join(baseTmp, "no-pan") },
      });
      assertEqual(report.schema, "pi-session-rehome.doctor/v1", "doctor schema");
      assertEqual(report.paths.mailbox.path, fixture.mailboxDir, "doctor mailbox root follows default HOME rule");
      assertEqual(report.paths.mailbox.source, "default", "doctor mailbox source recorded");
      assertEqual(report.paths.autoState.path, fixture.autoStateDir, "doctor autoState root recorded");
      assert(report.integrityPolicy.advisory.includes("viewer"), "doctor lists non-writers");
      assertEqual(report.autoState.inventory.nextMarkers.length, 1, "doctor lists next markers");
      assertEqual(report.autoState.inventory.bootConsumed.dirs, 1, "boot-consumed dirs counted");
      assertEqual(report.autoState.inventory.bootDone.files, 1, "boot-done counted as files");
      assertEqual(report.autoState.inventory.timersBad, 1, "timers/*.json.bad counted separately");
      assertEqual(report.autoState.inventory.waitingBySession, 1, "waiting/by-session counted");
      assertEqual(report.autoState.inventory.heartbeat.files, 1, "heartbeat inventory counted");
      assert(report.encodingBaseline.includes("3c8a2cc"), "encoding baseline recorded");
      assertEqual(report.tx.unfinished.length, 1, "unfinished tx listed");
      assert(report.liveness.blindSpots.some((b) => b.includes("process-scan-unavailable")), "no /proc blind spot");
      return "doctor panel read-only";
    });

    check(results, "apply-verify-rollback-e2e-clean-and-dry-run", () => {
      const root = join(baseTmp, "e2e");
      const agentDir = join(root, "agent");
      const sessionsDir = join(agentDir, "sessions");
      const stateDir = join(root, "state");
      const oldCwd = join(root, "old-app");
      const newCwd = join(root, "new-app");
      const oldBucket = encodeBucketName(oldCwd);
      const newBucket = encodeBucketName(newCwd);
      const fileName = "2026-01-01T00-00-00-000Z_selftest-e2e.jsonl";
      const sourcePath = join(sessionsDir, oldBucket, fileName);
      mkdirSync(join(sessionsDir, oldBucket), { recursive: true });
      const rawHeader =
        `{"type":"session","version":3,"id":"selftest-e2e","timestamp":"t",` +
        `"big":12345678901234567890,"escaped":"v\\u0041","cwd":"${oldCwd}"}`;
      const originalBytes = Buffer.from(
        `\n{leading broken\n${rawHeader}\r\n{"type":"message","id":"m1","content":"old ${oldCwd}"}`,
        "utf8",
      );
      writeFileSync(sourcePath, originalBytes);
      const companionDir = join(sessionsDir, oldBucket, "2026-01-01T00-00-00-000Z_selftest-e2e");
      const nestedPath = join(companionDir, "run-0", "session.jsonl");
      mkdirSync(join(companionDir, "run-0"), { recursive: true });
      writeFileSync(
        nestedPath,
        `${JSON.stringify({ type: "session", version: 3, id: "nested-e2e", cwd: oldCwd, parentSession: sourcePath })}\n{"type":"message"}\n`,
      );
      const transcriptPath = join(companionDir, "run-0", "t.jsonl");
      writeFileSync(transcriptPath, `{"version":1,"recordType":"message"}\n`);
      const fixedMtime = new Date("2020-01-02T03:04:05.000Z");
      const fixedMs = Math.round(fixedMtime.getTime());
      for (const p of [sourcePath, nestedPath, transcriptPath]) utimesSync(p, fixedMtime, fixedMtime);
      const mappings = parseCliMappings([{ from: oldCwd, to: newCwd, mode: "exact" }]);
      const paths = { agentDir, sessionsDir, stateDir, customSessionDir: null };
      const liveOptions = {
        env: {},
        homeDir: join(root, "fake-home"),
        procDir: join(root, "no-proc"),
        hubDir: join(root, "no-hub"),
        piWebDir: join(root, "no-web"),
        panSyncDir: join(root, "no-pan"),
      };
      const beforeDry = snapshotTree(root);
      const dry = runApply({
        options: { dryRun: true, yes: false, mode: "move", backup: "header" },
        paths,
        liveOptions,
        mappings,
      });
      assertEqual(dry.exitCode, 0, "dry-run exit");
      assertEqual(dry.result.dryRun, true, "dry-run flag");
      assertEqual(diffSnapshots(beforeDry, snapshotTree(root)).length, 0, "dry-run zero writes");

      const applied = runApply({
        options: { yes: true, ignoreFresh: true, mode: "move", backup: "header" },
        paths,
        liveOptions,
        mappings,
      });
      assertEqual(applied.exitCode, 0, "apply exit");
      const txid = applied.result.txid;
      assert(Boolean(txid), "txid present");
      const targetPath = join(sessionsDir, newBucket, fileName);
      assertEqual(existsSync(targetPath), true, "target created");
      assertEqual(existsSync(sourcePath), false, "source removed");
      assertEqual(Math.round(statSync(targetPath).mtimeMs), fixedMs, "apply preserves top source mtime");
      const targetCompanionDir = join(sessionsDir, newBucket, "2026-01-01T00-00-00-000Z_selftest-e2e");
      assertEqual(
        Math.round(statSync(join(targetCompanionDir, "run-0", "session.jsonl")).mtimeMs),
        fixedMs,
        "apply preserves nested source mtime",
      );
      assertEqual(
        Math.round(statSync(join(targetCompanionDir, "run-0", "t.jsonl")).mtimeMs),
        fixedMs,
        "apply preserves companion file mtime",
      );
      const targetText = readFileSync(targetPath, "utf8");
      assert(targetText.includes("12345678901234567890"), "big int preserved");
      assert(targetText.includes(`"escaped":"v\\u0041"`), "escape preserved");
      assert(targetText.includes(`"cwd":"${newCwd}"`), "cwd rewritten");

      const verified = runVerify({ paths, txid });
      assertEqual(verified.exitCode, 0, `verify exit (${JSON.stringify(verified.result.failures)})`);
      assertEqual(verified.result.failures.length, 0, "V1-V6 clean");

      const rolled = runRollback({ paths, options: { tx: txid, rollbackPolicy: "refuse" } });
      assertEqual(rolled.exitCode, 0, "rollback exit");
      assertEqual(rolled.result.status, "rolled-back", "rollback status");
      assertEqual(readFileSync(sourcePath).equals(originalBytes), true, "rollback restores exact bytes");
      assertEqual(existsSync(targetPath), false, "target removed after rollback");
      assertEqual(existsSync(nestedPath), true, "companion nested restored");
      assertEqual(Math.round(statSync(sourcePath).mtimeMs), fixedMs, "rollback restores top source mtime");
      assertEqual(Math.round(statSync(nestedPath).mtimeMs), fixedMs, "rollback restores nested source mtime");
      assertEqual(Math.round(statSync(transcriptPath).mtimeMs), fixedMs, "rollback restores companion file mtime");
      return `tx=${txid}`;
    });

    check(results, "empty-fixture-is-skipped-not-passed", () => {
      const emptyRoot = join(baseTmp, "empty-fixture");
      const emptySessions = join(emptyRoot, "sessions");
      mkdirSync(emptySessions, { recursive: true });
      const inv = scanSessions({ sessionsDir: emptySessions });
      const plan = buildPlan({
        inventory: inv,
        mappings: parseCliMappings([{ from: "/home/u/old-app", to: "/home/u/new-app", mode: "exact" }]),
        options: { agentDir: join(emptyRoot, "agent"), env: {}, homeDir: join(emptyRoot, "fake-home"), procDir: join(baseTmp, "no-proc"), hubDir: join(baseTmp, "no-hub"), piWebDir: join(baseTmp, "no-web"), panSyncDir: join(baseTmp, "no-pan") },
      });
      const verdict = plan.items.length === 0 ? SKIP : "PASS";
      assertEqual(verdict, SKIP, "empty fixture must be classified as SKIP, never PASS");
      if (injectSkip) {
        return { status: SKIP, detail: "injected empty fixture" };
      }
      // Prove the harness propagates SKIP and does not count it as green.
      const synthetic = [];
      check(synthetic, "synthetic-empty-fixture", () => ({ status: SKIP, detail: "synthetic empty fixture" }));
      assertEqual(synthetic[0].status, SKIP, "SKIP status propagated");
      assertEqual(selftestResultsOk(synthetic), false, "SKIP must not count as green");
      return "empty fixture => SKIP; SKIP is not counted as green";
    });

    check(results, "fixture-immutability-snapshot", () => {
      const after = snapshotTree(fixture.root);
      const diffs = diffSnapshots(beforeSnapshot, after);
      assertEqual(diffs.length, 0, `fixture tree unchanged (${diffs.join(",")})`);
      return "sha256+mtime identical before/after";
    });

    const ok = selftestResultsOk(results);
    return { ok, results };
  } finally {
    try {
      rmSync(baseTmp, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}
