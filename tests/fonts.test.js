const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { collectFonts, TIERS } = require('../scripts/collect-fonts');
const { audit, readFont } = require('../scripts/audit-fonts');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qing-fonts-'));
  const source = path.join(root, 'source');
  const target = path.join(root, 'target');
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  const notice = path.join(target, 'NOTICE.txt');
  fs.writeFileSync(notice, 'Existing proprietary font notice. Do not redistribute.\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { source, target, notice };
}

test('cjk-extra collects original DengXian, Traditional Chinese and STHeiti filenames', (t) => {
  const { source, target, notice } = fixture(t);
  const names = ['Deng.ttf', 'Dengb.ttf', 'Dengl.ttf', 'mingliu.ttc', 'mingliub.ttc',
    'kaiu.ttf', 'STHEITI.TTF', 'STHeiti Light.ttc', 'STHeiti Medium.ttc'];
  for (const name of [...names, 'unrelated.ttf']) fs.writeFileSync(path.join(source, name), name);
  const result = collectFonts({ source, target, tiers: ['cjk-extra'] });
  assert.deepEqual(result.copiedFiles, names.sort());
  assert.equal(fs.existsSync(path.join(target, 'unrelated.ttf')), false);
  const register = fs.readFileSync(notice, 'utf8');
  assert.ok(register.startsWith('Existing proprietary font notice. Do not redistribute.\n'));
  for (const name of names) {
    assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), name);
    assert.ok(register.includes('Collected font: ' + JSON.stringify(name)));
    assert.ok(register.includes('Source: ' + JSON.stringify(path.resolve(source, name))));
  }
  assert.match(register, /License: unverified; treat as proprietary/);
  assert.match(register, /no cloud\/server-use or redistribution rights/);
});

test('font collection is idempotent but replaces changed fonts of the same size', (t) => {
  const { source, target, notice } = fixture(t);
  fs.writeFileSync(path.join(source, 'deng.ttf'), 'first');
  const options = { source, target, tiers: ['cjk-extra'] };
  collectFonts(options);
  const register = fs.readFileSync(notice, 'utf8');
  assert.deepEqual(collectFonts(options).copiedFiles, []);
  assert.equal(fs.readFileSync(notice, 'utf8'), register);
  fs.writeFileSync(path.join(source, 'deng.ttf'), 'other');
  assert.deepEqual(collectFonts(options).copiedFiles, ['deng.ttf']);
  assert.equal(fs.readFileSync(path.join(target, 'deng.ttf'), 'utf8'), 'other');
});

test('font collection dry run does not copy fonts or modify the license notice', (t) => {
  const { source, target, notice } = fixture(t);
  fs.writeFileSync(path.join(source, 'kaiu.ttf'), 'font');
  const register = fs.readFileSync(notice, 'utf8');
  const result = collectFonts({ source, target, tiers: ['cjk-extra'], dryRun: true });
  assert.deepEqual(result.selected, ['kaiu.ttf']);
  assert.deepEqual(result.copiedFiles, []);
  assert.equal(fs.existsSync(path.join(target, 'kaiu.ttf')), false);
  assert.equal(fs.readFileSync(notice, 'utf8'), register);
});

test('font collection refuses missing license notices and unknown tiers before copying', (t) => {
  const { source, target, notice } = fixture(t);
  fs.writeFileSync(path.join(source, 'deng.ttf'), 'font');
  fs.unlinkSync(notice);
  assert.throws(() => collectFonts({ source, target, tiers: ['cjk-extra'] }), /ENOENT/);
  assert.throws(() => collectFonts({ source, target, tiers: ['unknown'] }), /Unknown tier/);
  assert.throws(() => collectFonts({ source, target, tiers: ['toString'] }), /Unknown tier/);
  assert.equal(fs.existsSync(path.join(target, 'deng.ttf')), false);
});

test('Latin and base CJK collection tiers retain their original coverage', () => {
  for (const name of ['arial.ttf', 'arialnb.ttf', 'timesbi.ttf', 'calibri.ttf', 'cambria.ttc']) {
    assert.ok(TIERS.latin.some((pattern) => pattern.test(name)), name);
  }
  for (const name of ['simsun.ttc', 'simhei.ttf', 'simkai.ttf', 'simfang.ttf', 'msyhbd.ttc']) {
    assert.ok(TIERS.cjk.some((pattern) => pattern.test(name)), name);
  }
});

test('base CJK collects the distinct GB2312 FangSong font and records provenance', (t) => {
  const { source, target, notice } = fixture(t);
  const names = ['FangSong_GB2312.ttf', '\u4eff\u5b8b_GB2312.ttf', 'simfang.ttf'];
  for (const name of names) fs.writeFileSync(path.join(source, name), name);
  const result = collectFonts({ source, target, tiers: ['cjk'] });
  assert.deepEqual(result.copiedFiles, names.sort());
  const register = fs.readFileSync(notice, 'utf8');
  for (const name of names) {
    assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), name);
    assert.ok(register.includes('Collected font: ' + JSON.stringify(name)));
  }
});

test('GB2312 FangSong coverage comes from its own font, not ordinary FangSong', () => {
  const root = path.join(__dirname, '..', 'converter-service', 'fonts');
  const original = readFont(fs.readFileSync(path.join(root, 'FangSong_GB2312.ttf')));
  const ordinary = readFont(fs.readFileSync(path.join(root, 'simfang.ttf')));
  assert.ok(original.families.has('FangSong_GB2312'));
  assert.ok(original.families.has('\u4eff\u5b8b_GB2312'));
  assert.equal(ordinary.families.has('FangSong_GB2312'), false);
  const result = audit();
  assert.equal(result.missingImportant.some((item) => item.key === 'fangsonggb2312'), false);
  assert.equal(result.brokenAliases.some((item) => item.target === 'fangsonggb2312'), false);
});

test('strict font audit reports actual gaps without counting fallback rules or unmapped families', () => {
  const result = audit();
  const failed = result.brokenAliases.length > 0 || result.missingImportant.length > 0
    || result.metricStatus.some((item) => item.missing);
  const command = spawnSync(process.execPath,
    [path.join(__dirname, '..', 'scripts', 'audit-fonts.js'), '--strict', '--json'],
    { encoding: 'utf8' });
  assert.ifError(command.error);
  assert.equal(command.status, failed ? 1 : 0, command.stderr);
  const report = JSON.parse(command.stdout);
  assert.deepEqual(report.brokenAliases, result.brokenAliases);
  assert.deepEqual(report.missingImportant, result.missingImportant.map((item) => item.latin));
  assert.deepEqual(report.metricMissing, result.metricStatus.filter((item) => item.missing)
    .map((item) => item.original));
  assert.deepEqual(report.unmapped, result.unmapped);
  assert.deepEqual(report.metricImageProvided, result.metricStatus.filter((item) => item.imageProvided)
    .map((item) => item.original));
});
