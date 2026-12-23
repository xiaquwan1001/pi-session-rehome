import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SESSION_HEADER_SCAN_BYTES,
  analyzeHeaderFileBasic,
  analyzeHeaderFileWithHashes,
  discoverHeader,
  rewriteHeaderLine,
  scanTopLevelKeys,
} from "../lib/header.mjs";

function tmpDir() {
  return mkdtempSync(join(tmpdir(), "pi-session-rehome-header-"));
}

test("D1 header fidelity: only cwd/parentSession value ranges change", () => {
  const dir = tmpDir();
  try {
    const rawHeader =
      `{"type":"session","version":3,"id":"sess-x","timestamp":"2026-01-01T00:00:00.000Z",` +
      `"big":12345678901234567890,"escaped":"v\\u0041","nestedTrap":{"cwd":"trap","parentSession":"trap"},` +
      `"valueTrap":"text with \\"cwd\\" and \\"parentSession\\" inside",` +
      `"cwd":"/home/u/old-app","parentSession":"/sessions/old/parent.jsonl","emoji":"😀 中文"}`;
    const tail = `\n{"type":"message","id":"m1","message":{"sections":{"cwd":"/home/u/old-app"}}}\n`;
    const file = join(dir, "sess.jsonl");
    writeFileSync(file, `${rawHeader}${tail}`);
    const disc = discoverHeader(file);
    assert.equal(disc.status, "header");
    assert.equal(disc.hasTrailingNewline, true);
    const scan = scanTopLevelKeys(disc.rawLine);
    assert.equal(scan.ambiguous, false);
    const rewritten = rewriteHeaderLine(disc.rawLine, scan, {
      newCwd: "/home/u/new-app",
      newParentSession: "/sessions/new/parent.jsonl",
    });
    assert.equal(rewritten.ok, true);
    const newLine = rewritten.buffer.toString("utf8");
    // Expected: replace exactly the two value byte ranges
    const cwdField = scan.fields.cwd;
    const parentField = scan.fields.parentSession;
    const expected =
      disc.rawLine.subarray(0, cwdField.valueStart).toString("utf8") +
      JSON.stringify("/home/u/new-app") +
      disc.rawLine.subarray(cwdField.valueEnd, parentField.valueStart).toString("utf8") +
      JSON.stringify("/sessions/new/parent.jsonl") +
      disc.rawLine.subarray(parentField.valueEnd).toString("utf8");
    assert.equal(newLine, expected);
    assert.ok(newLine.includes("12345678901234567890"), "20-digit integer preserved verbatim");
    assert.ok(newLine.includes(`"escaped":"v\\u0041"`), "escape sequence preserved");
    assert.ok(newLine.includes(`"nestedTrap":{"cwd":"trap","parentSession":"trap"}`), "nested same-name keys untouched");
    assert.ok(newLine.includes("text with"), "value string containing cwd untouched");
    assert.ok(newLine.includes(`"emoji":"😀 中文"`), "non-ASCII/emoji preserved");
    const after = readFileSync(file, "utf8");
    assert.equal(after, `${rawHeader}${tail}`, "source file untouched by analysis/rewrite");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D1 ambiguity: duplicate cwd/parentSession keys and escaped key names are rejected", () => {
  const dup = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"d","cwd":"/a","cwd":"/b"}`));
  assert.equal(dup.ambiguous, true);
  assert.ok(dup.ambiguousKeys.includes("cwd:duplicate-key"));
  const dupParent = scanTopLevelKeys(
    Buffer.from(`{"type":"session","id":"d","parentSession":"/a","parentSession":"/b"}`),
  );
  assert.equal(dupParent.ambiguous, true);
  const escaped = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"e","\\u0063wd":"/a"}`));
  assert.equal(escaped.ambiguous, true);
  assert.ok(escaped.ambiguousKeys.includes("cwd:escaped-key"));
  const escapedParent = scanTopLevelKeys(
    Buffer.from(`{"type":"session","id":"e","parent\\u0053ession":"/a"}`),
  );
  assert.equal(escapedParent.ambiguous, true);
  // rewriting ambiguous scan must refuse
  const result = rewriteHeaderLine(Buffer.from(`{"type":"session","id":"d","cwd":"/a","cwd":"/b"}`), dup, {
    newCwd: "/new",
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "header-key-ambiguous");
  // non-target escaped key is ignored safely
  const otherEscaped = scanTopLevelKeys(Buffer.from(`{"type":"session","id":"e","ti\\u006dle":"x","cwd":"/a"}`));
  assert.equal(otherEscaped.ambiguous, false);
  assert.equal(otherEscaped.fields.cwd.present, true);
});

