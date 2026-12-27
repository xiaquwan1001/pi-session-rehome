/**
 * Read-only tree snapshot used by tests/selftest to prove zero-write dry runs and detect tampering.
 * snapshotDirListing records directory entries (files/dirs/symlinks) for apply target-bucket drift.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { compareCodePoints } from "./paths.mjs";

export function snapshotTree(root) {
  const out = {};
  const normalizedRoot = root.length > 1 && root.endsWith("/") ? root.replace(/\/+$/, "") : root;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => compareCodePoints(a.name, b.name))) {
      const full = join(dir, entry.name);
      const rel = full.slice(normalizedRoot.length + 1);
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

/**
 * Snapshot a directory tree for dry-run/apply target-bucket drift comparison.
 * `.jsonl` files include sha256; other entries record type/size/target.
 */
export function snapshotDirListing(root) {
  const normalizedRoot = root.length > 1 && root.endsWith("/") ? root.replace(/\/+$/, "") : root;
  root = normalizedRoot;
  if (!existsSync(root)) {
    return { exists: false, entries: [] };
  }
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    rootStat = null;
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      exists: true,
      entries: [{ relativePath: ".", type: rootStat?.isSymbolicLink() ? "symlink" : "file", size: 0, symlinkTarget: null }],
    };
  }
  const entries = [];
  const walk = (dir) => {
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children.sort((a, b) => compareCodePoints(a.name, b.name))) {
      const full = join(dir, child.name);
      const rel = full.slice(root.length + 1);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        entries.push({ relativePath: rel, type: "symlink", symlinkTarget: readlinkSync(full) });
      } else if (st.isDirectory()) {
        entries.push({ relativePath: rel, type: "dir" });
        walk(full);
      } else if (st.isFile()) {
        let sha256 = null;
        try {
          sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
        } catch {
          sha256 = null;
        }
        entries.push({ relativePath: rel, type: "file", size: st.size, sha256 });
      }
    }
  };
  walk(root);
  entries.sort((a, b) => compareCodePoints(a.relativePath, b.relativePath));
  return { exists: true, entries };
}

export function diffDirListings(before, after) {
  const diffs = [];
  if (Boolean(before?.exists) !== Boolean(after?.exists)) {
    diffs.push(`exists-changed:${before?.exists}->${after?.exists}`);
    return diffs;
  }
  const beforeMap = new Map((before?.entries ?? []).map((e) => [e.relativePath, e]));
  const afterMap = new Map((after?.entries ?? []).map((e) => [e.relativePath, e]));
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  for (const key of [...keys].sort(compareCodePoints)) {
    const a = beforeMap.get(key);
    const b = afterMap.get(key);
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
      if (a.size !== b.size) diffs.push(`size-changed:${key}`);
      if (a.sha256 !== b.sha256) diffs.push(`content-changed:${key}`);
    }
    if (a.type === "symlink" && a.symlinkTarget !== b.symlinkTarget) diffs.push(`symlink-changed:${key}`);
  }
  return diffs;
}
