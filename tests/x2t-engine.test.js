const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { convert, mapOnlyOfficeFailure, outputUrl } = require('../converter-service/x2t-engine')

function configure(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
}

function verifyJwt(token, secret) {
  const parts = token.split('.')
  assert.equal(parts.length, 3)
  const [header, body, signature] = parts
  assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'HS256')
  assert.equal(signature, crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url'))
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
}

test('OnlyOffice conversion API receives source URL and returns a PDF with incomplete diagnostics', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'x2t-engine-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const previous = process.env.ONLYOFFICE_DOCS_URL
  process.env.ONLYOFFICE_DOCS_URL = 'https://docs.example'
  t.after(() => {
    if (previous === undefined) delete process.env.ONLYOFFICE_DOCS_URL
    else process.env.ONLYOFFICE_DOCS_URL = previous
  })
  const inputPath = path.join(temp, 'source.docx')
  await fs.writeFile(inputPath, 'source')
  const requests = []
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), options })
    if (requests.length === 1) {
      const payload = JSON.parse(options.body)
      assert.equal(payload.filetype, 'docx')
      assert.equal(payload.outputtype, 'pdf')
      assert.equal(payload.url, 'https://converter.example/source/secret')
      assert.equal(options.headers.Accept, 'application/json')
      return new Response(JSON.stringify({ endConvert: true, fileUrl: 'https://docs.example/cache/file.pdf' }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      })
    }
    return new Response(Buffer.from('%PDF-1.7\noutput'), { status: 200 })
  }
  const output = await convert({
    inputPath, inputUrl: 'https://converter.example/source/secret',
    jobDir: temp, timeoutMs: 1000, fetchImpl
  })
  assert.equal(path.basename(output), 'input.pdf')
  assert.equal((await fs.readFile(output)).subarray(0, 4).toString(), '%PDF')
  const report = JSON.parse(await fs.readFile(path.join(temp, 'quality.json'), 'utf8'))
  assert.equal(report.engine, 'x2t')
  assert.equal(report.inspectionComplete, false)
  assert.deepEqual(requests.map((item) => new URL(item.url).pathname), ['/converter', '/cache/file.pdf'])
})

test('OnlyOffice failure mapping distinguishes timeout, service errors, and invalid documents', () => {
  assert.equal(mapOnlyOfficeFailure(-2).status, 504)
  assert.equal(mapOnlyOfficeFailure(-4).status, 503)
  assert.equal(mapOnlyOfficeFailure(-5).status, 422)
})

test('OnlyOffice result URL cannot point to an unrelated host', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'x2t-ssrf-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const previous = process.env.ONLYOFFICE_DOCS_URL
  process.env.ONLYOFFICE_DOCS_URL = 'https://docs.example'
  t.after(() => {
    if (previous === undefined) delete process.env.ONLYOFFICE_DOCS_URL
    else process.env.ONLYOFFICE_DOCS_URL = previous
  })
  const inputPath = path.join(temp, 'source.doc')
  await fs.writeFile(inputPath, 'source')
  await assert.rejects(convert({
    inputPath, inputUrl: 'https://converter.example/source/secret', jobDir: temp,
    timeoutMs: 1000,
    fetchImpl: async () => new Response(JSON.stringify({ endConvert: true, fileUrl: 'https://evil.example/output.pdf' }), { status: 200 })
  }), { status: 503 })
})

test('OnlyOffice body and header JWTs have different valid payload shapes', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'x2t-jwt-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const secret = 'test-only-secret-not-used-for-production'
  configure(t, { ONLYOFFICE_DOCS_URL: 'https://docs.example', ONLYOFFICE_JWT_SECRET: secret })
  let calls = 0
  await convert({
    inputPath: path.join(temp, 'input.docx'), jobDir: temp,
    inputUrl: 'https://converter.example/source/secret', timeoutMs: 1000,
    fetchImpl: async (_url, options) => {
      calls += 1
      if (calls === 1) {
        const body = JSON.parse(options.body)
        const { token, ...parameters } = body
        assert.deepEqual(verifyJwt(token, secret), parameters)
        const headerToken = options.headers.Authorization.slice('Bearer '.length)
        assert.notEqual(headerToken, token)
        assert.deepEqual(verifyJwt(headerToken, secret), { payload: parameters })
        assert.equal(options.headers['X-Forwarded-Proto'], 'https')
        assert.equal(options.headers['X-Forwarded-Host'], 'docs.example')
        assert.equal(options.redirect, 'error')
        return Response.json({ endConvert: true, fileUrl: 'https://docs.example/file.pdf' })
      }
      return new Response('%PDF-1.7\noutput')
    }
  })
  assert.equal(calls, 2)
})

test('OnlyOffice auth and source failures remain diagnosable without leaking the input URL', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'x2t-errors-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  configure(t, { ONLYOFFICE_DOCS_URL: 'https://docs.example' })
  const job = {
    inputPath: path.join(temp, 'input.docx'), jobDir: temp,
    inputUrl: 'https://converter.example/source/secret', timeoutMs: 1000
  }
  for (const [code, reason] of [[-8, 'onlyoffice_invalid_token'], [-4, 'onlyoffice_source_download_failed']]) {
    await assert.rejects(convert({ ...job, fetchImpl: async () => Response.json({ error: code }) }),
      (error) => error.status === 503 && error.onlyofficeCode === code && error.reason === reason &&
        !JSON.stringify(error).includes(job.inputUrl))
  }
  await assert.rejects(convert({
    ...job, fetchImpl: async () => new Response('Unauthorized', { status: 401 })
  }), { status: 503, reason: 'onlyoffice_http_auth_failed', upstreamStatus: 401 })
  await assert.rejects(convert({
    ...job, fetchImpl: async () => new Response('Gateway timeout', { status: 504 })
  }), { status: 504, reason: 'onlyoffice_timeout' })
  await assert.rejects(convert({
    ...job, fetchImpl: async () => new Response('<html>gateway login</html>')
  }), { status: 503, reason: 'onlyoffice_invalid_response' })
})

test('same-host proxy HTTP output is upgraded to HTTPS and other origins are rejected', () => {
  const docsUrl = new URL('https://docs.example')
  assert.equal(outputUrl('http://docs.example/cache/file.pdf?md5=abc', docsUrl).toString(),
    'https://docs.example/cache/file.pdf?md5=abc')
  for (const value of [
    'http://evil.example/file.pdf', 'https://evil.example/file.pdf',
    'http://docs.example:8080/file.pdf', 'https://user:secret@docs.example/file.pdf',
    'file:///secret', 'https://docs.example/file.pdf#fragment'
  ]) {
    assert.throws(() => outputUrl(value, docsUrl), { status: 503 })
  }
})

test('OnlyOffice returns a PDF when its proxy produces an HTTP URL for the configured HTTPS host', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'x2t-proxy-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  configure(t, { ONLYOFFICE_DOCS_URL: 'https://docs.example' })
  let calls = 0
  await convert({
    inputPath: path.join(temp, 'input.docx'), jobDir: temp,
    inputUrl: 'https://converter.example/source/secret', timeoutMs: 1000,
    fetchImpl: async (url) => {
      calls += 1
      if (calls === 1) return Response.json({ endConvert: true, fileUrl: 'http://docs.example/file.pdf' })
      assert.equal(String(url), 'https://docs.example/file.pdf')
      return new Response('%PDF-1.7\noutput')
    }
  })
  assert.equal((await fs.readFile(path.join(temp, 'input.pdf'))).subarray(0, 4).toString(), '%PDF')
})
