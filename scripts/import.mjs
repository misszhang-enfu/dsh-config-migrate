#!/usr/bin/env node
// Import skills from an offline migration bundle produced by export.mjs.
// Usage: node import.mjs --bundle <file> [--to <skills-root>] [--dry-run] [--force]
//                        [--list] [--only <id,id>] [--report <json>]
import fs from 'node:fs';
import path from 'node:path';
import {
  BUNDLE_FORMAT,
  MAX_SUPPORTED_FORMAT_VERSION,
  assertSafeRelPath,
  defaultSkillsRoot,
  formatBytes,
  isInside,
  readTarGz,
  sha256,
  timestampForFile,
  writeJson,
} from './lib.mjs';

const HELP = `Usage: node import.mjs --bundle <file> [options]

Verify and import skills from a migration bundle. Existing skills are skipped by
default; use --force to overwrite them (the old version is backed up first).

Options:
  --bundle <file>   Bundle produced by export.mjs (required)
  --to <dir>        Target skills root (default: ~/.agents/skills for user bundles)
  --dry-run         Verify and report what would happen without writing
  --force           Overwrite conflicting skills after backing them up
  --list            List the skills in the bundle and exit
  --only <ids>      Comma-separated skill directory names to import
  --report <file>   Also write a JSON report
  --help            Show this help
`;

function parseArgs(argv) {
  const opts = { force: false, dryRun: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) fail(`missing value for ${arg}`);
      return value;
    };
    if (arg === '--bundle') opts.bundle = next();
    else if (arg === '--to') opts.to = next();
    else if (arg === '--only') opts.only = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--report') opts.report = next();
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--list') opts.list = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else fail(`unknown argument: ${arg}`);
  }
  if (!opts.bundle) fail('--bundle is required');
  return opts;
}

