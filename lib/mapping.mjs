/**
 * Mapping parsing and validation (§6.2, D5, D12).
 * Exit code contract:
 *   2: usage / mapping format errors
 *   3: overlapping-mappings / mapping-chain-ambiguous (must be resolved by hand)
 */
import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isPathWithin, resolvePath, pathsEqual, encodeBucketName } from "./paths.mjs";

export class MappingError extends Error {
  constructor(message, { exitCode = 2, conflictClass = null, details = [] } = {}) {
    super(message);
    this.name = "MappingError";
    this.exitCode = exitCode;
    this.conflictClass = conflictClass;
    this.details = details;
  }
}

const VALID_MODES = new Set(["subtree", "exact"]);

function normalizeMappingInput(raw, origin) {
  if (!raw || typeof raw.from !== "string" || typeof raw.to !== "string") {
    throw new MappingError(`invalid mapping entry (${origin}): from/to must be strings`);
  }
  const fromRaw = raw.from.trim();
  const toRaw = raw.to.trim();
  if (!fromRaw || !toRaw) {
    throw new MappingError(`invalid mapping entry (${origin}): empty from/to`);
  }
  if (!isAbsolute(fromRaw) && !fromRaw.startsWith("~") && !fromRaw.startsWith("file://")) {
    throw new MappingError(`invalid mapping entry (${origin}): from must be absolute: ${fromRaw}`);
  }
  if (!isAbsolute(toRaw) && !toRaw.startsWith("~") && !toRaw.startsWith("file://")) {
    throw new MappingError(`invalid mapping entry (${origin}): to must be absolute: ${toRaw}`);
  }
  const from = resolvePath(fromRaw);
  const to = resolvePath(toRaw);
  if (to === sep || /^[a-zA-Z]:[\\/]?$/.test(to)) {
    throw new MappingError(`invalid mapping entry (${origin}): target must not be filesystem root: ${to}`);
  }
  if (from === sep) {
    throw new MappingError(`invalid mapping entry (${origin}): source must not be filesystem root`);
  }
  if (pathsEqual(from, to)) {
    throw new MappingError(`invalid mapping entry (${origin}): from and to are identical: ${from}`);
  }
  const mode = raw.mode === undefined || raw.mode === null || raw.mode === "" ? "exact" : String(raw.mode);
  if (!VALID_MODES.has(mode)) {
    throw new MappingError(`invalid mapping entry (${origin}): unknown mode "${mode}" (expected subtree|exact)`);
  }
  return { from, to, mode };
}

export function parseMappingFile(filePath) {
  if (!existsSync(filePath)) {
    throw new MappingError(`mapping file not found: ${filePath}`);
  }
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new MappingError(`cannot read mapping file ${filePath}: ${error.message}`);
  }
  const trimmed = text.trim();
  if (!trimmed) throw new MappingError(`mapping file is empty: ${filePath}`);
  let entries;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new MappingError(`invalid JSON in mapping file ${filePath}: ${error.message}`);
    }
    if (Array.isArray(parsed)) {
      entries = parsed.map((m, i) => normalizeMappingInput(m, `${filePath}#${i}`));
    } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.mappings)) {
      if (parsed.version !== undefined && parsed.version !== 1) {
        throw new MappingError(`unsupported mapping file version ${parsed.version} in ${filePath}`);
      }
      entries = parsed.mappings.map((m, i) => normalizeMappingInput(m, `${filePath}#mappings[${i}]`));
    } else {
      throw new MappingError(`invalid mapping file ${filePath}: expected {"version":1,"mappings":[...]}`);
    }
  } else {
    entries = [];
    const lines = text.split(/\r?\n/);
    for (let ln = 0; ln < lines.length; ln++) {
      const line = lines[ln].trim();
      if (!line || line.startsWith("#")) continue;
      const cols = line.split("\t");
      if (cols.length < 2) {
        throw new MappingError(`invalid TSV mapping at ${filePath}:${ln + 1}: expected old<TAB>new[<TAB>subtree|exact]`);
      }
      entries.push(
        normalizeMappingInput(
          { from: cols[0], to: cols[1], mode: cols[2] ? cols[2].trim() : undefined },
          `${filePath}:${ln + 1}`,
        ),
      );
    }
  }
  if (entries.length === 0) throw new MappingError(`mapping file has no mappings: ${filePath}`);
  validateMappings(entries);
  return entries;
}

