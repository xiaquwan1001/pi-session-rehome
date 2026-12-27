/**
 * Session header discovery and fidelity-preserving field rewriting.
 *
 * Mirrors pi session-manager.ts semantics (read-only):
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
import { isAbsolute } from "node:path";

export const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;
const READ_CHUNK = 4096;
const HASH_CHUNK = 256 * 1024;

export const CURRENT_SESSION_VERSION_BASELINE = 3;

export function discoverHeader(filePath) {
  const stats = statSync(filePath);
  if (stats.size === 0) {
    return { status: "empty-file", fileSize: 0, header: null };
  }

  const fd = openSync(filePath, "r");
  try {
    let scannedBytes = 0;
    let lineStart = 0;
    let lineParts = [];
    const chunk = Buffer.allocUnsafe(READ_CHUNK);

    const processLine = (lineBuf, startOffset, hadNewline) => {
      const text = lineBuf.toString("utf8");
      if (!text.trim()) return null;
      let entry;
      try {
        entry = JSON.parse(text);
      } catch {
        return null;
      }
      // Mirror upstream parseSessionEntryLine: falsy parse results are skipped.
      if (!entry) return null;
      const lineEnd = startOffset + lineBuf.length;
      if (
        typeof entry !== "object" ||
        entry === null ||
        entry.type !== "session" ||
        typeof entry.id !== "string"
      ) {
        return {
          status: "unparsable-header",
          fileSize: stats.size,
          header: null,
          lineStart: startOffset,
          lineEnd,
          rawLine: Buffer.from(lineBuf),
        };
      }
      return {
        status: "header",
        header: entry,
        fileSize: stats.size,
        lineStart: startOffset,
        lineEnd,
        terminatorEnd: hadNewline ? lineEnd + 1 : lineEnd,
        hadNewline,
        rawLine: Buffer.from(lineBuf),
      };
    };

    while (true) {
      // The 1 MiB scan limit bounds the current candidate line (skipped
      // blank/malformed lines end their own line budget).
      const lineLimitEnd = lineStart + MAX_SESSION_HEADER_SCAN_BYTES;
      if (scannedBytes >= lineLimitEnd) {
        // Probe for EOF/newline so a header line that is exactly 1 MiB (with or
        // without a trailing newline) is still accepted, while any additional
        // header byte exceeds the bounded scan.
        const probe = Buffer.allocUnsafe(1);
        const probeRead = readSync(fd, probe, 0, 1, null);
        if (probeRead === 0) {
          if (lineParts.length > 0) {
            const lineBuf = Buffer.concat(lineParts);
            const result = processLine(lineBuf, lineStart, false);
            if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
          }
          return { status: "unparsable-header", fileSize: stats.size, header: null };
        }
        if (probe[0] === 0x0a) {
          const lineBuf = lineParts.length > 0 ? Buffer.concat(lineParts) : Buffer.alloc(0);
          const result = processLine(lineBuf, lineStart, true);
          if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
          // Skipped blank/malformed line ended at the limit; continue with the next line.
          scannedBytes += 1;
          lineStart += lineBuf.length + 1;
          lineParts = [];
          continue;
        }
        return { status: "header-scan-limit", fileSize: stats.size, header: null };
      }

      const toRead = Math.min(chunk.length, lineLimitEnd - scannedBytes);
      const bytesRead = readSync(fd, chunk, 0, toRead, null);
      if (bytesRead === 0) {
        if (lineParts.length > 0) {
          const lineBuf = Buffer.concat(lineParts);
          const result = processLine(lineBuf, lineStart, false);
          if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
        }
        return { status: "unparsable-header", fileSize: stats.size, header: null };
      }
      const chunkStart = scannedBytes;
      scannedBytes += bytesRead;
      const buf = chunk.subarray(0, bytesRead);
      let segStart = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 0x0a) {
          // Copy: chunk is reused by the next readSync, so subarray views into it
          // cannot survive across chunks.
          const part = Buffer.from(buf.subarray(segStart, i));
          lineParts.push(part);
          const lineBuf = lineParts.length === 1 ? part : Buffer.concat(lineParts);
          const result = processLine(lineBuf, lineStart, true);
          if (result) return withTrailingNewlineCheck(filePath, stats.size, result);
          lineStart = chunkStart + i + 1;
          lineParts = [];
          segStart = i + 1;
        }
      }
      if (segStart < buf.length) {
        lineParts.push(Buffer.from(buf.subarray(segStart)));
      }
    }
  } finally {
    closeSync(fd);
  }
}

function withTrailingNewlineCheck(filePath, fileSize, result) {
  if (result.status !== "header") return result;
  let hasTrailingNewline = false;
  if (fileSize > 0) {
    const fd = openSync(filePath, "r");
    try {
      const b = Buffer.allocUnsafe(1);
      if (readSync(fd, b, 0, 1, fileSize - 1) === 1) {
        hasTrailingNewline = b[0] === 0x0a;
      }
    } finally {
      closeSync(fd);
    }
  }
  result.hasTrailingNewline = hasTrailingNewline;
  return result;
}

function isWsByte(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function scanStringEnd(s, quoteIndex) {
  let i = quoteIndex + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === '"') return i + 1;
    i++;
  }
  return -1;
}

function scanValueEnd(s, i) {
  const c = s[i];
  if (c === '"') return scanStringEnd(s, i);
  if (c === "{" || c === "[") {
    const open = c;
    const close = c === "{" ? "}" : "]";
    let depth = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"') {
        const end = scanStringEnd(s, i);
        if (end === -1) return -1;
        i = end;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  while (i < s.length && !isWsByte(s.charCodeAt(i)) && s[i] !== "," && s[i] !== "}" && s[i] !== "]") {
    i++;
  }
  return i;
}

/**
 * Scan the top-level object of a header line buffer.
 * Returns null if the line is not a top-level JSON object.
 */