test("header discovery skips leading blank/malformed lines and preserves offsets", () => {
  const dir = tmpDir();
  try {
    const file = join(dir, "leading.jsonl");
    const content = `\n{broken json\n\n{"type":"session","version":3,"id":"lead","cwd":"/old"}\n{"type":"message"}\n`;
    writeFileSync(file, content);
    const disc = discoverHeader(file);
    assert.equal(disc.status, "header");
    assert.equal(disc.header.id, "lead");
    assert.equal(content.slice(disc.lineStart, disc.lineEnd).startsWith(`{"type":"session"`), true);
    assert.equal(disc.lineStart, content.indexOf(`{"type":"session"`));
    // rewriting keeps leading bytes verbatim
    const scan = scanTopLevelKeys(disc.rawLine);
    const rw = rewriteHeaderLine(disc.rawLine, scan, { newCwd: "/new" });
    const rebuilt = content.slice(0, disc.lineStart) + rw.buffer.toString("utf8") + content.slice(disc.lineEnd);
    assert.ok(rebuilt.startsWith(`\n{broken json\n\n`));
    assert.ok(rebuilt.includes(`"cwd":"/new"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CRLF and missing trailing newline are preserved; scan limit reported", () => {
  const dir = tmpDir();
  try {
    const crlf = join(dir, "crlf.jsonl");
    writeFileSync(crlf, `{"type":"session","version":3,"id":"c","cwd":"/old"}\r\n{"type":"message"}\r\n`);
    const d = discoverHeader(crlf);
    assert.equal(d.status, "header");
    assert.equal(d.rawLine.toString("utf8").endsWith("\r"), true);
    const rw = rewriteHeaderLine(d.rawLine, scanTopLevelKeys(d.rawLine), { newCwd: "/new" });
    assert.equal(rw.ok, true);
    assert.equal(rw.buffer.toString("utf8").endsWith("\r"), true);

    const noNl = join(dir, "no-nl.jsonl");
    writeFileSync(noNl, `{"type":"session","version":3,"id":"n","cwd":"/old"}\n{"type":"message"}`);
    assert.equal(discoverHeader(noNl).hasTrailingNewline, false);

    const empty = join(dir, "empty.jsonl");
    writeFileSync(empty, "");
    assert.equal(discoverHeader(empty).status, "empty-file");

    const nonSession = join(dir, "msg.jsonl");
    writeFileSync(nonSession, `{"type":"message","id":"m"}\n`);
    assert.equal(discoverHeader(nonSession).status, "unparsable-header");

    const big = join(dir, "big.jsonl");
    writeFileSync(big, `{"type":"session","id":"big","cwd":"/old","pad":"${"a".repeat(MAX_SESSION_HEADER_SCAN_BYTES + 100)}"}\n`);
    assert.equal(discoverHeader(big).status, "header-scan-limit");

    const blankOnly = join(dir, "blank.jsonl");
    writeFileSync(blankOnly, "\n\n   \n");
    assert.equal(discoverHeader(blankOnly).status, "unparsable-header");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzeHeaderFileWithHashes: source/nonHeader/plannedTarget hashes", () => {
  const dir = tmpDir();
  try {
    const file = join(dir, "hash.jsonl");
    const header = `{"type":"session","version":3,"id":"h","cwd":"/old"}`;
    const body = `{"type":"message","id":"m1","text":"tail"}\n`;
    const tail = `\n${body}`;
    writeFileSync(file, `${header}${tail}`);
    const base = analyzeHeaderFileBasic(file);
    const plain = analyzeHeaderFileWithHashes(file, {});
    assert.equal(plain.hashes.plannedTargetSha256, plain.hashes.sourceSha256);
    const nonHeaderExpected = createHash("sha256").update(Buffer.from(body)).digest("hex");
    assert.equal(plain.hashes.nonHeaderSha256, nonHeaderExpected);
    const rewritten = analyzeHeaderFileWithHashes(file, { newCwd: "/new" });
    assert.notEqual(rewritten.hashes.plannedTargetSha256, rewritten.hashes.sourceSha256);
    assert.equal(rewritten.hashes.nonHeaderSha256, plain.hashes.nonHeaderSha256, "non-header hash unchanged");
    assert.equal(rewritten.sourceSize, Buffer.byteLength(header + tail));
    assert.equal(typeof rewritten.sourceMtimeMs, "number");
    assert.equal(base.terminatorEnd, Buffer.byteLength(header) + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
