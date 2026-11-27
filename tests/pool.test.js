const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { OfficePool } = require('../converter-service/office-pool');

const workerSource = `
const readline = require('readline');
process.stdout.write(JSON.stringify({ event: 'ready' }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const job = JSON.parse(line);
  const text = require('fs').readFileSync(job.input, 'utf8');
  if (text === 'crash') process.exit(9);
  if (text === 'hang') return;
  const code = text === 'bad' ? 4 : text === 'font' ? 6 : text === 'unavailable' ? 3 : 0;
  process.stdout.write(JSON.stringify({ id: job.id, code }) + '\\n');
});
`;

function harness(options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-'));
  const script = path.join(directory, 'worker.js');
  fs.writeFileSync(script, workerSource);
  let spawned = 0;
  const pool = new OfficePool({
    size: options.size || 1, root: path.join(directory, 'profiles'), recycleAfter: options.recycleAfter,
    spawnWorker: () => {
      spawned += 1;
      return spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    }
  });
  const run = (content, timeoutMs = 5000, signal = new AbortController().signal) => {
    const inputPath = path.join(directory, `in-${Math.random().toString(36).slice(2)}.docx`);
    fs.writeFileSync(inputPath, content);
    return pool.execute({ inputPath, jobDir: directory, signal, timeoutMs, blankPagePolicy: 'auto' });
  };
  return { pool, run, spawned: () => spawned, cleanup: async () => { await pool.close(); fs.rmSync(directory, { recursive: true, force: true }); } };
}

test('one warm worker serves many documents without respawning', async () => {
  const h = harness();
  try {
    for (let i = 0; i < 4; i += 1) await h.run('ok');
    assert.equal(h.spawned(), 1);
  } finally { await h.cleanup(); }
});

test('worker exit codes map to HTTP statuses without killing a healthy worker', async () => {
  const h = harness();
  try {
    await assert.rejects(h.run('bad'), { status: 422 });
    await assert.rejects(h.run('font'), { status: 409 });
    await h.run('ok');
    assert.equal(h.spawned(), 1);
  } finally { await h.cleanup(); }
});

test('a crashed worker is replaced and the job is retried once', async () => {
  const h = harness();
  try {
    await assert.rejects(h.run('crash', 20000), { status: 503 });
    assert.equal(h.spawned(), 2);
    await h.run('ok');
    assert.equal(h.spawned(), 3);
  } finally { await h.cleanup(); }
});

test('a hanging job times out with 504 and the next job gets a fresh worker', async () => {
  const h = harness();
  try {
    await assert.rejects(h.run('hang', 600), { status: 504 });
    await h.run('ok');
    assert.equal(h.spawned(), 2);
  } finally { await h.cleanup(); }
});

test('engine-unavailable results are retried but not beyond the time budget', async () => {
  const h = harness();
  try {
    await assert.rejects(h.run('unavailable', 20000), { status: 503 });
    assert.equal(h.spawned(), 2);
    await assert.rejects(h.run('unavailable', 3000), { status: 503 });
    assert.equal(h.spawned(), 3);
  } finally { await h.cleanup(); }
});

test('workers are recycled after the configured number of jobs', async () => {
  const h = harness({ recycleAfter: 2 });
  try {
    await h.run('ok');
    await h.run('ok');
    await h.run('ok');
    assert.equal(h.spawned(), 2);
  } finally { await h.cleanup(); }
});

test('aborting a request kills its worker and reports 499', async () => {
  const h = harness();
  try {
    const controller = new AbortController();
    const running = h.run('hang', 5000, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(running, { status: 499 });
  } finally { await h.cleanup(); }
});

test('concurrent jobs wait for a free slot', async () => {
  const h = harness({ size: 1 });
  try {
    const results = await Promise.all([h.run('ok'), h.run('ok'), h.run('ok')]);
    assert.equal(results.length, 3);
    assert.equal(h.spawned(), 1);
  } finally { await h.cleanup(); }
});
