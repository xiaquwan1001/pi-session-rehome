import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeBucketName,
  isPathWithin,
  pathsEqual,
  resolvePath,
  canonicalizePath,
  getDefaultSessionDirPath,
  byteLengthOfPathSegment,
  resolveAgentDir,
  resolveSessionsDir,
  resolveStateDir,
  customSessionDirFromOptions,
  resolveMailboxDir,
  resolveAutoStateDir,
} from "../lib/paths.mjs";

test("bucket encoding golden matches upstream getDefaultSessionDirPath", () => {
  assert.equal(encodeBucketName("/home/u/proj"), "--home-u-proj--");
  assert.equal(encodeBucketName("/home/u/proj/"), "--home-u-proj--");
  assert.equal(encodeBucketName("/"), "----");
  assert.equal(encodeBucketName("/home/u/中文 空格"), "--home-u-中文 空格--");
  assert.equal(encodeBucketName(resolvePath("/home/u/a/../b")), "--home-u-b--");
  assert.equal(encodeBucketName(resolvePath("~/proj", "/base", { homeDir: "/home/u" })), "--home-u-proj--");
  assert.equal(encodeBucketName(new URL("file:///home/u/proj").href), "--home-u-proj--");
});

test("bucket encoding collision /home/u/a-b-c and /home/u/a/b-c", () => {
  assert.equal(encodeBucketName("/home/u/a/b-c"), "--home-u-a-b-c--");
  assert.equal(encodeBucketName("/home/u/a-b/c"), "--home-u-a-b-c--");
  assert.notEqual(encodeBucketName("/home/u/a-b"), encodeBucketName("/home/u/a/b-c"));
});

test("long CJK path bucket exceeds 255 bytes and is detectable", () => {
  const longPath = `/home/u/${"中".repeat(100)}`;
  const bucket = encodeBucketName(longPath);
  assert.equal(byteLengthOfPathSegment(bucket) > 255, true);
});

test("prefix boundary respects separators, not raw string prefix", () => {
  assert.equal(isPathWithin("/home/u", "/home/u"), true);
  assert.equal(isPathWithin("/home/u", "/home/u/proj"), true);
  assert.equal(isPathWithin("/home/u", "/home/u1001"), false);
  assert.equal(isPathWithin("/home/u", "/home/u1001/session"), false);
  assert.equal(isPathWithin("/home/u", "/home/u-agent-extras"), false);
  assert.equal(isPathWithin(resolvePath("/home/u/"), "/home/u/proj"), true);
  assert.equal(isPathWithin(resolvePath("/home/u/a/../b"), "/home/u/b/c"), true);
  assert.equal(isPathWithin("/a/b-c", "/a-b/c"), false);
  assert.equal(pathsEqual(resolvePath("/home/u/"), "/home/u"), true);
  assert.equal(pathsEqual("/home/u", "/home/u1001"), false);
});

