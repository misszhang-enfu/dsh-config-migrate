// Shared helpers for the dsh-config-migrate skill.
// Zero third-party dependencies: only Node built-ins (>= 18).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const BUNDLE_FORMAT = 'dsh-config-migrate';
export const BUNDLE_FORMAT_VERSION = 1;
export const MAX_SUPPORTED_FORMAT_VERSION = 1;

// ---------------------------------------------------------------- defaults

export function defaultAgentsHome() {
  return process.env.DSH_AGENTS_HOME || path.join(os.homedir(), '.agents');
}

export function defaultSkillsRoot() {
  return path.join(defaultAgentsHome(), 'skills');
}

export function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ------------------------------------------------------------- discovery

const IGNORED_NAMES = new Set(['.git', '.DS_Store', 'Thumbs.db', '__pycache__']);
const IGNORED_SUFFIXES = ['.pyc', '.pyo'];

function isIgnoredName(name) {
  return IGNORED_NAMES.has(name) || IGNORED_SUFFIXES.some((s) => name.endsWith(s));
}

/**
 * List skills under a skills root.
 * Directory skills are subdirectories containing SKILL.md; flat skills are top-level *.md files.
 */
export function listSkills(root) {
  const found = [];
  const ignored = [];
  if (!fs.existsSync(root)) return { skills: found, ignored };
  for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
    if (isIgnoredName(dirent.name)) continue;
    const abs = path.join(root, dirent.name);
    if (dirent.isDirectory()) {
      if (fs.existsSync(path.join(abs, 'SKILL.md'))) {
        found.push({ kind: 'dir', id: dirent.name, abs });
      } else {
        ignored.push({ id: dirent.name, reason: 'directory without SKILL.md' });
      }
    } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
      found.push({ kind: 'flat', id: dirent.name, abs });
    } else {
      ignored.push({ id: dirent.name, reason: 'not a skill' });
    }
  }
  found.sort((a, b) => a.id.localeCompare(b.id));
  return { skills: found, ignored };
}

/**
 * Walk one skill, returning its files relative to the skill dir (dir skills) or the
 * skills root (flat skills). Symlinks and ignored names are skipped and reported.
 */
export function collectFiles(skill) {
  const files = [];
  const skipped = [];
  if (skill.kind === 'flat') {
    const st = fs.lstatSync(skill.abs);
    files.push({ rel: path.basename(skill.abs), abs: skill.abs, size: st.size, mtimeMs: st.mtimeMs });
    return { files, skipped };
  }
  const walk = (dir, relDir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      if (isIgnoredName(dirent.name)) {
        skipped.push({ rel, reason: 'ignored name' });
        continue;
      }
      const abs = path.join(dir, dirent.name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        skipped.push({ rel, reason: 'symlink' });
      } else if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        files.push({ rel, abs, size: st.size, mtimeMs: st.mtimeMs });
      } else {
        skipped.push({ rel, reason: 'not a regular file' });
      }
    }
  };
  walk(skill.abs, '');
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, skipped };
}

// ------------------------------------------------------------- metadata

