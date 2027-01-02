import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixture } from "../lib/selftest-fixtures.mjs";
import { snapshotTree, diffSnapshots } from "../lib/snapshot.mjs";
import { runCli, quietLivenessArgs } from "./helpers.mjs";

test("P2-14 invalid numeric args (--fresh-window abc, --min-free-bytes abc, negative) uniformly exit 2", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-cli-num-"));
  const fixture = buildFixture(root);
  const home = join(root, "fake-home");
  try {
    const before = snapshotTree(fixture.root);
    const cases = [
      ["plan", "--fresh-window", "abc", ...quietLivenessArgs(fixture), "--from", fixture.oldApp, "--to", fixture.newApp],
      ["plan", "--fresh-window", "-5", ...quietLivenessArgs(fixture), "--from", fixture.oldApp, "--to", fixture.newApp],
      ["apply", "--fresh-window", "abc", ...quietLivenessArgs(fixture), "--from", fixture.oldApp, "--to", fixture.newApp],
      ["apply", "--min-free-bytes", "abc", ...quietLivenessArgs(fixture), "--from", fixture.oldApp, "--to", fixture.newApp],
      ["verify", "--fresh-window", "abc", ...quietLivenessArgs(fixture), "--from", fixture.oldApp, "--to", fixture.newApp],
      ["scan", "--fresh-window", "abc"],
    ];
    for (const args of cases) {
      const r = runCli(args, { env: { HOME: home } });
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /invalid numeric value|missing value/i, args.join(" "));
    }
    assert.deepEqual(diffSnapshots(before, snapshotTree(fixture.root)), [], "invalid numeric args write nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-15 plan --print-checksum-input reports the default move mode and prints the rollback warning", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-rehome-cli-checksum-"));
  const fixture = buildFixture(root);
  const home = join(root, "fake-home");
  try {
    const r = runCli(
      [
        "plan",
        "--print-checksum-input",
        ...quietLivenessArgs(fixture),
        "--from",
        fixture.oldApp,
        "--to",
        fixture.newApp,
      ],
      { env: { HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const input = JSON.parse(r.stdout.trim());
    assert.equal(input.schema, "pi-session-rehome.plan/v2");
    assert.ok(r.stderr.includes("rollback-window:"), "rollback-window line printed for --print-checksum-input");
    assert.equal(input.mode, "move");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
