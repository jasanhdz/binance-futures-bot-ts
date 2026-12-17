/**
 * Synchronous, durable filesystem primitives for the layout migration: every
 * mutation is followed by an fsync of the file and/or its directory, so a crash
 * leaves either the old or the new name on disk, never a half-written file under
 * a final name.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function fsyncDir(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function fsyncFile(file: string): void {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** mkdir -p, fsyncing every directory it creates (and its parent). */
export function ensureDirDurable(directory: string): void {
  if (exists(directory)) return;
  ensureDirDurable(path.dirname(directory));
  try {
    fs.mkdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  fsyncDir(path.dirname(directory));
}

/** Writes `content` to a temp file, fsyncs it, renames it over `target`, fsyncs the directory. */
export function writeFileAtomic(target: string, content: string): void {
  ensureDirDurable(path.dirname(target));
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fsyncFile(temporary);
  fs.renameSync(temporary, target);
  fsyncDir(path.dirname(target));
}

/** Appends one line and fsyncs it (migration log). */
export function appendLineDurable(file: string, line: string): void {
  ensureDirDurable(path.dirname(file));
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, `${line}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sha256(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Byte-for-byte equality of two regular files (size first, then sha256). */
export function sameContent(a: string, b: string): boolean {
  const statA = fs.statSync(a);
  const statB = fs.statSync(b);
  if (!statA.isFile() || !statB.isFile()) return false;
  if (statA.size !== statB.size) return false;
  return sha256(a) === sha256(b);
}

/**
 * Copies `source` to `target` through `<target>.migrating` (copy, fsync, rename,
 * fsync dir). Used when a rename crosses filesystems (EXDEV). The source is kept.
 */
export function copyFileDurable(source: string, target: string): void {
  ensureDirDurable(path.dirname(target));
  const temporary = `${target}.migrating`;
  fs.copyFileSync(source, temporary);
  fsyncFile(temporary);
  fs.renameSync(temporary, target);
  fsyncDir(path.dirname(target));
}