export function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return { name: undefined, metadata: null, compatibility: null };
  const raw = match[1];
  const nameMatch = /^name:\s*(.+?)\s*$/m.exec(raw);
  const name = nameMatch ? unquote(nameMatch[1]) : undefined;

  let metadata = null;
  const metaMatch = /^metadata:\s*(.+?)\s*$/m.exec(raw);
  if (metaMatch) {
    const value = metaMatch[1];
    if (value.startsWith('{')) {
      try {
        metadata = JSON.parse(value);
      } catch {
        metadata = null;
      }
    }
  }

  let compatibility = null;
  const compatMatch = /^compatibility:\s*([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(raw);
  if (compatMatch) compatibility = compatMatch[1].trim();

  return { name, metadata, compatibility };
}

function unquote(value) {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const LOCAL_SERVICE_RE = /https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?[^\s)"'`]*/g;

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.ps1', '.bat', '.cmd', '.rb', '.go', '.java']);
const URL_RE = /https?:\/\/([^\s"'`)<>\]]+)/g;

/**
 * Inspect one skill: identity + offline risk hints derived from SKILL.md metadata,
 * localhost references, and external URLs found in its code files. Hints only.
 */
export function describeSkill(skill, files = []) {
  const skillMd = skill.kind === 'dir' ? path.join(skill.abs, 'SKILL.md') : skill.abs;
  const text = fs.readFileSync(skillMd, 'utf8');
  const fm = parseFrontmatter(text);
  const name =
    fm.name || (skill.kind === 'dir' ? skill.id.replace(/-\d+\.\d+\.\d+.*$/, '') : skill.id.replace(/\.md$/i, ''));
  const version = versionFromNameOrMeta(skill);
  const reasons = [];

  const requires = fm.metadata && typeof fm.metadata === 'object' ? fm.metadata.requires : null;
  if (requires && typeof requires === 'object') {
    if (Array.isArray(requires.bins) && requires.bins.length) {
      reasons.push({ kind: 'requires-bin', detail: requires.bins.join(', ') });
    }
    if (Array.isArray(requires.env) && requires.env.length) {
      reasons.push({ kind: 'requires-env', detail: requires.env.join(', ') });
    }
  }
  if (fm.metadata && Array.isArray(fm.metadata.install) && fm.metadata.install.length) {
    reasons.push({ kind: 'install-hint', detail: `${fm.metadata.install.length} install step(s)` });
  }
  if (fm.compatibility) {
    const req = /requires:\s*([\s\S]*?)(?=^\S|\s*$)/m.exec(fm.compatibility);
    if (req) {
      const items = req[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*-\s*/, '').trim())
        .filter(Boolean);
      if (items.length) reasons.push({ kind: 'compatibility', detail: items.join('; ') });
    }
  }
  const localServices = [...new Set(text.match(LOCAL_SERVICE_RE) || [])];
  if (localServices.length) reasons.push({ kind: 'local-service', detail: localServices.join(', ') });

  const externalHosts = new Set();
  for (const file of files) {
    const rel = file.rel.replace(/\\/g, '/');
    if (rel.includes('/cache/') || !CODE_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue;
    if (file.size > 1024 * 1024) continue;
    let code;
    try {
      code = fs.readFileSync(file.abs, 'utf8');
    } catch {
      continue;
    }
    for (const match of code.matchAll(URL_RE)) {
      const host = match[1].split('/')[0];
      if (/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host)) continue;
      externalHosts.add(host);
    }
  }
  if (externalHosts.size) {
    const list = [...externalHosts].slice(0, 3);
    reasons.push({
      kind: 'external-service',
      detail: list.join(', ') + (externalHosts.size > 3 ? ` (+${externalHosts.size - 3} more)` : ''),
    });
  }

  return {
    name,
    version,
    offline: { risk: reasons.length ? 'warn' : 'ok', reasons },
  };
}

function versionFromNameOrMeta(skill) {
  return versionFromName(skill) ?? versionFromMeta(skill);
}
function versionFromName(skill) {
  if (skill.kind !== 'dir') return null;
  const m = /-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(skill.id);
  return m ? m[1] : null;
}
function versionFromMeta(skill) {
  if (skill.kind !== 'dir') return null;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(skill.abs, '_meta.json'), 'utf8'));
    return typeof meta.version === 'string' && meta.version ? meta.version : null;
  } catch {
    return null;
  }
}

// --------------------------------------------------------- secret heuristics

const SECRET_FILENAME_RE =
  /^(?:\.env(?:\..*)?|.*\.env|id_rsa|id_ed25519|id_dsa|\.netrc|credentials(?:\..+)?|secrets?(?:\..+)?)$/i;
const SECRET_EXTENSIONS = new Set(['.key', '.pem', '.p12', '.pfx', '.jks']);
const CONFIG_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.properties']);
const SENSITIVE_KEY_RE = /(api[_-]?key|secret|token|password|passwd|credential|private[_-]?key)/i;

