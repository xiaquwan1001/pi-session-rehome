import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const BIN = join(REPO_ROOT, "bin", "pi-session-rehome.mjs");

export function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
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