export function parseCliMappings(rawPairs) {
  const entries = rawPairs.map((p, i) => normalizeMappingInput(p, `cli#${i}`));
  validateMappings(entries);
  return entries;
}

export function validateMappings(entries) {
  // Reject self-containing subtree mappings (to inside/equal to from): they are not
  // idempotent (a second apply would nest further) and make reverseMap ambiguous.
  for (const m of entries) {
    if (m.mode === "subtree" && isPathWithin(m.from, m.to)) {
      throw new MappingError(
        `mapping-chain-ambiguous: "${m.from}" -> "${m.to}" lands inside its own source subtree; merge into an explicit non-nested mapping`,
        { exitCode: 3, conflictClass: "mapping-chain-ambiguous", details: [m] },
      );
    }
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      const sameFrom = pathsEqual(a.from, b.from);
      const aCoversB = a.mode === "subtree" && isPathWithin(a.from, b.from);
      const bCoversA = b.mode === "subtree" && isPathWithin(b.from, a.from);
      if (sameFrom || aCoversB || bCoversA) {
        throw new MappingError(
          `overlapping-mappings: "${a.from}" -> "${a.to}" overlaps "${b.from}" -> "${b.to}"`,
          { exitCode: 3, conflictClass: "overlapping-mappings", details: [a, b] },
        );
      }
    }
  }
  // Mapping chains / cycles (D5): any mapping's `to` inside another mapping's `from` subtree
  for (let i = 0; i < entries.length; i++) {
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue;
      const a = entries[i];
      const b = entries[j];
      if (pathsEqual(resolvePath(b.from), resolvePath(a.to)) || (b.mode === "subtree" && isPathWithin(b.from, a.to))) {
        throw new MappingError(
          `mapping-chain-ambiguous: "${a.from}" -> "${a.to}" lands inside "${b.from}" -> "${b.to}"; merge into explicit single-hop mappings`,
          { exitCode: 3, conflictClass: "mapping-chain-ambiguous", details: [a, b] },
        );
      }
    }
  }
}

export function findMapping(mappings, cwd) {
  const resolved = resolvePath(cwd);
  for (const m of mappings) {
    if (m.mode === "exact") {
      if (pathsEqual(resolved, m.from)) return m;
    } else if (isPathWithin(m.from, resolved)) {
      return m;
    }
  }
  return null;
}

export function applyMapping(mapping, cwd) {
  const resolved = resolvePath(cwd);
  if (mapping.mode === "exact") return mapping.to;
  if (pathsEqual(resolved, mapping.from)) return mapping.to;
  const rel = relative(mapping.from, resolved);
  return resolvePath(join(mapping.to, rel));
}

export function reverseMap(mappings, cwd) {
  const resolved = resolvePath(cwd);
  for (const m of mappings) {
    if (m.mode === "exact") {
      if (pathsEqual(resolved, m.to)) return { mapping: m, oldCwd: m.from };
    } else if (isPathWithin(m.to, resolved)) {
      if (pathsEqual(resolved, m.to)) return { mapping: m, oldCwd: m.from };
      const rel = relative(m.to, resolved);
      return { mapping: m, oldCwd: resolvePath(join(m.from, rel)) };
    }
  }
  return null;
}

export function describeMappings(mappings) {
  return mappings.map((m) => ({ from: m.from, to: m.to, mode: m.mode }));
}

export function targetBucketForCwd(sessionsDir, cwd) {
  return join(sessionsDir, encodeBucketName(cwd));
}