function looksLikePlaceholder(value) {
  const v = String(value).trim();
  if (!v) return true;
  return /^(\$|\$\{|<|\{\{|%|\$\()/.test(v) || /^(null|none|false|true|~|\.\.\.)$/i.test(v);
}

function jsonHasSecret(value) {
  if (Array.isArray(value)) return value.some(jsonHasSecret);
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      if (typeof val === 'string' && SENSITIVE_KEY_RE.test(key) && !looksLikePlaceholder(val)) return true;
      if (typeof val === 'object' && val && jsonHasSecret(val)) return true;
    }
  }
  return false;
}

function textHasSecret(text) {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*[:=]\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    if (!SENSITIVE_KEY_RE.test(m[1])) continue;
    const value = unquote(m[2]);
    if (looksLikePlaceholder(value)) continue;
    return true;
  }
  return false;
}

/**
 * Classify a file as a likely secret. Returns a reason string or null.
 * Only config-like extensions are content-scanned; markdown prose is never treated as secret.
 */
export function secretReason(relPath, absPath) {
  const base = path.basename(relPath);
  const ext = path.extname(base).toLowerCase();
  if (base === '_meta.json') return null;
  if (SECRET_FILENAME_RE.test(base)) return 'credential filename';
  if (SECRET_EXTENSIONS.has(ext)) return 'credential extension';
  if (!CONFIG_EXTENSIONS.has(ext)) return null;
  try {
    const st = fs.statSync(absPath);
    if (st.size > 2 * 1024 * 1024) return null;
    const text = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
    if (ext === '.json') {
      try {
        const parsed = JSON.parse(text);
        return jsonHasSecret(parsed) ? 'non-empty secret field' : null;
      } catch {
        return textHasSecret(text) ? 'non-empty secret field' : null;
      }
    }
    return textHasSecret(text) ? 'non-empty secret field' : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ tar.gz codec

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, '0');
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function paxRecord(key, value) {
  const payload = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(payload) + 1;
  // The length prefix includes its own digit count.
  for (;;) {
    const total = Buffer.byteLength(`${len}${payload}`);
    if (total === len) return Buffer.from(`${len}${payload}`, 'utf8');
    len = total;
  }
}

function tarHeader({ name, mode, size, mtime, type, linkname = '' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.floor(mtime));
  header.fill(0x20, 148, 156); // checksum placeholder
  header.write(type, 156, 1, 'ascii');
  if (linkname) header.write(linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  const chk = sum.toString(8).padStart(6, '0');
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padding(size) {
  return Buffer.alloc((512 - (size % 512)) % 512, 0);
}

/**
 * Build a .tar.gz buffer. entries: { path, type: 'file'|'dir', data?, mode?, mtime? }.
 * Paths use '/' separators. Long or non-ASCII paths use PAX extended headers.
 */
export function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const isDir = entry.type === 'dir';
    const pathStr = entry.path;
    const size = isDir ? 0 : entry.data.length;
    const needsPax = Buffer.byteLength(pathStr, 'utf8') > 100;
    if (needsPax) {
      const pax = paxRecord('path', pathStr);
      chunks.push(tarHeader({ name: 'PaxHeaders.0/longname', mode: 0o644, size: pax.length, mtime: entry.mtime ?? Date.now() / 1000, type: 'x' }));
      chunks.push(pax, padding(pax.length));
    }
    const headerName = needsPax ? 'longname' : pathStr;
    chunks.push(
      tarHeader({
        name: headerName,
        mode: entry.mode ?? (isDir ? 0o755 : 0o644),
        size,
        mtime: entry.mtime ?? Date.now() / 1000,
        type: isDir ? '5' : '0',
      }),
    );
    if (!isDir) chunks.push(entry.data, padding(size));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

/**
 * Decode a .tar.gz buffer into entries: { path, type: 'file'|'dir'|'symlink', data?, linkname? }.
 * Supports ustar, PAX 'x'/'g' headers, GNU 'L' long names, prefix field.
 */
export function readTarGz(buffer) {
  const tar = zlib.gunzipSync(buffer);
  const entries = [];
  let offset = 0;
  let paxPath = null;
  let gnuPath = null;
  let globalPax = {};
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = cstr(header, 0, 100);
    const prefix = cstr(header, 345, 155);
    const mode = parseInt(cstr(header, 100, 8).trim() || '0', 8);
    const sizeStr = cstr(header, 124, 12).trim();
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const type = String.fromCharCode(header[156] || 48);
    const linkname = cstr(header, 157, 100);
    const mtime = parseInt(cstr(header, 136, 12).trim() || '0', 8);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    const next = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      for (const rec of parsePax(data)) paxPath = rec.path ?? paxPath;
    } else if (type === 'g') {
      for (const rec of parsePax(data)) globalPax[rec.key] = rec.value;
    } else if (type === 'L') {
      gnuPath = data.toString('utf8').replace(/\0+$/, '');
    } else if (type === '0' || type === '5' || type === '2') {
      let fullPath = paxPath ?? gnuPath ?? (prefix ? `${prefix}/${name}` : name);
      if (globalPax.path) fullPath = globalPax.path;
      entries.push({
        path: fullPath,
        type: type === '5' ? 'dir' : type === '2' ? 'symlink' : 'file',
        data: type === '0' ? Buffer.from(data) : undefined,
        linkname: type === '2' ? linkname || globalPax.linkpath : undefined,
        mode,
        mtime,
      });
      paxPath = null;
      gnuPath = null;
    } else {
      // Unknown metadata types ('X', 'K', etc.) are ignored.
      paxPath = null;
      gnuPath = null;
    }
    offset = next;
  }
  return entries;
}

function cstr(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function parsePax(data) {
  const records = [];
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const len = parseInt(data.subarray(pos, space).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = data.subarray(pos, pos + len).toString('utf8');
    const body = rec.slice(rec.indexOf(' ') + 1, -1);
    const eq = body.indexOf('=');
    if (eq !== -1) records.push({ key: body.slice(0, eq), value: body.slice(eq + 1), path: body.slice(0, eq) === 'path' ? body.slice(eq + 1) : undefined });
    pos += len;
  }
  return records;
}

// ------------------------------------------------------------------ hashing

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

// -------------------------------------------------------------- safe paths

/** Return the normalized relative POSIX path, or throw if it is unsafe. */
export function assertSafeRelPath(rel) {
  if (!rel || typeof rel !== 'string') throw new Error('empty path');
  if (rel.includes('\0')) throw new Error('NUL in path');
  const normalized = rel.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw new Error(`absolute path: ${rel}`);
  const parts = normalized.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw new Error(`unsafe path: ${rel}`);
  return normalized;
}

export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
