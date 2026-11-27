class QueueError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
class ConversionQueue {
  constructor(concurrency = 2, maxQueue = 10, waitMs = 8000) {
    this.concurrency = concurrency;
    this.maxQueue = maxQueue;
    this.waitMs = waitMs;
    this.active = 0;
    this.pending = [];
  }
  acquire(signal) {
    if (signal && signal.aborted) return Promise.reject(new QueueError(499, 'Request closed'));
    if (this.active < this.concurrency) {
      this.active += 1;
      return Promise.resolve(this.releaseHandle());
    }
    if (this.pending.length >= this.maxQueue) return Promise.reject(new QueueError(503, '转换队列已满，请稍后重试'));
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const remove = (error) => {
        const index = this.pending.indexOf(entry);
        if (index < 0) return;
        this.pending.splice(index, 1);
        entry.cleanup();
        reject(error);
      };
      const abort = () => remove(new QueueError(499, 'Request closed'));
      const timer = setTimeout(() => remove(new QueueError(503, '服务繁忙，请稍后重试')), this.waitMs);
      entry.cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
      };
      if (signal) signal.addEventListener('abort', abort, { once: true });
      this.pending.push(entry);
    });
  }
  releaseHandle() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.pending.shift();
      if (next) {
        next.cleanup();
        next.resolve(this.releaseHandle());
      } else this.active -= 1;
    };
  }
}
module.exports = { ConversionQueue, QueueError };
