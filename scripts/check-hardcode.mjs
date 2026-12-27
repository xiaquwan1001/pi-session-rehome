#!/usr/bin/env node
/**
 * Zero-hardcode gate: fails if repo files contain the local username/home path or IPv4 literals.
 * Usage: node scripts/check-hardcode.mjs [paths...]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const SELF = resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(dirname(SELF), "..");

const SKIP_DIRS = new Set([".git", "node_modules", ".cache"]);
const BINARY_EXT = /\.(png|jpg|jpeg|gif|webp|ico|pdf|tgz|zip|so|node|wasm)$/i;
// Compressed text (e.g. .gz archives) is decompressed and scanned; otherwise local paths can
// hide inside archives while the gate reports a false green.

// Use the real OS account identity, not $HOME: tests and CI often point HOME at a temp
// directory (or a generic name like node/runner) and the gate must not become env-sensitive.
const account = (() => {
  try {
    return userInfo();
  } catch {
    return null;
  }
})();
const username = account?.username ?? "";
const home = account?.homedir || (() => {
  try {
    return homedir();
  } catch {
    return "";
  }
})();
const homeBase = home ? basename(home) : "";
// Generic account/home names are common substrings in code/docs (node, user, runner, ci, home);
// guarding them creates false positives, so only guard the real local identifier when specific.
const GENERIC_ACCOUNT_NAMES = new Set([
  "root",
  "node",
  "user",
  "users",
  "runner",
  "ci",
  "home",
  "test",
  "tester",
  "ubuntu",
  "debian",
  "app",
  "appuser",
  "builder",
  "agent",
  "admin",
  "administrator",
  "dev",
  "developer",
  "sandbox",
  "vagrant",
  "ec2-user",
  "git",
  "github",
  "docker",
  "container",
  "guest",
  "pi",
  "core",
  "staff",
]);
const sensitiveNames = [...new Set([username, homeBase].filter((n) => {
  if (!n || n.length < 3) return false;
  return !GENERIC_ACCOUNT_NAMES.has(n.toLowerCase());
}))];

function ipv4Hits(line) {
  const hits = [];
  const re = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    const octets = m.slice(1, 5).map(Number);
    if (octets.every((n) => n >= 0 && n <= 255)) hits.push(m[0]);
  }
  return hits;
}

function scanText(text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lower = line.toLowerCase();
    for (const name of sensitiveNames) {
      if (lower.includes(name.toLowerCase())) {
        findings.push({ line: i + 1, rule: "local-username-or-home", snippet: line.trim().slice(0, 120) });
        break;
      }
    }
    if (home && line.includes(home)) {
      findings.push({ line: i + 1, rule: "absolute-home-path", snippet: line.trim().slice(0, 120) });
    }
    for (const ip of ipv4Hits(line)) {
      findings.push({ line: i + 1, rule: "ipv4-literal", snippet: `${ip} in: ${line.trim().slice(0, 100)}` });
    }
  }
  return findings;
}

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (full === SELF) continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, out);
    else if (st.isFile() && !BINARY_EXT.test(entry.name)) out.push(full);
  }
}

const args = process.argv.slice(2);
const files = [];
if (args.length > 0) {
  for (const a of args) {
    const full = resolve(a);
    let st;
    try {
      st = statSync(full);
    } catch {
      console.error(`check-hardcode: cannot stat ${a}`);
      process.exit(2);
    }
    if (st.isDirectory()) walk(full, files);
    else files.push(full);
  }
} else {
  walk(REPO_ROOT, files);
}

let violations = 0;
let scanned = 0;
let skipped = 0;
for (const file of files) {
  if (file === SELF) continue;
  let text;
  try {
    const raw = readFileSync(file);
    text = file.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  } catch (error) {
    skipped += 1;
    console.log(`${relative(process.cwd(), file)}:0: unreadable-or-corrupt: ${error.message}`);
    continue;
  }
  scanned += 1;
  const findings = scanText(text);
  for (const f of findings) {
    violations += 1;
    console.log(`${relative(process.cwd(), file)}:${f.line}: ${f.rule}: ${f.snippet}`);
  }
}

if (violations > 0 || skipped > 0) {
  console.error(
    `check-hardcode: FAILED (${violations} violation(s), ${skipped} unreadable/skipped in ${scanned + skipped} files)`,
  );
  process.exit(1);
}
console.log(`check-hardcode: clean (${scanned} files scanned; ${sensitiveNames.length} local identifier(s) guarded)`);
