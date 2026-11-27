const path = require('path')
const { spawn } = require('child_process')
const { QueueError } = require('./queue')

const MAX_INPUT = 10 * 1024 * 1024

function pythonPath() {
  return process.env.CONVERTER_PYTHON || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
}

function run(operation, buffer, edits = []) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_INPUT) {
    return Promise.reject(new QueueError(buffer && buffer.length ? 413 : 415, '文档大小无效'))
  }
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), [path.join(__dirname, 'docx-text.py'), operation], {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, DOCX_EDITS: JSON.stringify(edits) }
    })
    const chunks = []
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      if (process.platform === 'win32') child.kill()
      else {
        try { process.kill(-child.pid, 'SIGKILL') } catch (_) {}
      }
      finish(new QueueError(504, '文档编辑超时'))
    }, 15000)
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.once('error', () => finish(new QueueError(503, '文档处理服务不可用')))
    child.once('close', (code) => {
      if (code === 0) return finish(null, Buffer.concat(chunks))
      finish(new QueueError(code === 10 ? 1001 : 422, code === 10 ? '编辑段落无效' : '文档可能已加密或损坏'))
    })
    child.stdin.end(buffer)
  })
}

async function outline(buffer) {
  const output = await run('outline', buffer)
  try { return JSON.parse(output.toString('utf8')) }
  catch (_) { throw new QueueError(422, '文档可能已加密或损坏') }
}

function apply(buffer, edits) {
  return run('apply', buffer, edits)
}

module.exports = { outline, apply, MAX_INPUT }
