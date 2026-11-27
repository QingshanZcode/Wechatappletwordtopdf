const crypto = require('crypto')
const fs = require('fs/promises')
const path = require('path')
const { QueueError } = require('./queue')

const MAX_OUTPUT = 50 * 1024 * 1024
const MAX_RESPONSE = 64 * 1024
const DIAGNOSTIC_REASONS = new Set([
  'onlyoffice_invalid_config', 'onlyoffice_invalid_output_url', 'onlyoffice_untrusted_output_url',
  'onlyoffice_unknown_error', 'onlyoffice_timeout', 'onlyoffice_conversion_failed',
  'onlyoffice_source_download_failed', 'onlyoffice_password_required',
  'onlyoffice_result_database_failed', 'onlyoffice_invalid_input', 'onlyoffice_invalid_token',
  'onlyoffice_output_format_failed', 'onlyoffice_size_limit', 'onlyoffice_docs_url_missing',
  'onlyoffice_source_url_missing', 'onlyoffice_http_auth_failed', 'onlyoffice_http_failed',
  'onlyoffice_invalid_response', 'onlyoffice_incomplete_response', 'onlyoffice_result_download_failed',
  'onlyoffice_invalid_pdf', 'onlyoffice_result_network_failed', 'onlyoffice_output_save_failed',
  'onlyoffice_network_failed', 'request_closed'
])

function engineFailure(status, message, reason, details = {}) {
  const error = new QueueError(status, message)
  error.reason = reason
  if (Number.isInteger(details.onlyofficeCode)) error.onlyofficeCode = details.onlyofficeCode
  if (Number.isInteger(details.upstreamStatus)) error.upstreamStatus = details.upstreamStatus
  return error
}

function safeHttpsUrl(value, label) {
  let url
  try { url = new URL(value) } catch (_) { throw engineFailure(503, `${label}配置错误`, 'onlyoffice_invalid_config') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw engineFailure(503, `${label}必须使用 HTTPS`, 'onlyoffice_invalid_config')
  }
  return url
}

function outputUrl(value, docsUrl) {
  let url
  try { url = new URL(value) }
  catch (_) { throw engineFailure(503, 'OnlyOffice 输出地址无效', 'onlyoffice_invalid_output_url') }
  if (url.username || url.password || url.hash || !['http:', 'https:'].includes(url.protocol)) {
    throw engineFailure(503, 'OnlyOffice 输出地址不受信任', 'onlyoffice_untrusted_output_url')
  }
  // 云托管在代理层终止 TLS；只修正同域、默认端口的 HTTP 结果，实际下载始终走 HTTPS。
  if (url.protocol === 'http:' && url.hostname === docsUrl.hostname && !url.port && !docsUrl.port) {
    url.protocol = 'https:'
  }
  if (url.origin !== docsUrl.origin) {
    throw engineFailure(503, 'OnlyOffice 输出地址不受信任', 'onlyoffice_untrusted_output_url')
  }
  return url
}

function encode(value) {
  return Buffer.from(value).toString('base64url')
}

