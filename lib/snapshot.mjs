/**
 * Read-only tree snapshot used by tests/selftest to prove zero-write dry runs and detect tampering.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { compareCodePoints } from "./paths.mjs";

export function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => compareCodePoints(a.name, b.name))) {
      const full = join(dir, entry.name);
      const rel = full.slice(root.length + 1);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        out[rel] = { type: "symlink", target: readlinkSync(full) };
      } else if (st.isDirectory()) {
        out[rel] = { type: "dir", mtimeMs: Math.round(st.mtimeMs) };
        walk(full);
      } else if (st.isFile()) {
        const bytes = readFileSync(full);
        out[rel] = {
          type: "file",
          size: bytes.length,
          mtimeMs: Math.round(st.mtimeMs),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
      }
    }
  };
  walk(root);
  return out;
}

export function diffSnapshots(before, after) {
  const diffs = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...keys].sort(compareCodePoints)) {
    const a = before[key];
    const b = after[key];
    if (!a) {
      diffs.push(`added:${key}`);
      continue;
    }
    if (!b) {
      diffs.push(`removed:${key}`);
      continue;
    }
    if (a.type !== b.type) {
      diffs.push(`type-changed:${key}`);
      continue;
    }
    if (a.type === "file") {
      if (a.sha256 !== b.sha256) diffs.push(`content-changed:${key}`);
      if (a.mtimeMs !== b.mtimeMs) diffs.push(`mtime-changed:${key}`);
    }
    if (a.type === "symlink" && a.target !== b.target) diffs.push(`symlink-changed:${key}`);
  }
  return diffs;
}
