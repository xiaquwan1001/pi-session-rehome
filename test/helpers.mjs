import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { encodeBucketName } from "../lib/paths.mjs";

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const BIN = join(REPO_ROOT, "bin", "pi-session-rehome.mjs");

export function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "PI_MAILBOX_DIR",
    "PI_AUTO_AGENT_STATE",
    "XDG_STATE_HOME",
    "PI_SESSION_REHOME_PROC_DIR",
    "PI_SESSION_REHOME_HUB_DIR",
    "PI_SESSION_REHOME_PI_WEB_DIR",
    "PI_SESSION_REHOME_PAN_SYNC_DIR",
  ]) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

export function runCli(args, { env = {}, cwd = REPO_ROOT } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: "utf8",
  });
}

export function isolatedArgs(fixture) {
  return [
    "--agent-dir",
    fixture.agentDir,
    "--sessions-dir",
    fixture.sessionsDir,
    "--proc-dir",
    fixture.procDir,
    "--hub-dir",
    fixture.hubDir,
    "--pi-web-dir",
    fixture.piWebDir,
    "--pan-sync-dir",
    fixture.panSyncDir,
  ];
}

export function quietLivenessArgs(fixture) {
  return [
    "--agent-dir",
    fixture.agentDir,
    "--sessions-dir",
    fixture.sessionsDir,
    "--proc-dir",
    join(fixture.root, "no-proc"),
    "--hub-dir",
    join(fixture.root, "no-hub"),
    "--pi-web-dir",
    join(fixture.root, "no-web"),
    "--pan-sync-dir",
    join(fixture.root, "no-pan"),
  ];
}

/** Quiet liveness dirs + state dir for apply/verify/rollback CLI runs on temp fixtures. */
export function migrateArgs(fx, extra = []) {
  return [
    "--agent-dir",
    fx.agentDir,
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
    ...extra,
  ];
}

/**
 * Clean migration fixture under `root`: no live pointers, no freshness surprises.
 * Every byte-level fidelity trap is included in the parent header/body.
 */