function jwtToken(payload, secret) {
  const header = encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = encode(JSON.stringify(payload))
  const signature = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${signature}`
}

async function responseBuffer(response, limit, signal) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new QueueError(422, '转换结果超过大小限制')
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      if (signal && signal.aborted) throw new QueueError(499, 'Request closed')
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new QueueError(422, '转换结果超过大小限制')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

function mapOnlyOfficeFailure(code) {
  const reasons = {
    '-1': 'onlyoffice_unknown_error',
    '-2': 'onlyoffice_timeout',
    '-3': 'onlyoffice_conversion_failed',
    '-4': 'onlyoffice_source_download_failed',
    '-5': 'onlyoffice_password_required',
    '-6': 'onlyoffice_result_database_failed',
    '-7': 'onlyoffice_invalid_input',
    '-8': 'onlyoffice_invalid_token',
    '-9': 'onlyoffice_output_format_failed',
    '-10': 'onlyoffice_size_limit'
  }
  const details = { onlyofficeCode: code }
  const reason = reasons[code] || 'onlyoffice_unknown_error'
  if (code === -2) return engineFailure(504, '转换超时', reason, details)
  if ([-1, -4, -6, -8, -9, -10].includes(code)) return engineFailure(503, '转换引擎不可用', reason, details)
  return engineFailure(422, '文档可能已加密或损坏', reason, details)
}

async function convert({ inputPath, inputUrl, jobDir, signal, timeoutMs, fetchImpl = fetch }) {
  const base = String(process.env.ONLYOFFICE_DOCS_URL || '').trim()
  if (!base) throw engineFailure(503, 'OnlyOffice Docs 尚未配置', 'onlyoffice_docs_url_missing')
  const docsUrl = safeHttpsUrl(base, 'OnlyOffice Docs')
  if (!inputUrl) throw engineFailure(503, 'OnlyOffice 源文件地址尚未配置', 'onlyoffice_source_url_missing')
  safeHttpsUrl(inputUrl, 'OnlyOffice 源文件地址')
  const outputPath = path.join(jobDir, 'input.pdf')
  const ext = path.extname(inputPath).slice(1).toLowerCase()
  if (!['doc', 'docx'].includes(ext)) throw new QueueError(422, '文档格式不受支持')
  const key = crypto.randomUUID().replace(/-/g, '')
  const title = `document.${ext}`
  const parameters = { async: false, filetype: ext, outputtype: 'pdf', key, title, url: inputUrl }
  const payload = { ...parameters }
  if (process.env.ONLYOFFICE_JWT_SECRET) {
    payload.token = jwtToken(payload, process.env.ONLYOFFICE_JWT_SECRET)
  }

  const controller = new AbortController()
  let timedOut = false
  let aborted = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, timeoutMs || 45000))
  const abort = () => {
    aborted = true
    controller.abort()
  }
  if (signal) {
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  const fetchOptions = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json',
      'X-Forwarded-Proto': docsUrl.protocol.slice(0, -1), 'X-Forwarded-Host': docsUrl.host
    },
    body: JSON.stringify(payload),
    signal: controller.signal,
    redirect: 'error'
  }
  if (process.env.ONLYOFFICE_JWT_SECRET) {
    // ONLYOFFICE 的头部签名与请求体签名结构不同，兼容两种认证配置。
    fetchOptions.headers.Authorization = `Bearer ${jwtToken({ payload: parameters }, process.env.ONLYOFFICE_JWT_SECRET)}`
  }

  let stage = 'request'
  try {
    const converterUrl = new URL('/converter', docsUrl)
    converterUrl.searchParams.set('shardkey', key)
    const convertResponse = await fetchImpl(converterUrl, fetchOptions)
    if (!convertResponse.ok) {
      if (convertResponse.status === 504) {
        throw engineFailure(504, '转换超时', 'onlyoffice_timeout', { upstreamStatus: 504 })
      }
      const reason = [401, 403].includes(convertResponse.status) ? 'onlyoffice_http_auth_failed' : 'onlyoffice_http_failed'
      throw engineFailure(503, '转换引擎不可用', reason, { upstreamStatus: convertResponse.status })
    }
    stage = 'response'
    let result
    try {
      const data = await responseBuffer(convertResponse, MAX_RESPONSE, controller.signal)
      result = JSON.parse(data.toString('utf8'))
    } catch (error) {
      if (error.name === 'AbortError' || controller.signal.aborted) throw error
      throw engineFailure(503, 'OnlyOffice 返回了无效响应', 'onlyoffice_invalid_response')
    }
    if (!result || typeof result !== 'object') throw engineFailure(503, 'OnlyOffice 返回了无效响应', 'onlyoffice_invalid_response')
    if (result.error !== undefined && result.error !== 0) throw mapOnlyOfficeFailure(Number(result.error))
    if (result.endConvert !== true || typeof result.fileUrl !== 'string') {
      throw engineFailure(503, '转换引擎未返回完成结果', 'onlyoffice_incomplete_response')
    }
    const resultUrl = outputUrl(result.fileUrl, docsUrl)
    stage = 'download'
    const pdfResponse = await fetchImpl(resultUrl, { signal: controller.signal, redirect: 'error' })
    if (!pdfResponse.ok) {
      throw engineFailure(503, '无法读取 OnlyOffice 转换结果', 'onlyoffice_result_download_failed', { upstreamStatus: pdfResponse.status })
    }
    const pdf = await responseBuffer(pdfResponse, MAX_OUTPUT, controller.signal)
    if (pdf.subarray(0, 4).toString() !== '%PDF') throw engineFailure(422, '转换结果无效', 'onlyoffice_invalid_pdf')
    stage = 'save'
    await fs.writeFile(outputPath, pdf, { mode: 0o600 })
    await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({
      engine: 'x2t',
      engineVersion: '',
      missingFonts: [],
      blankPageCandidates: [],
      warnings: ['inspection_incomplete'],
      inspectionComplete: false,
      fontCheckComplete: false
    }), { mode: 0o600 })
    return outputPath
  } catch (error) {
    if (aborted) throw engineFailure(499, 'Request closed', 'request_closed')
    if (timedOut || error.name === 'AbortError') throw engineFailure(504, '转换超时', 'onlyoffice_timeout')
    if (error instanceof QueueError) throw error
    const reason = stage === 'download' ? 'onlyoffice_result_network_failed'
      : stage === 'save' ? 'onlyoffice_output_save_failed' : 'onlyoffice_network_failed'
    throw engineFailure(503, '转换引擎不可用', reason)
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', abort)
  }
}

module.exports = { convert, jwtToken, mapOnlyOfficeFailure, responseBuffer, outputUrl, DIAGNOSTIC_REASONS }
