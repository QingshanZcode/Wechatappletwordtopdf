/*
 * 常驻 LibreOffice 工作进程池。
 * 每个工作进程是一个长期运行的 `render.py --serve`，内部持有一个预热过的 soffice，
 * 通过 stdin/stdout 的 JSON 行协议处理任务。这样每次转换不再重复冷启动（通常 7~25 秒），
 * 进程崩溃或超时则整棵进程树被终止并自动重建，可重试的故障会透明重试一次。
 */
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { QueueError } = require('./queue');

const RETRY_MIN_REMAINING_MS = 8000;

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      // 工作进程拥有一个 soffice 子进程，只结束 Python 会留下孤儿。
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => child.kill('SIGKILL'));
    } else process.kill(-child.pid, 'SIGKILL');
  } catch (_) { /* 进程可能已经结束。 */ }
}

class Worker {
  constructor(pool, index) {
    this.pool = pool;
    this.index = index;
    this.generation = 0;
    this.child = null;
    this.ready = null;
    this.busy = false;
    this.jobs = 0;
    this.pending = null;
    this.profileDir = null;
  }

  get running() { return Boolean(this.child); }

  start() {
    if (this.child) return this.ready;
    this.generation += 1;
    this.jobs = 0;
    const generation = this.generation;
    this.profileDir = path.join(this.pool.root, `w${this.index}-${generation}`);
    const profileDir = this.profileDir;
    const child = this.pool.spawnWorker(profileDir);
    this.child = child;
    let markReady;
    let markFailed;
    this.ready = new Promise((resolve, reject) => { markReady = resolve; markFailed = reject; });
    this.ready.catch(() => {});
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch (_) { return; }
      if (message.event === 'ready') markReady();
      else if (this.pending && this.pending.child === child && message.id === this.pending.id) this.pending.resolve(message.code);
    });
    const dead = () => {
      lines.close();
      if (this.child === child) { this.child = null; this.ready = null; }
      fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
      markFailed(new Error('worker exited'));
      if (this.pending && this.pending.child === child) this.pending.resolve(null);
    };
    child.once('error', dead);
    child.once('close', dead);
    child.stdin.on('error', () => {});
    return this.ready;
  }

  // 立即与当前进程脱钩：之后的请求会启动一个全新的进程，而不是复用正在死亡的进程。
  detach() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    return child;
  }

  kill() {
    const child = this.detach();
    if (child) killTree(child);
  }

  retire() {
    const child = this.detach();
    if (!child) return;
    try { child.stdin.end(); } catch (_) { /* 已关闭 */ }
    setTimeout(() => killTree(child), 3000).unref();
  }

  // 返回退出码；null 表示进程在应答前死亡；抛出 QueueError 表示超时或取消。
  async request(job, deadline, signal) {
    const id = this.pool.nextId();
    const remaining = () => deadline - Date.now();
    const ready = this.start();
    const child = this.child;
    let timer;
    let onAbort;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => { this.kill(); reject(new QueueError(504, '转换超时')); }, Math.max(0, remaining()));
      onAbort = () => { this.kill(); reject(new QueueError(499, 'Request closed')); };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    guard.catch(() => {});
    try {
      try { await Promise.race([ready, guard]); } catch (error) {
        if (error instanceof QueueError) throw error;
        return null;
      }
      const response = new Promise((resolve) => { this.pending = { id, child, resolve }; });
      const left = Math.max(1000, remaining());
      child.stdin.write(JSON.stringify({
        id, input: job.inputPath, jobDir: job.jobDir, timeoutMs: left,
        blankPagePolicy: job.blankPagePolicy || 'auto', requireExactFonts: Boolean(job.requireExactFonts)
      }) + '\n');
      return await Promise.race([response, guard]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      this.pending = null;
    }
  }
}

class OfficePool {
  constructor(options = {}) {
    this.size = options.size || 2;
    this.recycleAfter = options.recycleAfter || 40;
    this.root = options.root || path.join(os.tmpdir(), 'office-pool');
    this.python = options.python || process.env.CONVERTER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    this.script = options.script || path.join(__dirname, 'render.py');
    this.spawnWorker = options.spawnWorker || ((profileDir) => spawn(this.python, [this.script, '--serve', '--profile', profileDir],
      { detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }));
    this.workers = Array.from({ length: this.size }, (_, index) => new Worker(this, index));
    this.waiters = [];
    this.counter = 0;
    this.closed = false;
    this.execute = this.execute.bind(this);
  }

  nextId() { this.counter += 1; return this.counter; }

  // 启动首个工作进程做预热，其余在第一次请求后逐步启动。
  start() { this.workers[0].start(); }

  async acquire(signal) {
    for (;;) {
      if (this.closed) throw new QueueError(503, '转换引擎不可用');
      const idle = this.workers.filter((worker) => !worker.busy);
      // 优先使用已运行的进程，避免不必要的冷启动。
      const worker = idle.find((item) => item.running) || idle[0];
      if (worker) { worker.busy = true; return worker; }
      await new Promise((resolve, reject) => {
        const entry = { resolve };
        const onAbort = () => { this.waiters = this.waiters.filter((item) => item !== entry); reject(new QueueError(499, 'Request closed')); };
        entry.resolve = () => { signal.removeEventListener('abort', onAbort); resolve(); };
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(entry);
      });
    }
  }

  release(worker) {
    worker.busy = false;
    const next = this.waiters.shift();
    if (next) next.resolve();
  }

  async execute(job) {
    const signal = job.signal || new AbortController().signal;
    const deadline = Date.now() + (job.timeoutMs || 45000);
    const worker = await this.acquire(signal);
    try {
      // 让其余槽位在后台预热，下一个并发请求不必冷启动。
      for (const other of this.workers) if (!other.running && !other.busy) other.start();
      for (let attempt = 0; ; attempt += 1) {
        let code;
        try { code = await worker.request(job, deadline, signal); } catch (error) {
          worker.kill();
          throw error;
        }
        if (code === 0) {
          worker.jobs += 1;
          if (worker.jobs >= this.recycleAfter) worker.retire();
          return;
        }
        if (code === 6) throw new QueueError(409, '原文档字体缺失或无法确认，严格字体检查已停止转换');
        if (code === 4) throw new QueueError(422, '文档可能已加密或损坏');
        // null（进程崩溃）或 3（引擎不可用）：换一个全新的进程重试一次。
        worker.kill();
        if (attempt >= 1 || deadline - Date.now() < RETRY_MIN_REMAINING_MS || signal.aborted) {
          throw new QueueError(503, '转换引擎不可用');
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      this.release(worker);
    }
  }

  async close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve();
    for (const worker of this.workers) worker.kill();
    await fs.rm(this.root, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { OfficePool, killTree };
