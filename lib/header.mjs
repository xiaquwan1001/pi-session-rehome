/**
 * Session header discovery and fidelity-preserving field rewriting.
 *
 * Read-only parsing (header discovery + top-level key scan) is delegated to the
 * zero-dependency `pi-session-jsonl` library, which mirrors pi session-manager.ts:
 *   - MAX_SESSION_HEADER_SCAN_BYTES = 1 MiB
 *   - skip blank/malformed lines, take the first parseable entry as header
 *   - header is valid iff type === "session" && typeof id === "string"
 *
 * Rewriting is D1: a JSON token-level scanner locates only top-level object
 * keys "cwd" / "parentSession" and records their value byte ranges. Duplicate
 * keys or escaped key spellings (e.g. "\u0063wd") are reported ambiguous and
 * never guessed. Every byte outside the replaced value ranges is preserved.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  MAX_SESSION_HEADER_SCAN_BYTES,
  analyzeHeaderFileBasic,
  discoverHeader,
  rawJsonValueToString,
  scanTopLevelKeys,
} from "pi-session-jsonl";

export {
  MAX_SESSION_HEADER_SCAN_BYTES,
  analyzeHeaderFileBasic,
  discoverHeader,
  rawJsonValueToString,
  scanTopLevelKeys,
};

const HASH_CHUNK = 256 * 1024;

export const CURRENT_SESSION_VERSION_BASELINE = 3;

/**
 * Replace top-level cwd / parentSession value byte ranges.
 * Caller must have checked scan.ambiguous === false.
 * `newCwd` / `newParentSession` undefined means "leave untouched".
 */
export function rewriteHeaderLine(lineBuf, scan, { newCwd, newParentSession } = {}) {
  if (!scan || scan.ambiguous) {
    return { ok: false, reason: scan ? "header-key-ambiguous" : "header-parse-failed" };
  }
  const replacements = [];
  if (newCwd !== undefined) {
    const f = scan.fields.cwd;
    if (!f.present) return { ok: false, reason: "missing-header-cwd" };
    replacements.push({ start: f.valueStart, end: f.valueEnd, bytes: Buffer.from(JSON.stringify(newCwd), "utf8") });
  }
  if (newParentSession !== undefined) {
    const f = scan.fields.parentSession;
    if (!f.present) return { ok: false, reason: "missing-parent-session" };
    replacements.push({ start: f.valueStart, end: f.valueEnd, bytes: Buffer.from(JSON.stringify(newParentSession), "utf8") });
  }
  if (replacements.length === 0) return { ok: true, buffer: Buffer.from(lineBuf) };
  replacements.sort((a, b) => a.start - b.start);
  const parts = [];
  let cursor = 0;
  for (const r of replacements) {
    if (r.start < cursor) return { ok: false, reason: "overlapping-replacement" };
    parts.push(lineBuf.subarray(cursor, r.start));
    parts.push(r.bytes);
    cursor = r.end;
  }
  parts.push(lineBuf.subarray(cursor));
  return { ok: true, buffer: Buffer.concat(parts) };
}

/** Hash concatenation of byte ranges (end may be null/number; use null for EOF). */
export function hashRanges(filePath, ranges) {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    const stats = statSync(filePath);
    const buf = Buffer.allocUnsafe(HASH_CHUNK);
    for (const range of ranges) {
      let pos = range.start;
      const end = range.end === null || range.end === undefined ? stats.size : Math.min(range.end, stats.size);
      while (pos < end) {
        const toRead = Math.min(buf.length, end - pos);
        const bytesRead = readSync(fd, buf, 0, toRead, pos);
        if (bytesRead === 0) break;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export function hashRewrittenFile(filePath, basic, rewrittenLineBuf) {
  const h = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    const stats = statSync(filePath);
    const buf = Buffer.allocUnsafe(HASH_CHUNK);
    let pos = 0;
    while (pos < basic.lineStart) {
      const toRead = Math.min(buf.length, basic.lineStart - pos);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead === 0) break;
      h.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    h.update(rewrittenLineBuf);
    pos = basic.lineEnd;
    while (pos < stats.size) {
      const toRead = Math.min(buf.length, stats.size - pos);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead === 0) break;
      h.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

/**
 * Analyze a session file: header discovery + D1 key scan.
 */
export function analyzeHeaderFileWithHashes(filePath, rewrite = {}) {
  const basic = analyzeHeaderFileBasic(filePath);
  if (basic.status !== "header") return basic;
  if (basic.keyAmbiguous || basic.missingHeaderCwd) return basic;
  const sourceSha256 = hashRanges(filePath, [{ start: 0, end: null }]);
  const nonHeaderSha256 = hashRanges(filePath, [{ start: basic.terminatorEnd, end: null }]);
  let plannedTargetSha256 = sourceSha256;
  const wantsCwdRewrite = rewrite.newCwd !== undefined;
  const wantsParentRewrite = rewrite.newParentSession !== undefined;
  if (wantsCwdRewrite || wantsParentRewrite) {
    const rewritten = rewriteHeaderLine(basic.rawLine, basic.scan, rewrite);
    if (!rewritten.ok) return { ...basic, rewriteError: rewritten.reason };
    plannedTargetSha256 = hashRewrittenFile(filePath, basic, rewritten.buffer);
  }
  return {
    ...basic,
    hashes: { sourceSha256, nonHeaderSha256, plannedTargetSha256 },
  };
}
