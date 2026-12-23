/**
 * Path semantics mirrored from pi-upstream@3c8a2cc
 * packages/coding-agent/src/utils/paths.ts and session-manager.ts.
 *
 * Two normalization families are intentionally kept separate:
 *   - lexical: resolvePath / normalizePath (used for cwd + bucket encoding + mapping)
 *   - realpath: canonicalizePath (used for parentSession tree keys)
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as nodeResolvePath, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function normalizePath(input, options = {}) {
  let normalized = options.trim ? input.trim() : input;
  if (options.normalizeUnicodeSpaces) {
    normalized = normalized.replace(UNICODE_SPACES, " ");
  }
  if (options.stripAtPrefix && normalized.startsWith("@")) {
    normalized = normalized.slice(1);
  }
  if (options.expandTilde ?? true) {
    const home = options.homeDir ?? homedir();
    if (normalized === "~") return home;
    if (normalized.startsWith("~/")) {
      return join(home, normalized.slice(2));
    }
  }
  if (/^file:\/\//.test(normalized)) {
    return fileURLToPath(normalized);
  }
  return normalized;
}

export function resolvePath(input, baseDir = process.cwd(), options = {}) {
  const normalized = normalizePath(input, options);
  const normalizedBaseDir = normalizePath(baseDir, options);
  return isAbsolute(normalized)
    ? nodeResolvePath(normalized)
    : nodeResolvePath(normalizedBaseDir, normalized);
}

export function canonicalizePath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Design §5.2.1 canon(p): realpath, falling back to lexically resolved path. */
export function canonPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolvePath(p);
  }
}

export function getPathComparisonKey(p) {
  const resolved = nodeResolvePath(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function pathsEqual(left, right) {
  return getPathComparisonKey(left) === getPathComparisonKey(right);
}

export function isPathWithin(parent, child) {
  const parentKey = getPathComparisonKey(parent);
  const childKey = getPathComparisonKey(child);
  if (childKey === parentKey) return true;
  return childKey.startsWith(parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`);
}

/** Boundary-aware lexical prefix test, both operands first normalized with resolvePath. */
export function isLexicallyWithin(parent, child) {
  return isPathWithin(resolvePath(parent), resolvePath(child));
}

/**
 * Bucket encoding from pi session-manager.ts getDefaultSessionDirPath (non-exported upstream):
 *   safePath = "--" + resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--"
 */
export function encodeBucketName(cwd) {
  const resolvedCwd = resolvePath(cwd);
  return `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function getDefaultSessionDirPath(cwd, agentDir, homeDir) {
  const resolvedCwd = resolvePath(cwd);
  const resolvedAgentDir = resolvePath(agentDir, process.cwd(), homeDir ? { homeDir } : {});
  return join(resolvedAgentDir, "sessions", encodeBucketName(resolvedCwd));
}

export function getSessionsDir(agentDir, override, env = process.env) {
  if (override) return resolvePath(override);
  if (env.PI_CODING_AGENT_SESSION_DIR) return resolvePath(env.PI_CODING_AGENT_SESSION_DIR);
  return join(resolvePath(agentDir), "sessions");
}

export function resolveAgentDir({ agentDir, env = process.env, homeDir } = {}) {
  const home = homeDir ?? homedir();
  if (agentDir) return { path: resolvePath(agentDir, process.cwd(), { homeDir: home }), source: "--agent-dir" };
  const envValue = env.PI_CODING_AGENT_DIR;
  if (envValue && envValue.trim()) {
    return {
      path: resolvePath(envValue, process.cwd(), { homeDir: home }),
      source: "env:PI_CODING_AGENT_DIR",
    };
  }
  return { path: join(home, ".pi", "agent"), source: "default" };
}

export function resolveSessionsDir({ sessionsDir, agentDirPath, env = process.env, homeDir } = {}) {
  const home = homeDir ?? homedir();
  if (sessionsDir) {
    return { path: resolvePath(sessionsDir, process.cwd(), { homeDir: home }), source: "--sessions-dir" };
  }
  const envValue = env.PI_CODING_AGENT_SESSION_DIR;
  if (envValue && envValue.trim()) {
    return {
      path: resolvePath(envValue, process.cwd(), { homeDir: home }),
      source: "env:PI_CODING_AGENT_SESSION_DIR",
    };
  }
  return {
    path: join(resolvePath(agentDirPath, process.cwd(), { homeDir: home }), "sessions"),
    source: "derived:<agent-dir>/sessions",
  };
}

export function resolveStateDir({ stateDir, env = process.env, homeDir } = {}) {
  const home = homeDir ?? homedir();
  if (stateDir) return { path: resolvePath(stateDir, process.cwd(), { homeDir: home }), source: "--state-dir" };
  if (env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim()) {
    return {
      path: join(resolvePath(env.XDG_STATE_HOME, process.cwd(), { homeDir: home }), "pi-session-rehome"),
      source: "env:XDG_STATE_HOME",
    };
  }
  return { path: join(home, ".local", "state", "pi-session-rehome"), source: "default" };
}

export function customSessionDirFromOptions({ customSessionDir, env = process.env, homeDir } = {}) {
  const home = homeDir ?? homedir();
  const raw = customSessionDir || env.PI_CODING_AGENT_SESSION_DIR;
  if (!raw || !raw.trim()) return null;
  return resolvePath(raw, process.cwd(), { homeDir: home });
}

export function byteLengthOfPathSegment(segment) {
  return Buffer.byteLength(segment, "utf8");
}

export { relative, sep };