function fail(message) {
  process.stderr.write(`import: ${message}\nRun with --help for usage.\n`);
  process.exit(2);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const bundlePath = path.resolve(opts.bundle);
  if (!fs.existsSync(bundlePath) || !fs.statSync(bundlePath).isFile()) fail(`bundle not found: ${bundlePath}`);

  const bundleBuffer = fs.readFileSync(bundlePath);
  let tarEntries;
  try {
    tarEntries = readTarGz(bundleBuffer);
  } catch (error) {
    fail(`cannot read bundle (not a valid tar.gz): ${error?.message ?? error}`);
  }

  const tarFiles = new Map();
  for (const entry of tarEntries) {
    if (entry.type !== 'file') continue;
    try {
      assertSafeRelPath(entry.path);
    } catch (error) {
      fail(`unsafe entry in bundle: ${error?.message ?? error}`);
    }
    if (tarFiles.has(entry.path)) fail(`duplicate entry in bundle: ${entry.path}`);
    tarFiles.set(entry.path, entry);
  }
  const manifestEntry = tarFiles.get('manifest.json');
  if (!manifestEntry) fail('bundle is missing manifest.json');
  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch (error) {
    fail(`manifest.json is not valid JSON: ${error?.message ?? error}`);
  }
  if (manifest.format !== BUNDLE_FORMAT) fail(`unexpected bundle format: ${manifest.format}`);
  if (typeof manifest.formatVersion !== 'number' || manifest.formatVersion > MAX_SUPPORTED_FORMAT_VERSION) {
    fail(`unsupported bundle format version: ${manifest.formatVersion} (this tool supports ${MAX_SUPPORTED_FORMAT_VERSION})`);
  }

  const sections = Array.isArray(manifest.sections) ? manifest.sections : [];
  const skillsSection = sections.find((s) => s.type === 'skills');
  const unknownSections = sections.filter((s) => s.type !== 'skills');
  if (!skillsSection) fail('bundle has no skills section');

  const errors = [];
  const verification = verifySkillsSection(skillsSection, tarFiles, errors);
  if (errors.length) {
    process.stderr.write(`import: verification failed (${errors.length} problem(s)):\n`);
    for (const e of errors.slice(0, 20)) process.stderr.write(`  - ${e}\n`);
    if (errors.length > 20) process.stderr.write(`  ... and ${errors.length - 20} more\n`);
    process.exit(1);
  }

  // Group verified files by skill.
  const filesBySkill = new Map();
  for (const skill of verification.skills) {
    filesBySkill.set(skill.id, []);
  }
  for (const entry of skillsSection.entries) {
    const tarEntry = tarFiles.get(entry.path);
    const skill = verification.skills.find((s) =>
      s.kind === 'dir' ? entry.path.startsWith(`skills/${s.id}/`) : entry.path === `skills/${s.id}`,
    );
    if (!skill || !tarEntry) continue;
    const rel = skill.kind === 'dir' ? entry.path.slice(`skills/${skill.id}/`.length) : skill.id;
    filesBySkill.get(skill.id).push({ rel, data: tarEntry.data, mode: tarEntry.mode });
  }

  const selected = opts.only ? verification.skills.filter((s) => opts.only.includes(s.id)) : verification.skills;
  if (opts.only) {
    const unknown = opts.only.filter((id) => !verification.skills.some((s) => s.id === id));
    if (unknown.length) fail(`--only references unknown skill id(s): ${unknown.join(', ')}`);
  }

  if (opts.list) {
    process.stdout.write(
      `Bundle: ${bundlePath}\n` +
        `  format: ${manifest.format} v${manifest.formatVersion}, created ${manifest.createdAt ?? '?'}\n` +
        `  source: DSH ${manifest.source?.dshVersion ?? '?'}, Node ${manifest.source?.nodeVersion ?? '?'}, ${manifest.source?.platform ?? '?'}/${manifest.source?.arch ?? '?'}\n` +
        `  skills: ${verification.skills.length}, files: ${skillsSection.entries.length}\n`,
    );
    for (const skill of verification.skills) {
      const risk = skill.offline?.risk === 'warn' ? `  WARN: ${skill.offline.reasons.map((r) => `${r.kind}(${r.detail})`).join('; ')}` : '';
      process.stdout.write(`  - ${skill.id}  [${skill.name ?? '?'}${skill.version ? '@' + skill.version : ''}]  ${skill.files} file(s), ${formatBytes(skill.bytes)}${risk}\n`);
    }
    return;
  }

  const targetRoot = resolveTarget(opts, skillsSection);
  fs.mkdirSync(targetRoot, { recursive: true });
  const stamp = timestampForFile();
  const backupRoot = path.join(targetRoot, `.migrate-backup-${stamp}`);
  const stagingRoot = path.join(targetRoot, `.migrate-staging-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);

  const report = {
    bundle: bundlePath,
    formatVersion: manifest.formatVersion,
    createdAt: manifest.createdAt ?? null,
    targetRoot,
    mode: opts.dryRun ? 'dry-run' : 'import',
    verified: { skills: verification.skills.length, files: skillsSection.entries.length, unknownSections: unknownSections.map((s) => s.type) },
    added: [],
    overwritten: [],
    skippedConflicts: [],
    failed: [],
    offlineWarnings: [],
    excludedSecrets: [],
  };

  try {
    for (const skill of selected) {
      const dest = path.join(targetRoot, skill.id);
      const exists = fs.existsSync(dest);
      if (exists && !opts.force) {
        report.skippedConflicts.push(skill.id);
        continue;
      }
      if (skill.offline?.risk === 'warn') {
        report.offlineWarnings.push({ id: skill.id, name: skill.name, reasons: skill.offline.reasons });
      }
      if (skill.excluded?.length) {
        report.excludedSecrets.push({ id: skill.id, files: skill.excluded });
      }
      if (opts.dryRun) {
        (exists ? report.overwritten : report.added).push(skill.id);
        continue;
      }

      try {
        const files = filesBySkill.get(skill.id) ?? [];
        let staged;
        if (skill.kind === 'flat') {
          const data = files[0]?.data;
          if (!data) throw new Error('flat skill has no data');
          fs.mkdirSync(stagingRoot, { recursive: true });
          staged = path.join(stagingRoot, skill.id);
          fs.writeFileSync(staged, data);
        } else {
          staged = path.join(stagingRoot, skill.id);
          for (const file of files) {
            assertSafeRelPath(file.rel);
            const out = path.join(staged, file.rel);
            if (!isInside(staged, out)) throw new Error(`path escapes staging dir: ${file.rel}`);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, file.data);
            if (process.platform !== 'win32') fs.chmodSync(out, file.mode & 0o777 || 0o644);
          }
        }
        if (exists) {
          fs.mkdirSync(backupRoot, { recursive: true });
          const backupDest = path.join(backupRoot, skill.id);
          fs.renameSync(dest, backupDest);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(staged, dest);
        (exists ? report.overwritten : report.added).push(skill.id);
      } catch (error) {
        report.failed.push({ id: skill.id, error: String(error?.message ?? error) });
      }
    }
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    if (fs.existsSync(backupRoot) && fs.readdirSync(backupRoot).length === 0) fs.rmSync(backupRoot, { recursive: true, force: true });
  }

  if (opts.report) writeJson(path.resolve(opts.report), report);

  const lines = [
    `${opts.dryRun ? 'Dry-run' : 'Imported'} into ${targetRoot}`,
    `  bundle: ${bundlePath}`,
    `  skills verified: ${verification.skills.length}, files: ${skillsSection.entries.length}`,
    `  added: ${report.added.length}, overwritten: ${report.overwritten.length}, skipped conflicts: ${report.skippedConflicts.length}, failed: ${report.failed.length}`,
  ];
  if (report.overwritten.length) lines.push(`  backup of overwritten skills: ${backupRoot}`);
  if (report.skippedConflicts.length) lines.push(`  skipped (use --force to overwrite): ${report.skippedConflicts.join(', ')}`);
  if (report.offlineWarnings.length) lines.push(`  offline warnings for imported skills: ${report.offlineWarnings.length}`);
  if (report.excludedSecrets.length) lines.push(`  skills missing excluded secret files: ${report.excludedSecrets.map((e) => e.id).join(', ')}`);
  if (unknownSections.length) lines.push(`  unknown sections ignored: ${unknownSections.map((s) => s.type).join(', ')}`);
  process.stdout.write(lines.join('\n') + '\n');
  for (const w of report.offlineWarnings) {
    process.stdout.write(`  - ${w.id}: ${w.reasons.map((r) => `${r.kind}(${r.detail})`).join('; ')}\n`);
  }
  for (const f of report.failed) process.stderr.write(`  failed: ${f.id}: ${f.error}\n`);
  if (report.failed.length) process.exit(1);
}

function resolveTarget(opts, skillsSection) {
  if (opts.to) return path.resolve(opts.to);
  if (skillsSection.target === 'user') return defaultSkillsRoot();
  fail(`bundle was exported from a custom skills root; pass --to <skills-root>`);
}

/** Verify the manifest against the tar contents and return normalized skill records. */
function verifySkillsSection(section, tarFiles, errors) {
  const skills = [];
  if (!Array.isArray(section.entries)) errors.push('skills section has no entries array');
  if (!Array.isArray(section.skills)) errors.push('skills section has no skills array');
  if (errors.length) return { skills };

  for (const entry of section.entries) {
    try {
      const rel = assertSafeRelPath(entry.path);
      if (!rel.startsWith('skills/')) throw new Error('entry is outside skills/');
      const tarEntry = tarFiles.get(rel);
      if (!tarEntry) {
        errors.push(`missing file in bundle: ${rel}`);
        continue;
      }
      if (tarEntry.data.length !== entry.size) errors.push(`size mismatch: ${rel}`);
      if (sha256(tarEntry.data) !== entry.sha256) errors.push(`sha256 mismatch: ${rel}`);
    } catch (error) {
      errors.push(String(error?.message ?? error));
    }
  }

  for (const claimed of section.skills) {
    try {
      const id = assertSafeRelPath(claimed.id);
      if (id.includes('/')) throw new Error(`skill id contains a path separator: ${claimed.id}`);
      const isDir = claimed.kind !== 'flat';
      const prefix = isDir ? `skills/${id}/` : `skills/${id}`;
      const entries = section.entries.filter((e) => (isDir ? e.path.startsWith(prefix) : e.path === prefix));
      if (entries.length === 0) {
        errors.push(`skill has no files in manifest: ${id}`);
        continue;
      }
      if (isDir && !entries.some((e) => e.path === `${prefix}SKILL.md`)) {
        errors.push(`directory skill is missing SKILL.md: ${id}`);
        continue;
      }
      skills.push({
        id,
        kind: isDir ? 'dir' : 'flat',
        name: claimed.name,
        version: claimed.version ?? null,
        files: entries.length,
        bytes: entries.reduce((sum, e) => sum + e.size, 0),
        offline: claimed.offline ?? { risk: 'ok', reasons: [] },
        excluded: claimed.excluded ?? [],
      });
    } catch (error) {
      errors.push(String(error?.message ?? error));
    }
  }
  return { skills };
}

main();
