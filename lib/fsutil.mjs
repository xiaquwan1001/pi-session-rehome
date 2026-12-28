/**
 * Small filesystem helpers shared by apply/verify/rollback.
 * No file is ever overwritten silently: callers check destination absence first.
 */
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";

export class RehomeError extends Error {
  constructor(message, { exitCode = 2, code = "rehome-error", details = null } = {}) {
    super(message);
    this.name = "RehomeError";
    this.exitCode = exitCode;
    this.code = code;
    this.details = details;
  }
}

export function fsyncDirSafe(dir) {
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // best-effort on platforms without directory fsync
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    offset += writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

export function writeFileFsync(filePath, buffer, { mode = null, flag = "wx" } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const fd = openSync(filePath, flag, mode ?? 0o666);
  try {
    writeAll(fd, Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), "utf8"));
    fsyncSync(fd);
    if (mode !== null) {
      try {
        // chmod via fd close/reopen is not exposed directly; chmod after close by caller if needed
      } catch {
        // ignore
      }
    }
  } finally {
    closeSync(fd);
  }
}

export function appendLineFsync(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const fd = openSync(filePath, "a");
  try {
    writeAll(fd, Buffer.from(text, "utf8"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function hashFileSha256(filePath, { end = null } = {}) {
  const hash = createHash("sha256");
  const stats = statSync(filePath);
  const limit = end === null || end === undefined ? stats.size : Math.min(end, stats.size);
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = 0;
    while (pos < limit) {
      const toRead = Math.min(buf.length, limit - pos);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export function readFilePrefix(filePath, length) {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const r = readSync(fd, buf, total, length - total, total);
      if (r === 0) break;
      total += r;
    }
    return buf.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

export function readWholeFile(filePath) {
  return readFileSync(filePath);
}

/** Recursively list entries without following symlinks. */
export function listTree(dir, base = dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    const relativePath = relative(base, full);
    if (st.isSymbolicLink()) {
      out.push({ path: full, relativePath, symlink: true, size: 0 });
    } else if (st.isDirectory()) {
      out.push({ path: full, relativePath, directory: true, symlink: false, size: 0 });
      listTree(full, base, out);
    } else if (st.isFile()) {
      out.push({ path: full, relativePath, symlink: false, size: st.size, mode: st.mode & 0o7777 });
    }
  }
  return out;
}

export function assertNoSymlinksInTree(dir, { code = "symlink-unsafe" } = {}) {
  if (!existsSync(dir)) return [];
  const entries = listTree(dir);
  const symlinks = entries.filter((e) => e.symlink);
  if (symlinks.length > 0) {
    throw new RehomeError(
      `refusing to follow symlink(s) inside ${dir}: ${symlinks.map((s) => s.relativePath).join(", ")}`,
      { exitCode: 2, code, details: symlinks.map((s) => s.path) },
    );
  }
  return entries;
}

/**
 * Copy a directory tree into `dst` (must not exist).
 * `onFile({ src, dst, relativePath, mode, size })` may return true when it wrote dst itself;
 * otherwise the file is copied verbatim with fsync. Symlinks are rejected (never followed).
 */
export function copyTreeNoFollow(
  srcDir,
  dstDir,
  { onDir = null, onFile = null, onSymlink = null, preserveTimes = true } = {},
) {
  const rootStat = lstatSync(srcDir);
  const applyTimes = (path, st) => {
    if (!preserveTimes) return;
    try {
      utimesSync(path, st.atime, st.mtime);
    } catch {
      // time preservation is best-effort where unsupported
    }
  };
  mkdirSync(dstDir, { recursive: true });
  fsyncDirSafe(dirname(dstDir));
  const walk = (src, dst, relBase) => {
    const entries = readdirSync(src, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const srcPath = join(src, entry.name);
      const dstPath = join(dst, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const st = lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        if (onSymlink) onSymlink({ srcPath, dstPath, relativePath: rel });
        throw new RehomeError(`refusing to follow symlink: ${srcPath}`, {
          exitCode: 2,
          code: "symlink-unsafe",
          details: [srcPath],
        });
      }
      if (st.isDirectory()) {
        mkdirSync(dstPath, { recursive: true });
        if (onDir) onDir({ srcPath, dstPath, relativePath: rel });
        walk(srcPath, dstPath, rel);
        applyTimes(dstPath, st);
      } else if (st.isFile()) {
        const mode = st.mode & 0o7777;
        if (onFile) {
          const handled = onFile({
            srcPath,
            dstPath,
            relativePath: rel,
            mode,
            size: st.size,
            atime: st.atime,
            mtime: st.mtime,
          });
          if (handled) {
            applyTimes(dstPath, st);
            continue;
          }
        }
        copyFileSync(srcPath, dstPath);
        try {
          chmodSync(dstPath, mode);
        } catch {
          // preserve mode is best-effort where unsupported
        }
        // The copy can already be read-only; timestamp restoration and fsync need no data writes.
        const fd = openSync(dstPath, "r");
        try {
          if (preserveTimes) {
            try {
              futimesSync(fd, st.atime, st.mtime);
            } catch {
              // best-effort on platforms without futimes
            }
          }
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
    }
  };
  walk(srcDir, dstDir, "");
  applyTimes(dstDir, rootStat);
  return dstDir;
}

/** Move a directory to a non-existent destination, with copy fallback across filesystems. */
export function moveDirNoFollow(srcDir, dstDir) {
  if (existsSync(dstDir)) {
    throw new RehomeError(`destination already exists: ${dstDir}`, {
      exitCode: 3,
      code: "target-companion-exists",
    });
  }
  mkdirSync(dirname(dstDir), { recursive: true });
  try {
    renameSync(srcDir, dstDir);
    fsyncDirSafe(dirname(dstDir));
    return;
  } catch (error) {
    if (!error || error.code !== "EXDEV") throw error;
  }
  copyTreeNoFollow(srcDir, dstDir);
  rmSync(srcDir, { recursive: true, force: true });
  fsyncDirSafe(dirname(dstDir));
}

/**
 * Rebuild a file by replacing byte range [headerStart, headerEnd) with replacementBytes.
 * Writes to `dstPath` (must not exist) with `mode`, fsyncs and returns hashes/sizes.
 */
export function writeReplacedRange({
  srcPath,
  dstPath,
  headerStart,
  headerEnd,
  replacementBytes,
  mode = 0o644,
  atimeMs = null,
  mtimeMs = null,
}) {
  const hash = createHash("sha256");
  const stats = statSync(srcPath);
  const fdIn = openSync(srcPath, "r");
  const fdOut = openSync(dstPath, "wx", mode);
  try {
    chmodSync(dstPath, mode);
  } catch {
    // mode preservation is best-effort where unsupported
  }
  let writtenSize = 0;
  const writeChunk = (buf) => {
    writeAll(fdOut, buf);
    hash.update(buf);
    writtenSize += buf.length;
  };
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    const copyRange = (start, end) => {
      let pos = start;
      while (pos < end) {
        const toRead = Math.min(buf.length, end - pos);
        const bytesRead = readSync(fdIn, buf, 0, toRead, pos);
        if (bytesRead === 0) break;
        writeChunk(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    };
    copyRange(0, headerStart);
    writeChunk(Buffer.isBuffer(replacementBytes) ? replacementBytes : Buffer.from(replacementBytes));
    copyRange(headerEnd, stats.size);
    const effectiveMtime = Number.isFinite(mtimeMs) ? mtimeMs : Number.isFinite(atimeMs) ? atimeMs : null;
    const effectiveAtime = Number.isFinite(atimeMs) ? atimeMs : effectiveMtime;
    if (effectiveMtime !== null) {
      futimesSync(fdOut, new Date(effectiveAtime), new Date(effectiveMtime));
    }
    fsyncSync(fdOut);
  } finally {
    closeSync(fdOut);
    closeSync(fdIn);
  }
  return { writtenSize, writtenSha256: hash.digest("hex") };
}

export function removeFileIfExists(path) {
  try {
    rmSync(path, { force: true });
  } catch {
    // ignore
  }
}

/** List symlink components from `root` (exclusive) down to `targetPath` (inclusive). */
export function symlinkComponentsWithin(root, targetPath) {
  const rootResolved = resolvePathSafe(root);
  const targetResolved = resolvePathSafe(targetPath);
  if (!(targetResolved === rootResolved || targetResolved.startsWith(rootResolved.endsWith("/") ? rootResolved : `${rootResolved}/`))) {
    return [];
  }
  const rel = targetResolved.slice(rootResolved.length).split("/").filter(Boolean);
  const out = [];
  let cursor = rootResolved;
  for (const part of rel) {
    cursor = `${cursor.replace(/\/$/, "")}/${part}`;
    try {
      if (lstatSync(cursor).isSymbolicLink()) out.push(cursor);
    } catch {
      // non-existent component cannot be a symlink
    }
  }
  return out;
}

function resolvePathSafe(p) {
  return String(p).replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}
