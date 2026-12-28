import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  MappingError,
  applyMapping,
  findMapping,
  parseCliMappings,
  parseMappingFile,
  reverseMap,
  validateMappings,
} from "../lib/mapping.mjs";

function expectMappingError(fn, exitCode, conflictClass = null) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof MappingError, "expected MappingError");
  assert.equal(caught.exitCode, exitCode);
  if (conflictClass) assert.equal(caught.conflictClass, conflictClass);
  return caught;
}

test("mapping file JSON and TSV parsing + bad input errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-rehome-map-"));
  try {
    const jsonFile = join(dir, "map.json");
    writeFileSync(
      jsonFile,
      JSON.stringify({
        version: 1,
        mappings: [
          { from: "/home/u/old-app", to: "/home/u/new-app", mode: "subtree" },
          { from: "/home/u/proto", to: "/srv/proto", mode: "exact" },
        ],
      }),
    );
    const parsed = parseMappingFile(jsonFile);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], { from: "/home/u/old-app", to: "/home/u/new-app", mode: "subtree" });
    assert.deepEqual(parsed[1], { from: "/home/u/proto", to: "/srv/proto", mode: "exact" });

    const tsvFile = join(dir, "map.tsv");
    writeFileSync(tsvFile, "# comment\n/home/u/old-app\t/home/u/new-app\tsubtree\n\n/home/u/proto\t/srv/proto\n");
    const tsv = parseMappingFile(tsvFile);
    assert.equal(tsv.length, 2);
    assert.equal(tsv[0].mode, "subtree");
    assert.equal(tsv[1].mode, "exact");

    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{ not json");
    expectMappingError(() => parseMappingFile(badJson), 2);
    writeFileSync(badJson, JSON.stringify([{ from: "/a", to: "/b", mode: ["subtree"] }]));
    expectMappingError(() => parseMappingFile(badJson), 2);
    const badTsv = join(dir, "bad.tsv");
    writeFileSync(badTsv, "/only-one-column\n");
    expectMappingError(() => parseMappingFile(badTsv), 2);
    expectMappingError(() => parseMappingFile(join(dir, "missing.json")), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mapping validation: relative, root target, from==to, unknown mode, same from conflict", () => {
  expectMappingError(() => parseCliMappings([{ from: "relative/old", to: "/abs/new", mode: "exact" }]), 2);
  expectMappingError(() => parseCliMappings([{ from: "/abs/old", to: "/", mode: "exact" }]), 2);
  expectMappingError(() => parseCliMappings([{ from: "/a", to: "/a", mode: "exact" }]), 2);
  expectMappingError(() => parseCliMappings([{ from: "/a", to: "/b", mode: "bogus" }]), 2);
  expectMappingError(
    () =>
      parseCliMappings([
        { from: "/a", to: "/b", mode: "exact" },
        { from: "/a", to: "/c", mode: "exact" },
      ]),
    3,
    "overlapping-mappings",
  );
  expectMappingError(
    () =>
      parseCliMappings([
        { from: "/a", to: "/b", mode: "subtree" },
        { from: "/a/sub", to: "/c", mode: "exact" },
      ]),
    3,
    "overlapping-mappings",
  );
});

test("mapping rejects unresolved tilde, malformed file URLs and NUL on either side as usage errors", () => {
  for (const path of ["~someone/dir", "file://other-host/path", "file:///a%2Fb", "/a\0b", "file:///a%00b", "/a\0/../b", "file:///a%00/../b"]) {
    expectMappingError(() => parseCliMappings([{ from: path, to: "/new" }]), 2);
    expectMappingError(() => parseCliMappings([{ from: "/old", to: path }]), 2);
  }
  const [valid] = parseCliMappings([{ from: "file:///old%20dir", to: "~/new" }]);
  assert.equal(valid.from, "/old dir");
  assert.equal(valid.to, join(homedir(), "new"));
});

test("TSV rejects shifted and extra columns instead of silently changing the mapping", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rehome-tsv-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "map.tsv");
  for (const line of ["\t/a\t/b", "/a\t/b\texact\t/c", "/a\t/b\t\tsubtree"]) {
    writeFileSync(file, line + "\n");
    expectMappingError(() => parseMappingFile(file), 2);
  }
});

