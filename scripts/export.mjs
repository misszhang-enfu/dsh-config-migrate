#!/usr/bin/env node
// Export DSH skills into an offline migration bundle (.tar.gz).
// Usage: node export.mjs [--root <skills-root>] [--out <file>] [--report <json>]
//                        [--include-secrets] [--dsh-version <version>]
import fs from 'node:fs';
import path from 'node:path';
import {
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  buildTarGz,
  collectFiles,
  defaultSkillsRoot,
  describeSkill,
  formatBytes,
  listSkills,
  secretReason,
  sha256,
  timestampForFile,
  writeJson,
} from './lib.mjs';

const HELP = `Usage: node export.mjs [options]

Export the skill directory into an offline migration bundle.

Options:
  --root <dir>           Skills root to export (default: ~/.agents/skills)
  --out <file|dir>       Output bundle path (default: ./dsh-config-migrate-<timestamp>.tar.gz)
  --report <file>        Also write a JSON report
  --include-secrets      Include files suspected to contain credentials (excluded by default)
  --dsh-version <ver>    Record the DSH version in the manifest
  --help                 Show this help
`;

function parseArgs(argv) {
  const opts = { includeSecrets: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) fail(`missing value for ${arg}`);
      return value;
    };
    if (arg === '--root') opts.root = next();
    else if (arg === '--out') opts.out = next();
    else if (arg === '--report') opts.report = next();
    else if (arg === '--dsh-version') opts.dshVersion = next();
    else if (arg === '--include-secrets') opts.includeSecrets = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else fail(`unknown argument: ${arg}`);
  }
  return opts;
}

function fail(message) {
  process.stderr.write(`export: ${message}\nRun with --help for usage.\n`);
  process.exit(2);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = path.resolve(opts.root ?? defaultSkillsRoot());
  if (!fs.existsSync(root)) fail(`skills root does not exist: ${root}`);

  const { skills: found, ignored } = listSkills(root);
  if (found.length === 0) fail(`no skills found under ${root}`);

  const defaultRoot = path.resolve(defaultSkillsRoot());
  const target = root === defaultRoot ? 'user' : 'custom';

  const tarEntries = [];
  const manifestEntries = [];
  const skillRecords = [];
  const offlineWarnings = [];
  const skippedFiles = [];
  const errors = [];
  let totalBytes = 0;

  for (const skill of found) {
    let info;
    let collected;
    try {
      collected = collectFiles(skill);
      info = describeSkill(skill, collected.files);
    } catch (error) {
      errors.push({ id: skill.id, error: String(error?.message ?? error) });
      continue;
    }

    const basePrefix = skill.kind === 'dir' ? `skills/${skill.id}/` : 'skills/';
    const excluded = [];
    const included = [];
    for (const file of collected.files) {
      const rel = file.rel;
      const bundlePath = skill.kind === 'dir' ? basePrefix + rel : `skills/${skill.id}`;
      if (!opts.includeSecrets) {
        const reason = secretReason(rel, file.abs);
        if (reason) {
          excluded.push({ path: rel, reason });
          continue;
        }
      }
      const data = fs.readFileSync(file.abs);
      tarEntries.push({
        path: bundlePath,
        type: 'file',
        data,
        mode: 0o644,
        mtime: file.mtimeMs / 1000,
      });
      manifestEntries.push({ path: bundlePath, size: data.length, sha256: sha256(data), skill: skill.id });
      included.push({ path: rel, size: data.length });
      totalBytes += data.length;
    }
    for (const skipped of collected.skipped) skippedFiles.push({ skill: skill.id, ...skipped });

    if (included.length === 0) {
      errors.push({ id: skill.id, error: 'all files were excluded' });
      continue;
    }
    skillRecords.push({
      id: skill.id,
      kind: skill.kind,
      name: info.name,
      version: info.version,
      files: included.length,
      bytes: included.reduce((sum, f) => sum + f.size, 0),
      offline: info.offline,
      excluded,
    });
    if (info.offline.risk === 'warn') offlineWarnings.push({ id: skill.id, name: info.name, reasons: info.offline.reasons });
    for (const ex of excluded) skippedFiles.push({ skill: skill.id, rel: ex.path, reason: ex.reason });

    // Remove any half-written entry for a skill that ends up failing.
  }

  if (skillRecords.length === 0) fail('no exportable skills (see report)');

  const createdAt = new Date().toISOString();
  const manifest = {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_FORMAT_VERSION,
    createdAt,
    source: {
      dshVersion: opts.dshVersion ?? null,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    counts: { skills: skillRecords.length, files: manifestEntries.length, bytes: totalBytes },
    sections: [
      {
        type: 'skills',
        target,
        entries: manifestEntries,
        skills: skillRecords,
        ignored,
        skippedFiles,
        errors,
      },
    ],
  };
  const manifestData = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  tarEntries.push({ path: 'manifest.json', type: 'file', data: manifestData, mode: 0o644, mtime: Date.now() / 1000 });

  let outPath = opts.out;
  const fileName = `dsh-config-migrate-${timestampForFile(new Date(createdAt))}.tar.gz`;
  if (!outPath) outPath = path.join(process.cwd(), fileName);
  outPath = path.resolve(outPath);
  if (fs.existsSync(outPath) && fs.statSync(outPath).isDirectory()) outPath = path.join(outPath, fileName);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const bundle = buildTarGz(tarEntries);
  fs.writeFileSync(outPath, bundle);
  const bundleHash = sha256(bundle);

  const report = {
    createdAt,
    root,
    target,
    out: outPath,
    bundleSha256: bundleHash,
    bundleBytes: bundle.length,
    counts: manifest.counts,
    skills: skillRecords.map((s) => ({ id: s.id, name: s.name, version: s.version, files: s.files, bytes: s.bytes, risk: s.offline.risk })),
    offlineWarnings,
    skippedFiles,
    errors,
  };
  if (opts.report) writeJson(path.resolve(opts.report), report);

  process.stdout.write(
    [
      `Exported ${skillRecords.length} skills (${manifestEntries.length} files, ${formatBytes(totalBytes)})`,
      `  root:   ${root}`,
      `  bundle: ${outPath} (${formatBytes(bundle.length)})`,
      `  sha256: ${bundleHash}`,
      excludedSummary(skillRecords),
      offlineWarnings.length ? `  offline warnings: ${offlineWarnings.length} skill(s)` : '  offline warnings: 0',
      skippedFiles.length ? `  skipped files: ${skippedFiles.length} (secrets/symlinks/ignored)` : '  skipped files: 0',
      errors.length ? `  errors: ${errors.length} (see report)` : '',
    ]
      .filter(Boolean)
      .join('\n') + '\n',
  );
  for (const w of offlineWarnings) {
    const reasons = w.reasons.map((r) => `${r.kind}: ${r.detail}`).join('; ');
    process.stdout.write(`  - ${w.id}  [${reasons}]\n`);
  }
}

function excludedSummary(skillRecords) {
  const count = skillRecords.reduce((sum, s) => sum + s.excluded.length, 0);
  return count ? `  excluded as secrets: ${count} file(s)` : '';
}

main();
