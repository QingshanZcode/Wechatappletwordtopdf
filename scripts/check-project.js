const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.join(__dirname, '..');
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    if (['node_modules', '.npm-cache', '.qa', '.git'].includes(item.name)) return [];
    const full = path.join(dir, item.name);
    return item.isDirectory() ? files(full) : [full];
  });
}
const all = files(root);
let failed = 0;
for (const file of all) {
  try {
    if (file.endsWith('.json')) JSON.parse(fs.readFileSync(file, 'utf8'));
    if (file.endsWith('.js')) {
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(result.stderr);
    }
  } catch (error) { failed += 1; console.error(path.relative(root, file), error.message); }
}
const app = JSON.parse(fs.readFileSync(path.join(root, 'miniprogram/app.json')));
for (const page of app.pages) for (const ext of ['.js', '.json', '.wxml', '.wxss']) {
  if (!fs.existsSync(path.join(root, 'miniprogram', page + ext))) { failed += 1; console.error('Missing page file', page + ext); }
}
for (const item of app.tabBar.list) for (const key of ['iconPath', 'selectedIconPath']) {
  const icon = fs.readFileSync(path.join(root, 'miniprogram', item[key]));
  if (icon.readUInt32BE(16) !== 81 || icon.readUInt32BE(20) !== 81) { failed += 1; console.error('Invalid tab icon', item[key]); }
}
for (const file of all.filter((item) => item.endsWith('.wxml'))) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/<(button|view)\b[^>]*\b(?:bindtap|catchtap|open-type)="[^"]*"[^>]*>/g)) {
    if (!match[0].includes('aria-role=') || !match[0].includes('aria-label=')) {
      failed += 1; console.error('Missing accessibility attributes', path.relative(root, file), match[0]);
    }
  }
}
const miniFiles = all.filter((file) => file.startsWith(path.join(root, 'miniprogram') + path.sep));
const size = miniFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
if (size >= 2 * 1024 * 1024) { failed += 1; console.error('Mini program exceeds 2MB'); }
console.log(`Checked ${all.length} files; mini program ${(size / 1024).toFixed(1)} KB; failures ${failed}.`);
process.exitCode = failed ? 1 : 0;
