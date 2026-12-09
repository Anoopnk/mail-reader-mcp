// Rules for saved attachments: file names, allowed types, content check, and writing without ever overwriting.
// Name and type rules are adapted from redpop/apple-mail-mcp (MIT, (c) 2026 Martin Alker), packages/actions.
import { execFileSync } from 'node:child_process';
import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';

export const DEFAULT_ATTACHMENT_TYPES = [
  'pdf', 'png', 'jpg', 'jpeg', 'gif', 'heic', 'webp', 'txt', 'csv', 'md', 'ics', 'vcf', 'docx', 'xlsx', 'pptx', 'odt', 'ods',
];

/** Executable or launchable types: never saved, even if the configuration lists them. */
export const NEVER_ALLOWED = [
  'app', 'pkg', 'mpkg', 'dmg', 'command', 'sh', 'bash', 'zsh', 'tool', 'scpt', 'scptd', 'applescript', 'workflow', 'terminal', 'action',
  'jar', 'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'ps1', 'vbs', 'js', 'mjs', 'py', 'rb', 'pl', 'php', 'dylib', 'so', 'bin',
  'webloc', 'inetloc', 'fileloc', 'url', 'lnk', 'html', 'htm', 'svg', 'docm', 'xlsm', 'pptm',
];

const MAX_NAME_BYTES = 200;
// Path separators, control characters and text-direction characters (which can disguise an extension).
const FORBIDDEN = /[/\\:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

export function extensionOf(name: string): string | null {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1) return null;
  return name.slice(i + 1).toLowerCase();
}

/** A name that is safe as one path component; the extension is kept when the name must be shortened. */
export function safeFileName(name: string, fallback: string): string {
  let n = name.normalize('NFC').replace(FORBIDDEN, '_').trim().replace(/^\.+/, '');
  if (bytes(n) > MAX_NAME_BYTES) {
    const i = n.lastIndexOf('.');
    const ext = i > 0 && n.length - i <= 12 ? n.slice(i) : '';
    const stem = Array.from(ext === '' ? n : n.slice(0, i));
    while (stem.length > 0 && bytes(stem.join('') + ext) > MAX_NAME_BYTES) stem.pop();
    n = (stem.join('') + ext).replace(/^\.+/, '');
  }
  return n === '' ? fallback : n;
}

export function typeAllowed(name: string, allowed: string[]): boolean {
  const ext = extensionOf(name);
  return ext !== null && !NEVER_ALLOWED.includes(ext) && allowed.includes(ext);
}

const starts = (b: Uint8Array, sig: number[], at = 0): boolean => sig.every((v, i) => b[at + i] === v);
const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
const ZIP = [0x50, 0x4b, 0x03, 0x04];

/** Signatures of programs, whatever the file is called. */
function looksExecutable(b: Uint8Array): boolean {
  return (
    starts(b, [0xcf, 0xfa, 0xed, 0xfe]) || starts(b, [0xce, 0xfa, 0xed, 0xfe]) || starts(b, [0xfe, 0xed, 0xfa, 0xcf]) ||
    starts(b, [0xfe, 0xed, 0xfa, 0xce]) || starts(b, [0xca, 0xfe, 0xba, 0xbe]) || // Mach-O, fat binary, Java class
    starts(b, [0x7f, 0x45, 0x4c, 0x46]) || starts(b, ascii('MZ')) || starts(b, ascii('#!'))
  );
}

/**
 * Checks that the content fits the extension. `data` is the whole file.
 * Office files are ZIP archives, so they must also name the part every such file has; a renamed ZIP does not pass.
 * Text types have no signature: they must not contain a NUL byte in the first 4096 bytes.
 */
export function contentMatchesType(name: string, data: Uint8Array): boolean {
  const head = data.subarray(0, 4096);
  const has = (text: string): boolean => Buffer.from(data.buffer, data.byteOffset, data.byteLength).includes(text, 0, 'latin1');
  if (looksExecutable(head)) return false;
  switch (extensionOf(name)) {
    case 'pdf': return starts(head, ascii('%PDF-'));
    case 'png': return starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'jpg': case 'jpeg': return starts(head, [0xff, 0xd8, 0xff]);
    case 'gif': return starts(head, ascii('GIF8'));
    case 'webp': return starts(head, ascii('RIFF')) && starts(head, ascii('WEBP'), 8);
    case 'heic': return starts(head, ascii('ftyp'), 4);
    case 'docx': case 'xlsx': case 'pptx': return starts(head, ZIP) && has('[Content_Types].xml');
    case 'odt': case 'ods': return starts(head, ZIP) && has('mimetypeapplication/vnd.oasis.opendocument.');
    case 'zip': return starts(head, ZIP);
    case 'txt': case 'csv': case 'md': case 'ics': case 'vcf': case 'json': case 'xml': case 'log': case 'tsv': case 'eml':
      return !head.includes(0);
    default: return true; // a type the user allowed that has no known signature here
  }
}