test("lexical resolvePath and realpath canonicalizePath stay separate", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-paths-"));
  try {
    const real = join(root, "real");
    const link = join(root, "link");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    const lexical = resolvePath(join(link, "sub"));
    assert.equal(lexical, join(link, "sub"));
    assert.equal(canonicalizePath(link), canonicalizePath(real));
    assert.notEqual(canonicalizePath(link), link);
    // realpath != lexical (symlink cwd) is observable as required by C-P1-3
    assert.notEqual(resolvePath(link), canonicalizePath(link));
    // missing path falls back
    const missing = join(root, "missing");
    assert.equal(canonicalizePath(missing), missing);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("default session dir and env precedence", () => {
  const dir = getDefaultSessionDirPath("/home/u/proj", "/home/u/.pi/agent");
  assert.equal(dir, "/home/u/.pi/agent/sessions/--home-u-proj--");
  assert.equal(resolveAgentDir({ env: { PI_CODING_AGENT_DIR: "/x/agent" }, homeDir: "/home/u" }).path, "/x/agent");
  assert.equal(resolveAgentDir({ env: {}, homeDir: "/home/u" }).path, "/home/u/.pi/agent");
  assert.equal(
    resolveSessionsDir({ agentDirPath: "/x/agent", env: {}, homeDir: "/home/u" }).path,
    "/x/agent/sessions",
  );
  assert.equal(
    resolveSessionsDir({ agentDirPath: "/x/agent", sessionsDir: "/tmp/s", env: {}, homeDir: "/home/u" }).path,
    "/tmp/s",
  );
  // PI_CODING_AGENT_SESSION_DIR identifies a custom session dir (§5.1), not the
  // default bucket-tree root; --sessions-dir remains the explicit root override.
  assert.equal(
    resolveSessionsDir({ agentDirPath: "/x/agent", env: { PI_CODING_AGENT_SESSION_DIR: "/tmp/env-s" }, homeDir: "/home/u" }).path,
    "/x/agent/sessions",
  );
  assert.equal(
    resolveSessionsDir({
      agentDirPath: "/x/agent",
      sessionsDir: "/tmp/s",
      env: { PI_CODING_AGENT_SESSION_DIR: "/tmp/env-s" },
      homeDir: "/home/u",
    }).path,
    "/tmp/s",
  );
  assert.equal(
    customSessionDirFromOptions({ env: { PI_CODING_AGENT_SESSION_DIR: "/tmp/env-s" }, homeDir: "/home/u" }),
    "/tmp/env-s",
  );
  assert.equal(
    resolveStateDir({ env: { XDG_STATE_HOME: "/tmp/xdg" }, homeDir: "/home/u" }).path,
    "/tmp/xdg/pi-session-rehome",
  );
  assert.equal(resolveStateDir({ stateDir: "/tmp/st", env: {}, homeDir: "/home/u" }).path, "/tmp/st");
});


test("F1 resolveMailboxDir: PI_MAILBOX_DIR > HOME default; never follows agent dir", () => {
  const def = resolveMailboxDir({ env: { PI_CODING_AGENT_DIR: "/custom/agent" }, homeDir: "/home/u" });
  assert.equal(def.path, "/home/u/.pi/agent/mailbox");
  assert.equal(def.source, "default");
  const over = resolveMailboxDir({
    env: { PI_MAILBOX_DIR: "  /tmp/mbx  ", PI_CODING_AGENT_DIR: "/custom/agent" },
    homeDir: "/home/u",
  });
  assert.equal(over.path, "/tmp/mbx");
  assert.equal(over.source, "env:PI_MAILBOX_DIR");
  const tilde = resolveMailboxDir({ env: { PI_MAILBOX_DIR: "~/mbox" }, homeDir: "/home/u" });
  assert.equal(tilde.path, "/home/u/mbox");
  assert.equal(tilde.source, "env:PI_MAILBOX_DIR");
  const blank = resolveMailboxDir({ env: { PI_MAILBOX_DIR: "   " }, homeDir: "/home/u" });
  assert.equal(blank.path, "/home/u/.pi/agent/mailbox");
  assert.equal(blank.source, "default");
});

test("F2 resolveAutoStateDir: PI_AUTO_AGENT_STATE > <agent-dir>/state/auto", () => {
  const def = resolveAutoStateDir({ agentDirPath: "/custom/agent", env: {}, homeDir: "/home/u" });
  assert.equal(def.path, "/custom/agent/state/auto");
  assert.equal(def.source, "derived:<agent-dir>/state/auto");
  const over = resolveAutoStateDir({
    agentDirPath: "/custom/agent",
    env: { PI_AUTO_AGENT_STATE: "  /tmp/auto  " },
    homeDir: "/home/u",
  });
  assert.equal(over.path, "/tmp/auto");
  assert.equal(over.source, "env:PI_AUTO_AGENT_STATE");
  const blank = resolveAutoStateDir({
    agentDirPath: "/custom/agent",
    env: { PI_AUTO_AGENT_STATE: "   " },
    homeDir: "/home/u",
  });
  assert.equal(blank.path, "/custom/agent/state/auto");
  assert.equal(blank.source, "derived:<agent-dir>/state/auto");
  assert.equal(resolveAutoStateDir({ agentDirPath: null, env: {}, homeDir: "/home/u" }), null);
});

test("F2 resolveAutoStateDir: PI_AUTO_AGENT_STATE is literal (no ~ expansion), relative resolves against process.cwd()", () => {
  const tilde = resolveAutoStateDir({
    agentDirPath: "/custom/agent",
    env: { PI_AUTO_AGENT_STATE: "~/auto" },
    homeDir: "/home/u",
  });
  assert.equal(tilde.path, resolvePath("~/auto", process.cwd(), { expandTilde: false }));
  assert.equal(tilde.path, join(process.cwd(), "~", "auto"));
  assert.notEqual(tilde.path, "/home/u/auto");
  assert.equal(tilde.source, "env:PI_AUTO_AGENT_STATE");

  const relative = resolveAutoStateDir({
    agentDirPath: "/custom/agent",
    env: { PI_AUTO_AGENT_STATE: " rel/auto " },
    homeDir: "/home/u",
  });
  assert.equal(relative.path, join(process.cwd(), "rel", "auto"));
  assert.equal(relative.source, "env:PI_AUTO_AGENT_STATE");
});
