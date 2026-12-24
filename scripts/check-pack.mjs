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

const SELF = resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SELF, "..", "..");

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
    console.error("check-pack: npm pack failed");
    process.exit(1);
  }
  const meta = JSON.parse(pack.stdout);
  const files = meta[0]?.files?.map((f) => f.path) ?? [];
  if (files.length === 0) {
    console.error("check-pack: empty file list");
    failed = true;
  }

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