/**
 * Marks a saved file as downloaded (com.apple.quarantine), so macOS checks it before a program in it could run.
 * Best effort: a failure does not undo the save.
 */
export function quarantine(path: string): void {
  try {
    const value = `0083;${Math.floor(Date.now() / 1000).toString(16)};mail-reader-mcp;`;
    execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, path], { stdio: 'ignore', timeout: 5000 });
  } catch { /* file stays saved without the mark */ }
}

export class SaveError extends Error {}

/** Creates the folder if needed (mode 0700) and returns its real path. */
export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync(dir);
}

function numbered(name: string, n: number): string {
  if (n === 1) return name;
  const i = name.lastIndexOf('.');
  return i > 0 ? `${name.slice(0, i)} (${n})${name.slice(i)}` : `${name} (${n})`;
}

/** Writes a new file; an existing name gets " (2)", " (3)", ... Nothing is ever overwritten. */
export function writeNewFile(dir: string, name: string, data: Uint8Array): string {
  for (let n = 1; n <= 999; n++) {
    const path = join(dir, numbered(name, n));
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600); // 'x': fails if the name exists, also for a symlink
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw new SaveError('cannot create file');
    }
    try {
      let done = 0;
      while (done < data.length) done += writeSync(fd, data, done);
    } finally {
      closeSync(fd);
    }
    quarantine(path);
    return path;
  }
  throw new SaveError('too many files with this name');
}

/**
 * True when the slot is what createSlot made: a real folder (not a symbolic link) directly inside `dir`, owned by
 * this user, mode 0700. Whoever can write the attachment folder must not be able to point a slot somewhere else.
 * The helper app makes the same check before it lets Mail write.
 */
export function slotIsSound(slot: string, dir: string): boolean {
  try {
    const st = lstatSync(slot);
    if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o7777) !== 0o700) return false;
    return /^incoming-[A-Za-z0-9]{6}$/.test(basename(slot)) && realpathSync(slot) === join(realpathSync(dir), basename(slot));
  } catch {
    return false;
  }
}

/** A fresh folder that Mail writes one file into (the helper accepts only this name pattern). */
export function createSlot(dir: string): string {
  const slot = mkdtempSync(join(dir, 'incoming-'));
  if (!slotIsSound(slot, dir)) {
    try { rmdirSync(slot); } catch { /* not ours to remove */ }
    throw new SaveError('unexpected slot');
  }
  return slot;
}

/**
 * Removes the slot folder and the files directly in it (also one that Mail wrote under an unexpected name).
 * Never recursive, and only ever called on a folder that createSlot made in this call.
 */
export function discardSlot(slot: string): void {
  if (!/^incoming-[A-Za-z0-9]{6}$/.test(basename(slot))) return;
  try {
    if (lstatSync(slot).isSymbolicLink()) { // someone replaced the slot: remove the link, touch nothing behind it
      unlinkSync(slot);
      return;
    }
  } catch { return; }
  try {
    for (const entry of readdirSync(slot)) {
      try { unlinkSync(join(slot, entry)); } catch { /* a folder or already gone: left alone */ }
    }
  } catch { /* slot is gone */ }
  try { rmdirSync(slot); } catch { /* not empty or gone: leave it */ }
}

/**
 * Checks the file Mail wrote into the slot and links it into `dir` under a free name.
 * Returns the final path and size, or the reason it was refused. The caller discards the slot.
 */
export function adoptSlotFile(slot: string, file: string, dir: string, maxBytes: number): { path: string; bytes: number } | 'too_large' | 'type_mismatch' | 'invalid' {
  if (!slotIsSound(slot, dir)) return 'invalid'; // replaced since it was made
  let size: number;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) return 'invalid';
    if (realpathSync(file) !== join(realpathSync(slot), basename(file))) return 'invalid';
    size = st.size;
  } catch {
    return 'invalid';
  }
  if (size > maxBytes) return 'too_large';
  let data: Buffer;
  try { data = readFileSync(file); } catch { return 'invalid'; }
  if (data.length !== size) return 'invalid';
  if (!contentMatchesType(basename(file), data)) return 'type_mismatch';
  for (let n = 1; n <= 999; n++) {
    const path = join(dir, numbered(basename(file), n));
    try {
      linkSync(file, path); // fails if the name exists
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      return 'invalid';
    }
    quarantine(path);
    return { path, bytes: size };
  }
  return 'invalid';
}