test("subtree output can reach a second source below the target root (D5)", () => {
  // /a/b/b would become /a/b, then /a on a second run.
  const upwards = { from: "/a/b", to: "/a", mode: "subtree" };
  expectMappingError(() => parseCliMappings([upwards]), 3, "mapping-chain-ambiguous");
  assert.equal(parseCliMappings([{ ...upwards, mode: "exact" }]).length, 1);
  const tree = { from: "/a", to: "/b", mode: "subtree" };
  for (const mode of ["exact", "subtree"]) {
    const next = { from: "/b/child", to: "/c", mode };
    for (const pairs of [[tree, next], [next, tree]]) {
      expectMappingError(() => parseCliMappings(pairs), 3, "mapping-chain-ambiguous");
    }
    assert.equal(parseCliMappings([{ ...tree, mode: "exact" }, next]).length, 2);
    assert.equal(parseCliMappings([tree, { ...next, from: "/b2/child" }]).length, 2);
  }
});

test("mapping chain / cycle rejection (D5)", () => {
  expectMappingError(
    () =>
      parseCliMappings([
        { from: "/a", to: "/b", mode: "subtree" },
        { from: "/b", to: "/c", mode: "subtree" },
      ]),
    3,
    "mapping-chain-ambiguous",
  );
  expectMappingError(
    () =>
      parseCliMappings([
        { from: "/a", to: "/b", mode: "exact" },
        { from: "/b", to: "/a", mode: "exact" },
      ]),
    3,
    "mapping-chain-ambiguous",
  );
  expectMappingError(
    () =>
      parseCliMappings([
        { from: "/a", to: "/b/c", mode: "subtree" },
        { from: "/b", to: "/z", mode: "subtree" },
      ]),
    3,
    "mapping-chain-ambiguous",
  );
  // validateMappings called on already-normalized entries (cross-source)
  expectMappingError(
    () =>
      validateMappings([
        { from: "/a", to: "/b", mode: "subtree" },
        { from: "/b", to: "/c", mode: "subtree" },
      ]),
    3,
    "mapping-chain-ambiguous",
  );
});

test("subtree prefix boundary golden and path normalization", () => {
  const mappings = parseCliMappings([{ from: "/home/u/", to: "/home/v", mode: "subtree" }]);
  assert.equal(findMapping(mappings, "/home/u"), mappings[0]);
  assert.equal(findMapping(mappings, "/home/u/proj"), mappings[0]);
  assert.equal(findMapping(mappings, "/home/u/a/../proj"), mappings[0]);
  assert.equal(findMapping(mappings, "/home/u1001"), null);
  assert.equal(findMapping(mappings, "/home/u1001/proj"), null);
  assert.equal(findMapping(mappings, "/home/u-agent-extras"), null);
  assert.equal(applyMapping(mappings[0], "/home/u"), "/home/v");
  assert.equal(applyMapping(mappings[0], "/home/u/proj"), "/home/v/proj");
  assert.equal(applyMapping(mappings[0], "/home/u/a/../proj"), "/home/v/proj");
  assert.equal(applyMapping(mappings[0], "/home/u/中文"), "/home/v/中文");

  const exact = parseCliMappings([{ from: "/home/u/old-app", to: "/home/u/new-app", mode: "exact" }]);
  assert.equal(findMapping(exact, "/home/u/old-app"), exact[0]);
  assert.equal(findMapping(exact, "/home/u/old-app/sub"), null);
  assert.equal(findMapping(exact, "/home/u/old-app2"), null);
  assert.deepEqual(reverseMap(exact, "/home/u/new-app"), { mapping: exact[0], oldCwd: "/home/u/old-app" });
  assert.equal(reverseMap(exact, "/home/u/new-app/sub"), null);

  const sub = parseCliMappings([{ from: "/a/b-c", to: "/x/y", mode: "subtree" }]);
  assert.equal(findMapping(sub, "/a/b-c/child"), sub[0]);
  assert.equal(findMapping(sub, "/a-b/c"), null);
});
