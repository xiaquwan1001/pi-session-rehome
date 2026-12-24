/**
 * Deterministic temp-dir fixture factory for selftest and tests.
 * Never reads or writes the real ~/.pi/agent: every path is derived from `root`.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { encodeBucketName } from "./paths.mjs";

function write(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

function headerLine(obj) {
  return JSON.stringify(obj);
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

export const FIXTURE_CWDS = {
  oldApp: "/home/u/old-app",
  newApp: "/home/u/new-app",
  stays: "/home/u/other-stays",
  fullApp: "/home/u/full-app",
  rootOld: "/home/u",
  rootNew: "/home/v",
};

export function buildFixture(root, options = {}) {
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const { oldApp, newApp, stays, fullApp } = FIXTURE_CWDS;

  const oldBucket = encodeBucketName(oldApp);
  const newBucket = encodeBucketName(newApp);
  const staysBucket = encodeBucketName(stays);
  const fullBucket = encodeBucketName(fullApp);
  const mismatchBucket = "--home-u-mismatch--";

  const files = {};

  // ---- primary parent session in old-app bucket ----
  const parentFileName = "2026-01-01T00-00-00-000Z_sess-parent.jsonl";
  const parentPath = join(sessionsDir, oldBucket, parentFileName);
  const parentHeader =
    `{"type":"session","version":3,"id":"sess-parent","timestamp":"2026-01-01T00:00:00.000Z",` +
    `"cwd":"${oldApp}","bigNumber":12345678901234567890,"escaped":"esc\\u0041",` +
    `"nestedTrap":{"cwd":"trap","parentSession":"trap"},"unknownField":{"keep":true,"emoji":"😀 中文"},"note":"value with \\"cwd\\" inside"}`;
  const parentBody =
    `{"type":"message","id":"m1","message":{"role":"user","content":"old path ${oldApp} in text","sections":{"cwd":"${oldApp}"}},"toolResult":"{\\"cwd\\":\\"${oldApp}\\"}"}\n` +
    `{"type":"custom","customType":"demo","data":{"details":{"cwd":"${oldApp}"}}}\n`;
  write(parentPath, `${parentHeader}\n${parentBody}`);
  files.parentPath = parentPath;
  files.parentFileName = parentFileName;

  // paired companion dir with nested session + transcript + non-jsonl
  const companionDir = join(sessionsDir, oldBucket, "2026-01-01T00-00-00-000Z_sess-parent");
  const nestedSessionPath = join(companionDir, "run-0", "session.jsonl");
  const nestedHeader = headerLine({
    type: "session",
    version: 3,
    id: "nested-sess-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: `${oldApp}/.pi/agent`,
    parentSession: parentPath,
  });
  write(nestedSessionPath, `${nestedHeader}\n{"type":"message","id":"nm1","message":{"role":"user","content":"nested"}}\n`);
  const transcriptPath = join(companionDir, "run-0", "subagent-artifacts", "run-0_worker_transcript.jsonl");
  write(transcriptPath, `{"version":1,"recordType":"message","text":"cwd ${oldApp}"}\n{"version":1,"recordType":"message","text":"second"}\n`);
  write(join(companionDir, "run-0", "output.md"), "# output\n");
  files.companionDir = companionDir;
  files.nestedSessionPath = nestedSessionPath;
  files.transcriptPath = transcriptPath;

  // header fidelity variants in old bucket
  const noNewlinePath = join(sessionsDir, oldBucket, "2026-01-01T00-00-01-000Z_sess-no-newline.jsonl");
  write(
    noNewlinePath,
    headerLine({ type: "session", version: 3, id: "sess-no-newline", timestamp: "t", cwd: oldApp }) +
      `\n{"type":"message","id":"n1","message":{"role":"user","content":"no trailing newline"}}`,
  );
  files.noNewlinePath = noNewlinePath;

  const crlfPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-02-000Z_sess-crlf.jsonl");
  write(
    crlfPath,
    headerLine({ type: "session", version: 3, id: "sess-crlf", timestamp: "t", cwd: oldApp }) +
      '\r\n{"type":"message","id":"c1","message":{"role":"user","content":"crlf"}}\r\n',
  );
  files.crlfPath = crlfPath;

  const leadingGarbagePath = join(sessionsDir, oldBucket, "2026-01-01T00-00-03-000Z_sess-leading.jsonl");
  write(
    leadingGarbagePath,
    `\n{this is not json\n` +
      headerLine({ type: "session", version: 3, id: "sess-leading", timestamp: "t", cwd: oldApp }) +
      `\n{"type":"message","id":"l1","message":{"role":"user","content":"leading garbage"}}\n`,
  );
  files.leadingGarbagePath = leadingGarbagePath;

  const dupKeyPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-04-000Z_sess-dup-key.jsonl");
  write(
    dupKeyPath,
    `{"type":"session","version":3,"id":"sess-dup-key","timestamp":"t","cwd":"${oldApp}","cwd":"/home/u/other"}\n{"type":"message","id":"d1"}\n`,
  );
  files.dupKeyPath = dupKeyPath;

  const escapedKeyPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-05-000Z_sess-escaped-key.jsonl");
  write(
    escapedKeyPath,
    `{"type":"session","version":3,"id":"sess-escaped-key","timestamp":"t","\\u0063wd":"${oldApp}"}\n{"type":"message","id":"e1"}\n`,
  );
  files.escapedKeyPath = escapedKeyPath;

  const missingCwdPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-06-000Z_sess-missing-cwd.jsonl");
  write(missingCwdPath, `{"type":"session","version":3,"id":"sess-missing-cwd","timestamp":"t"}\n{"type":"message","id":"mc1"}\n`);
  files.missingCwdPath = missingCwdPath;

  const emptyPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-07-000Z_sess-empty.jsonl");
  write(emptyPath, "");
  files.emptyPath = emptyPath;

  const badHeaderPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-08-000Z_sess-bad-header.jsonl");
  write(badHeaderPath, `{"type":"message","id":"bh1","message":{"role":"user","content":"not a session header"}}\n`);
  files.badHeaderPath = badHeaderPath;

  const oldVersionPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-09-000Z_sess-oldversion.jsonl");
  write(
    oldVersionPath,
    `${headerLine({ type: "session", version: 2, id: "sess-oldversion", timestamp: "t", cwd: oldApp })}\n{"type":"message","id":"ov1"}\n`,
  );
  files.oldVersionPath = oldVersionPath;

  // parent ref states (top-level)
  const staysActualPath = join(sessionsDir, staysBucket, "2026-01-01T00-00-10-000Z_sess-stays-actual.jsonl");
  write(
    staysActualPath,
    `${headerLine({ type: "session", version: 3, id: "sess-stays-actual", timestamp: "t", cwd: stays })}\n{"type":"message","id":"sa1"}\n`,
  );
  files.staysActualPath = staysActualPath;

  const parentStaysPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-11-000Z_sess-parent-stays.jsonl");
  write(
    parentStaysPath,
    `${headerLine({ type: "session", version: 3, id: "sess-parent-stays", timestamp: "t", cwd: oldApp, parentSession: staysActualPath })}\n{"type":"message","id":"ps1"}\n`,
  );
  files.parentStaysPath = parentStaysPath;

  const parentDanglingPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-12-000Z_sess-parent-dangling.jsonl");
  write(
    parentDanglingPath,
    `${headerLine({ type: "session", version: 3, id: "sess-parent-dangling", timestamp: "t", cwd: oldApp, parentSession: join(sessionsDir, oldBucket, "gone-missing-parent.jsonl") })}\n{"type":"message","id":"pd1"}\n`,
  );
  files.parentDanglingPath = parentDanglingPath;

  const parentOutsidePath = join(sessionsDir, oldBucket, "2026-01-01T00-00-13-000Z_sess-parent-outside.jsonl");
  write(
    parentOutsidePath,
    `${headerLine({ type: "session", version: 3, id: "sess-parent-outside", timestamp: "t", cwd: oldApp, parentSession: "/opt/outside/sessions/--x--/other.jsonl" })}\n{"type":"message","id":"po1"}\n`,
  );
  files.parentOutsidePath = parentOutsidePath;

  // orphan companion dir
  write(join(sessionsDir, oldBucket, "orphan-stem", "keep.txt"), "orphan companion\n");
  files.orphanCompanionPath = join(sessionsDir, oldBucket, "orphan-stem");

  // bucket-level artifacts under old bucket (partial migration expected)
  write(join(sessionsDir, oldBucket, "subagent-artifacts", "run-0_worker_meta.json"), `{"parentSessionId":"sess-parent"}\n`);
  write(join(sessionsDir, oldBucket, "subagent-artifacts", "run-0_worker_output.md"), "# worker\n");

  // child stays while parent moves (R2): in stays bucket pointing to old parent
  const childStaysPath = join(sessionsDir, staysBucket, "2026-01-01T00-00-14-000Z_sess-stays-child.jsonl");
  write(
    childStaysPath,
    `${headerLine({ type: "session", version: 3, id: "sess-stays-child", timestamp: "t", cwd: stays, parentSession: parentPath })}\n{"type":"message","id":"sc1"}\n`,
  );
  files.childStaysPath = childStaysPath;

  // already-migrated rerun: target bucket has session, source missing; child in old bucket points to old source path
  const alreadyFileName = "2026-01-01T00-00-15-000Z_sess-already.jsonl";
  const alreadyTargetPath = join(sessionsDir, newBucket, alreadyFileName);
  write(
    alreadyTargetPath,
    `${headerLine({ type: "session", version: 3, id: "sess-already", timestamp: "t", cwd: newApp })}\n{"type":"message","id":"al1","message":{"role":"user","content":"already migrated"}}\n`,
  );
  files.alreadyTargetPath = alreadyTargetPath;
  const alreadyExpectedOldPath = join(sessionsDir, oldBucket, alreadyFileName);
  const alreadyChildPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-16-000Z_sess-already-child.jsonl");
  write(
    alreadyChildPath,
    `${headerLine({ type: "session", version: 3, id: "sess-already-child", timestamp: "t", cwd: oldApp, parentSession: alreadyExpectedOldPath })}\n{"type":"message","id":"ac1"}\n`,
  );
  files.alreadyChildPath = alreadyChildPath;
  files.alreadyExpectedOldPath = alreadyExpectedOldPath;

  // full-migration bucket with artifacts + companion
  const fullSessionFileName = "2026-01-01T00-00-17-000Z_sess-full.jsonl";
  const fullSessionPath = join(sessionsDir, fullBucket, fullSessionFileName);
  write(
    fullSessionPath,
    `${headerLine({ type: "session", version: 3, id: "sess-full", timestamp: "t", cwd: fullApp })}\n{"type":"message","id":"f1"}\n`,
  );
  files.fullSessionPath = fullSessionPath;
  const fullCompanion = join(sessionsDir, fullBucket, "2026-01-01T00-00-17-000Z_sess-full");
  write(
    join(fullCompanion, "run-0", "session.jsonl"),
    `${headerLine({ type: "session", version: 3, id: "nested-full", timestamp: "t", cwd: fullApp, parentSession: fullSessionPath })}\n{"type":"message","id":"nf1"}\n`,
  );
  write(join(fullCompanion, "run-0", "subagent-artifacts", "t.jsonl"), `{"version":1,"recordType":"message"}\n`);
  write(join(sessionsDir, fullBucket, "subagent-artifacts", "run-0_worker_meta.json"), `{"parentSessionId":"sess-full"}\n`);
  files.fullBucket = fullBucket;
  files.fullSessionPath = fullSessionPath;

  // mismatch bucket (bucket name doesn't match header cwd)
  const mismatchSessionPath = join(sessionsDir, mismatchBucket, "2026-01-01T00-00-18-000Z_sess-mismatch.jsonl");
  write(
    mismatchSessionPath,
    `${headerLine({ type: "session", version: 3, id: "sess-mismatch", timestamp: "t", cwd: stays })}\n{"type":"message","id":"mm1"}\n`,
  );
  files.mismatchSessionPath = mismatchSessionPath;

  // stray root .jsonl
  const strayPath = join(sessionsDir, "stray.jsonl");
  write(strayPath, `${headerLine({ type: "session", version: 3, id: "sess-stray", timestamp: "t", cwd: oldApp })}\n{"type":"message","id":"st1"}\n`);
  files.strayPath = strayPath;

  // custom session dir fixture
  const customSessionDir = join(root, "custom-sessions");
  const customSessionPath = join(customSessionDir, "sess-custom.jsonl");
  write(customSessionPath, `${headerLine({ type: "session", version: 3, id: "sess-custom", timestamp: "t", cwd: oldApp })}\n`);
  files.customSessionPath = customSessionPath;

  // runtime pointer / liveness fixtures under temp agentDir / fake HOME (F1/F2/F4 real layout)
  const alivePid = process.pid;
  const deadPid = findDeadPid();
  const key = "a".repeat(32);
  const deadKey = "b".repeat(32);
  const viewerKey = "c".repeat(32);
  write(
    join(agentDir, "session-integrity", "owners", `${key}.owner.json`),
    JSON.stringify({ pid: alivePid, sessionFile: parentPath, sessionId: "sess-parent", cwd: oldApp, mode: "owner" }),
  );
  write(
    join(agentDir, "session-integrity", "owners", `${deadKey}.owner.json`),
    JSON.stringify({ pid: deadPid, sessionFile: parentPath, sessionId: "sess-parent", cwd: oldApp, mode: "owner" }),
  );
  // viewer pointer is conservatively blocking (F4); real owners/<key>.lock/ dir and lock-steals.log are skipped
  write(
    join(agentDir, "session-integrity", "owners", `${viewerKey}.owner.json`),
    JSON.stringify({ pid: alivePid, sessionFile: parentPath, sessionId: "sess-parent", cwd: oldApp, mode: "viewer" }),
  );
  write(
    join(agentDir, "session-integrity", "owners", `${key}.lock`, "holder.json"),
    JSON.stringify({ pid: alivePid, sessionFile: parentPath, sessionId: "sess-parent", cwd: oldApp, mode: "owner" }),
  );
  write(
    join(agentDir, "session-integrity", "owners", "lock-steals.log"),
    `stole ${key}.lock pid=${alivePid} sessionFile=${parentPath}\n`,
  );
  // real claim names: <key>-<pid>[-instance].json
  write(
    join(agentDir, "session-integrity", "claims", `${key}-${alivePid}.json`),
    JSON.stringify({ pid: alivePid, sessionFile: parentPath, sessionId: "sess-parent", cwd: oldApp, mode: "session" }),
  );
  write(
    join(agentDir, "session-integrity", "claims", `${key}-${alivePid}-follower.json`),
    JSON.stringify({ pid: alivePid, sessionFile: parentPath, sessionId: "sess-parent", cwd: oldApp, mode: "follower" }),
  );
  // mailbox root follows HOME by default (not --agent-dir)
  write(
    join(home, ".pi", "agent", "mailbox", "presence", `${alivePid}.json`),
    JSON.stringify({ pid: alivePid, sessionFile: null, sessionId: "sess-parent", cwd: oldApp }),
  );
  write(
    join(agentDir, "state", "auto", `session-${alivePid}.json`),
    JSON.stringify({ pid: alivePid, cwd: oldApp, sessionId: "sess-parent" }),
  );
  // real v2 envelopes: timers/bg carry entries[] with per-entry cwd/sessionId;
  // waiting/<pid>.json carries contractVersion 3 + envelope sessionId.
  write(
    join(agentDir, "state", "auto", "timers", `${alivePid}.json`),
    JSON.stringify({
      v: 2,
      pid: alivePid,
      procStart: null,
      entries: [
        {
          id: "timer-1",
          dueAt: 1767225600000,
          note: "selftest timer",
          createdAt: "2026-01-01T00:00:00.000Z",
          cwd: oldApp,
          sessionId: "sess-parent",
          origin: "session",
        },
      ],
    }),
  );
  write(
    join(agentDir, "state", "auto", "bg", `${alivePid}.json`),
    JSON.stringify({
      v: 2,
      pid: alivePid,
      procStart: null,
      entries: [
        {
          id: "bg-1",
          pid: alivePid,
          command: "echo hi",
          cwd: oldApp,
          log: join(agentDir, "state", "auto", "bg", `${alivePid}.out.log`),
          rcFile: join(agentDir, "state", "auto", "bg", `${alivePid}.rc`),
          startedAt: "2026-01-01T00:00:00.000Z",
          sessionId: "sess-parent",
          origin: "session",
        },
      ],
    }),
  );
  write(
    join(agentDir, "state", "auto", "waiting", `${alivePid}.json`),
    JSON.stringify({
      contractVersion: 3,
      pid: alivePid,
      procStart: null,
      sessionId: "sess-parent",
      entries: [{ source: "mailbox", ref: "selftest-ref", since: "2026-01-01T00:00:00.000Z", deadline: null }],
    }),
  );
  // dead timer envelope must not block
  write(
    join(agentDir, "state", "auto", "timers", `${deadPid}.json`),
    JSON.stringify({
      v: 2,
      pid: deadPid,
      procStart: null,
      entries: [{ id: "dead-timer", dueAt: 1767225600000, note: "dead", createdAt: "t", cwd: oldApp, sessionId: "sess-parent" }],
    }),
  );
  // audit.log / boot-* / waiting-by-session / heartbeat / timer .bad are inventory-only;
  // next marker is cwd-hash keyed orphan advisory (non-blocking)
  write(join(agentDir, "state", "auto", "audit.log"), `{"kind":"noop","pid":${alivePid},"cwd":"${oldApp}"}\n`);
  mkdirSync(join(agentDir, "state", "auto", "boot-consumed", "home-u-old-app-abc"), { recursive: true });
  write(
    join(agentDir, "state", "auto", "boot-done", "sess-parent-def.json"),
    JSON.stringify({ version: 1, at: "2026-01-01T00:00:00.000Z", cwd: oldApp, sessionId: "sess-parent" }),
  );
  write(
    join(agentDir, "state", "auto", "waiting", "by-session", "sess-parent.json"),
    JSON.stringify({
      contractVersion: 3,
      sessionId: "sess-parent",
      entries: [{ source: "mailbox", ref: "offline-ref", since: "2026-01-01T00:00:00.000Z", deadline: null }],
    }),
  );
  write(
    join(agentDir, "state", "auto", "timers", `${alivePid}.json.bad`),
    "{not-json",
  );
  write(join(agentDir, "state", "auto", "heartbeat", `${alivePid}.json`), JSON.stringify({ pid: alivePid }));
  const nextTag = "0c013f8b"; // sha256("/home/u/old-app").slice(0,8)
  write(
    join(agentDir, "state", "auto", "next", `${nextTag}.json`),
    JSON.stringify({ version: 1, pid: deadPid, sessionId: "sess-parent", cwd: oldApp, next: "continue" }),
  );
  write(join(agentDir, "state", "tx", "tx-unfinished", "journal.jsonl"), `{"event":"begin"}\n`);

  const hubDir = join(root, "hub");
  write(join(hubDir, "boot-sessions.json"), JSON.stringify({ sessions: [{ cwd: oldApp, every: "*/30 * * * *" }] }));
  const piWebDir = join(root, "pi-web");
  write(join(piWebDir, "sessiond-owner.json"), JSON.stringify({ pid: alivePid }));
  const panSyncDir = join(root, "pan-sync");
  write(join(panSyncDir, "pan-sync.lock"), "");

  // fake /proc fixture
  const procDir = join(root, "proc");
  const fakePid = "424242";
  mkdirSync(join(procDir, fakePid), { recursive: true });
  symlinkSync(join(sessionsDir, oldBucket), join(procDir, fakePid, "cwd"));
  writeFileSync(join(procDir, fakePid, "cmdline"), `node\0pi\0--session\0sess-parent\0`);

  return {
    root,
    agentDir,
    sessionsDir,
    home,
    customSessionDir,
    hubDir,
    piWebDir,
    panSyncDir,
    procDir,
    deadPid,
    alivePid,
    mailboxDir: join(home, ".pi", "agent", "mailbox"),
    autoStateDir: join(agentDir, "state", "auto"),
    oldBucket,
    newBucket,
    staysBucket,
    fullBucket,
    parentFileName,
    files,
    ...FIXTURE_CWDS,
  };
}