export function scanTopLevelKeys(lineBuf) {
  const s = lineBuf.toString("latin1");
  let i = 0;
  const n = s.length;
  const skipWs = () => {
    while (i < n && isWsByte(s.charCodeAt(i))) i++;
  };
  skipWs();
  if (s[i] !== "{") return null;
  i++;
  const fields = {
    cwd: { present: false, duplicates: 0, escaped: false, valueStart: -1, valueEnd: -1, rawValue: null },
    parentSession: { present: false, duplicates: 0, escaped: false, valueStart: -1, valueEnd: -1, rawValue: null },
  };
  const ambiguousKeys = [];
  skipWs();
  if (s[i] === "}") {
    return { fields, ambiguous: false, ambiguousKeys };
  }
  while (i < n) {
    skipWs();
    if (s[i] === "}") break;
    if (s[i] !== '"') return null;
    const keyStart = i;
    const keyEnd = scanStringEnd(s, i);
    if (keyEnd === -1) return null;
    const rawKeyText = lineBuf.subarray(keyStart, keyEnd).toString("utf8");
    let decodedKey;
    try {
      decodedKey = JSON.parse(rawKeyText);
    } catch {
      return null;
    }
    i = keyEnd;
    skipWs();
    if (s[i] !== ":") return null;
    i++;
    skipWs();
    const valueStart = i;
    const valueEnd = scanValueEnd(s, i);
    if (valueEnd === -1 || valueEnd <= valueStart) return null;
    const rawValue = lineBuf.subarray(valueStart, valueEnd);
    i = valueEnd;

    if (decodedKey === "cwd" || decodedKey === "parentSession") {
      const field = fields[decodedKey];
      const directLiteral = rawKeyText === `"${decodedKey}"`;
      if (!directLiteral) {
        field.escaped = true;
        ambiguousKeys.push(`${decodedKey}:escaped-key`);
      }
      if (field.present) {
        field.duplicates += 1;
        ambiguousKeys.push(`${decodedKey}:duplicate-key`);
      } else {
        field.present = true;
        field.valueStart = valueStart;
        field.valueEnd = valueEnd;
        field.rawValue = rawValue;
      }
    }

    skipWs();
    if (s[i] === ",") {
      i++;
      continue;
    }
    if (s[i] === "}") break;
    return null;
  }
  return { fields, ambiguous: ambiguousKeys.length > 0, ambiguousKeys };
}

export function rawJsonValueToString(field) {
  if (!field || !field.present || !field.rawValue) return { ok: false, value: undefined };
  try {
    const parsed = JSON.parse(field.rawValue.toString("utf8"));
    if (typeof parsed !== "string") return { ok: false, value: undefined };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, value: undefined };
  }
}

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
export function analyzeHeaderFileBasic(filePath) {
  const discovered = discoverHeader(filePath);
  if (discovered.status !== "header") return discovered;
  const scan = scanTopLevelKeys(discovered.rawLine);
  if (!scan) {
    return { ...discovered, status: "unparsable-header", header: null };
  }
  const cwdField = scan.fields.cwd;
  let headerCwd = undefined;
  let cwdIsString = false;
  if (cwdField.present) {
    const parsed = rawJsonValueToString(cwdField);
    // A session cwd must be a non-empty absolute path. Relative/empty values would otherwise
    // resolve against the rehome process cwd and could silently migrate the wrong session.
    cwdIsString = parsed.ok && typeof parsed.value === "string" && parsed.value.length > 0 && isAbsolute(parsed.value);
    if (cwdIsString) headerCwd = parsed.value;
  }
  const parentParsed = rawJsonValueToString(scan.fields.parentSession);
  const stats = statSync(filePath);
  return {
    ...discovered,
    scan,
    keyAmbiguous: scan.ambiguous,
    ambiguousKeys: scan.ambiguousKeys,
    headerCwd,
    cwdIsString,
    missingHeaderCwd: !cwdIsString,
    parentSession: parentParsed.ok ? parentParsed.value : null,
    version: typeof discovered.header.version === "number" ? discovered.header.version : null,
    sessionId: discovered.header.id,
    sourceSize: stats.size,
    sourceMtimeMs: Math.round(stats.mtimeMs),
  };
}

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
