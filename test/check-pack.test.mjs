import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const paths = [
  "package.json",
  "README.md",
  "LICENSE",
  "bin/pi-session-rehome.mjs",
  "docs/design.md",
  "docs/development.md",
  "lib/example.mjs",
];
const name = "pi-session-rehome";
const files = paths.map((path) => ({ path }));
const entry = { name, files };

// Replace only npm: exercise the CLI, real tar extraction and the extracted-content scanner.
function check(t, metadata, readme = "fixture") {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-rehome-pack-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of paths) {
    const file = join(dir, "package", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, path === "README.md" ? readme : "");
  }
  writeFileSync(join(dir, "npm"), `#!/bin/sh
set -eu
while [ "$1" != --pack-destination ]; do shift; done
tar -czf "$2/fixture.tgz" -C "$FIXTURE_DIR" package
printf '%s\\n' "$PACK_JSON"
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/check-pack.mjs")], {
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      TMPDIR: dir,
      FIXTURE_DIR: dir,
      PACK_JSON: JSON.stringify(metadata),
    },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

for (const [format, metadata] of [["npm 12 package map", { [name]: entry }], ["legacy array", [entry]]]) {
  test(`check-pack: accepts ${format} and scans the extracted files`, (t) => {
    const result = check(t, metadata);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /check-hardcode: clean \(7 files scanned/);
    assert.match(result.stdout, /check-pack: clean/);
  });
}

test("check-pack: rejects ambiguous or malformed single-package metadata", (t) => {
  for (const metadata of [
    null, {}, [], [entry, entry], { other: entry }, { [name]: entry, other: entry },
    [{ ...entry, name: "other" }], { [name]: {} }, [{ files: "invalid" }],
    [{ files: [...files, null] }], { [name]: { files: [...files, { path: 1 }] } },
    [{ files: [...files, { path: " " }] }],
  ]) {
    const result = check(t, metadata);
    assert.equal(result.status, 1, JSON.stringify(metadata));
    assert.match(result.stderr, /check-pack: invalid npm pack/);
  }
});

test("check-pack: rejects empty, incomplete, forbidden and unexpected file lists", (t) => {
  for (const [metadata, message] of [
    [{ [name]: { files: [] } }, /empty file list/],
    [[{ files: [] }], /empty file list/],
    [{ [name]: { files: files.slice(1) } }, /required file missing from tarball: package.json/],
    [[{ files: [...files, { path: "lib/private.jsonl" }] }], /forbidden files in tarball/],
    [{ [name]: { files: [...files, { path: "test/extra.mjs" }] } }, /unexpected file in tarball/],
  ]) {
    const result = check(t, metadata);
    assert.equal(result.status, 1, JSON.stringify(metadata));
    assert.match(result.stderr, message);
  }
});

test("check-pack: a valid manifest cannot mask hardcoded content in the tarball", (t) => {
  const result = check(t, { [name]: entry }, [192, 0, 2, 1].join("."));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ipv4-literal/);
  assert.match(result.stderr, /extracted tarball failed check-hardcode/);
});
