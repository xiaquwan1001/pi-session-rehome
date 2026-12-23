import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotTree } from "../lib/snapshot.mjs";
import { runCli } from "./helpers.mjs";

test("selftest: green offline, no network, never touches fake HOME or real ~/.pi/agent", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "pi-session-rehome-fakehome-"));
  try {
    const before = snapshotTree(fakeHome);
    const r = runCli(["selftest"], { env: { HOME: fakeHome } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^PASS /m);
    assert.match(r.stdout, /^selftest: [1-9][0-9]* checks passed$/m);
    assert.ok(!/^FAIL /m.test(r.stdout));
    assert.ok(!/^SKIP /m.test(r.stdout));
    assert.deepEqual(snapshotTree(fakeHome), before, "HOME untouched (no .pi, no state)");
    assert.equal(existsSync(join(fakeHome, ".pi")), false);
    assert.equal(existsSync(join(fakeHome, ".local")), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
