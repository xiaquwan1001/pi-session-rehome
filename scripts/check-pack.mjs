#!/usr/bin/env node
/**
 * Publish gate: packs the real tarball, extracts it, asserts the manifest allowlist and scans
 * extracted contents (including .gz) with check-hardcode.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };

const SELF = resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SELF, "..", "..");

function checkManifest(stdout) {
  let meta;
  try {
    meta = JSON.parse(stdout);
  } catch {
    console.error("check-pack: invalid npm pack JSON");
    return false;
  }

  // We pack one package. npm 12 keys the result by package name; older npm returns [entry].
  const entry = Array.isArray(meta) ? meta[0] : meta?.[pkg.name];
  if (
    !entry || Object.keys(meta).length !== 1 ||
    (entry.name !== undefined && entry.name !== pkg.name) ||
    !Array.isArray(entry.files) ||
    !entry.files.every((file) => typeof file?.path === "string" && file.path.trim() !== "")
  ) {
    console.error("check-pack: invalid npm pack metadata or file list");
    return false;
  }
  const files = entry.files.map((file) => file.path);
  if (files.length === 0) {
    console.error("check-pack: empty file list");
    return false;
  }

  let failed = false;
  const forbidden = files.filter(
    (f) =>
      f.startsWith("docs/sessions/") ||
      f.startsWith("docs/design/") ||
      /\.(gz|tgz|zip|jsonl)$/i.test(f),
  );
  if (forbidden.length > 0) {
    console.error(`check-pack: forbidden files in tarball:\n  ${forbidden.join("\n  ")}`);
    failed = true;
  }

  const required = [
    "package.json",
    "README.md",
    "LICENSE",
    "bin/pi-session-rehome.mjs",
    "docs/design.md",
    "docs/development.md",
  ];
  for (const f of required) {
    if (!files.includes(f)) {
      console.error(`check-pack: required file missing from tarball: ${f}`);
      failed = true;
    }
  }
  for (const f of files) {
    const ok = f === "package.json" || required.includes(f) || f.startsWith("lib/") || f.startsWith("bin/");
    if (!ok) {
      console.error(`check-pack: unexpected file in tarball: ${f}`);
      failed = true;
    }
  }
  return !failed;
}

const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-pack-"));
let failed = false;
try {
  const pack = spawnSync("npm", ["pack", "--json", "--pack-destination", root], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (pack.status !== 0) {
    console.error(pack.stdout);
    console.error(pack.stderr);
    throw new Error("check-pack: npm pack failed");
  }
  if (!checkManifest(pack.stdout)) failed = true;

  const tgz = readdirSync(root).find((f) => f.endsWith(".tgz"));
  if (!tgz) {
    console.error("check-pack: no tarball produced");
    failed = true;
  } else {
    const extract = join(root, "unpacked");
    mkdirSync(extract);
    const tar = spawnSync("tar", ["-xzf", join(root, tgz), "-C", extract], { encoding: "utf8" });
    if (tar.status !== 0) {
      console.error(tar.stderr);
      console.error("check-pack: tar extraction failed");
      failed = true;
    } else {
      const unpackedPkg = join(extract, "package");
      if (!statSync(unpackedPkg).isDirectory()) {
        console.error("check-pack: extracted tarball has no package/ directory");
        failed = true;
      } else {
        const scan = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-hardcode.mjs"), unpackedPkg], {
          encoding: "utf8",
        });
        process.stdout.write(scan.stdout);
        process.stderr.write(scan.stderr);
        if (scan.status !== 0) {
          console.error("check-pack: extracted tarball failed check-hardcode");
          failed = true;
        }
      }
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (failed) {
  console.error("check-pack: FAILED");
  process.exit(1);
}
console.log("check-pack: clean");
