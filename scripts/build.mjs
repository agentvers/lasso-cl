import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const outDir = path.join(root, 'dist', `lasso-${manifest.version}`);
const entries = ['manifest.json', 'src', 'assets', 'README.md'];

fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
for (const entry of entries) fs.cpSync(path.join(root, entry), path.join(outDir, entry), { recursive: true });

const { CONTENT_FILES } = await import(path.join(root, 'src/shared/content-files.js'));
const required = new Set([
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...CONTENT_FILES,
]);
for (const rel of required) {
  if (!fs.existsSync(path.join(outDir, rel))) throw new Error(`Missing file in build: ${rel}`);
}

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else files.push(path.relative(outDir, p));
  }
})(outDir);
const bytes = files.reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0);
console.log(`built ${path.relative(root, outDir)} (${files.length} files, ${bytes} bytes)`);

const zipPath = path.join(root, 'dist', `lasso-${manifest.version}.zip`);
try {
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: outDir, stdio: 'inherit' });
  console.log(`zipped ${path.relative(root, zipPath)}`);
} catch {
  console.log('zip skipped: zip CLI not found (unpacked folder is ready)');
}