export function buildMigrateFixture(root, options = {}) {
  const {
    includeCompanion = true,
    includeNested = true,
    includeArtifacts = true,
    includeOrphan = true,
    includeChild = true,
    includeStays = false,
    nestedCwd = null,
    companionOnly = false,
    parentCwd = null,
  } = options;
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const stateDir = join(root, "state");
  const oldCwd = parentCwd ?? join(root, "old-app");
  const newCwd = join(root, "new-app");
  const staysCwd = join(root, "stays");
  const oldBucket = encodeBucketName(oldCwd);
  const newBucket = encodeBucketName(newCwd);
  const staysBucket = encodeBucketName(staysCwd);
  const parentFileName = "2026-01-01T00-00-00-000Z_sess-parent.jsonl";
  const parentPath = join(sessionsDir, oldBucket, parentFileName);

  const rawHeader =
    `{"type":"session","version":3,"id":"sess-parent","timestamp":"2026-01-01T00:00:00.000Z",` +
    `"big":12345678901234567890,"escaped":"v\\u0041","nestedTrap":{"cwd":"trap","parentSession":"trap"},` +
    `"valueTrap":"say \\"cwd\\" and \\"parentSession\\"","emoji":"😀 中文","unknownField":{"keep":true},"cwd":"${oldCwd}"}`;
  const rawBody =
    `{"type":"message","id":"m1","message":{"role":"user","content":"old path ${oldCwd} in text","sections":{"cwd":"${oldCwd}"}},"toolResult":"{\\"cwd\\":\\"${oldCwd}\\"}"}\n` +
    `{"type":"custom","customType":"demo","data":{"details":{"cwd":"${oldCwd}"}}}\n` +
    `{"type":"message","id":"m2","content":"no trailing newline"}`;
  // leading blank + malformed line, CRLF header terminator, no trailing newline at EOF
  const parentBytes = Buffer.from(`\n{broken leading line\n` + rawHeader + `\r\n` + rawBody, "utf8");
  mkdirSync(dirname(parentPath), { recursive: true });
  writeFileSync(parentPath, parentBytes);

  const paths = {
    parentPath,
    parentFileName,
    parentOriginalBytes: parentBytes,
    parentRawHeader: rawHeader,
  };

  let childPath = null;
  if (includeChild) {
    childPath = join(sessionsDir, oldBucket, "2026-01-01T00-00-01-000Z_sess-child.jsonl");
    writeFileSync(
      childPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "sess-child",
        timestamp: "t",
        cwd: oldCwd,
        parentSession: parentPath,
      })}
{"type":"message","id":"c1"}
`,
    );
    paths.childPath = childPath;
  }

  let companionDir = null;
  let nestedSessionPath = null;
  let transcriptPath = null;
  const effectiveNestedCwd = nestedCwd ?? oldCwd;
  if (includeCompanion) {
    companionDir = join(sessionsDir, oldBucket, "2026-01-01T00-00-00-000Z_sess-parent");
    if (includeNested) {
      nestedSessionPath = join(companionDir, "run-0", "session.jsonl");
      mkdirSync(dirname(nestedSessionPath), { recursive: true });
      writeFileSync(
        nestedSessionPath,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: "sess-nested",
          timestamp: "t",
          cwd: effectiveNestedCwd,
          parentSession: parentPath,
        })}
{"type":"message","id":"n1","message":{"content":"nested old path ${oldCwd}"}}
`,
      );
    }
    transcriptPath = join(companionDir, "run-0", "subagent-artifacts", "run-0_worker_transcript.jsonl");
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(transcriptPath, `{"version":1,"recordType":"message","text":"cwd ${oldCwd}"}\n{"version":1,"recordType":"message","text":"second"}\n`);
    mkdirSync(join(companionDir, "run-0"), { recursive: true });
    writeFileSync(join(companionDir, "run-0", "output.md"), "# output\n");
    if (companionOnly) {
      paths.companionDir = companionDir;
      paths.nestedSessionPath = nestedSessionPath;
      paths.transcriptPath = transcriptPath;
    }
  }
  if (companionDir) {
    paths.companionDir = companionDir;
    paths.nestedSessionPath = nestedSessionPath;
    paths.transcriptPath = transcriptPath;
  }

  let orphanDir = null;
  if (includeOrphan) {
    orphanDir = join(sessionsDir, oldBucket, "orphan-stem");
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, "keep.txt"), "orphan companion\n");
    paths.orphanDir = orphanDir;
  }

  let artifactsDir = null;
  if (includeArtifacts) {
    artifactsDir = join(sessionsDir, oldBucket, "subagent-artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, "run-0_worker_meta.json"), `${JSON.stringify({ parentSessionId: "sess-parent" })}\n`);
    writeFileSync(join(artifactsDir, "run-0_worker_output.md"), "# worker\n");
    paths.artifactsDir = artifactsDir;
  }

  let staysPath = null;
  if (includeStays) {
    staysPath = join(sessionsDir, staysBucket, "2026-01-01T00-00-02-000Z_sess-stays.jsonl");
    mkdirSync(dirname(staysPath), { recursive: true });
    writeFileSync(
      staysPath,
      `${JSON.stringify({ type: "session", version: 3, id: "sess-stays", timestamp: "t", cwd: staysCwd })}\n{"type":"message","id":"s1"}\n`,
    );
    paths.staysPath = staysPath;
  }

  mkdirSync(agentDir, { recursive: true });
  return {
    root,
    agentDir,
    sessionsDir,
    stateDir,
    home: join(root, "fake-home"),
    oldCwd,
    newCwd,
    staysCwd,
    oldBucket,
    newBucket,
    staysBucket,
    noProcDir: join(root, "no-proc"),
    noHubDir: join(root, "no-hub"),
    noWebDir: join(root, "no-web"),
    noPanDir: join(root, "no-pan"),
    ...paths,
    orphanDir,
    artifactsDir,
    staysPath,
    nestedCwd: effectiveNestedCwd,
  };
}
