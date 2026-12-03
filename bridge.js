import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'

/**
 * Заголовки hop-by-hop: их нельзя пересылать в обе стороны,
 * транспортом управляет Node.
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const COOKIE_NAME = 'dsh_bridge_key'

/** Сравнение строк за постоянное время. */
function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''), 'utf8')
  const b = Buffer.from(String(right ?? ''), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Достаёт значение cookie по имени из заголовка Cookie. */
function readCookie(header, name) {
  if (typeof header !== 'string' || header === '') return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    if (part.slice(0, index).trim() !== name) continue
    return part.slice(index + 1).trim()
  }
  return undefined
}

/** Копия входящих заголовков с подменой Host и Origin на закреплённый authority. */
function rewriteHeaders(headers, pinnedAuthority) {
  const out = { ...headers }
  for (const name of Object.keys(out)) {
    if (HOP_BY_HOP.has(name)) delete out[name]
  }
  out.host = pinnedAuthority
  if (out.origin !== undefined) out.origin = `http://${pinnedAuthority}`
  delete out['proxy-connection']
  return out
}

function writeText(res, status, body) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'text/plain; charset=utf-8',
  })
  res.end(body)
}

function failSocket(socket, status, text) {
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  )
  socket.destroy()
}

/**
 * Создаёт HTTP-мост к локальному слушателю DSH.
 * @param options.resolveTarget — функция, возвращающая `{ host, port }` актуального веб-сервера.
 * @param options.pinnedAuthority — authority, которым подменяются Host/Origin (loopback).
 * @param options.accessKey — ключ доступа; пустая строка отключает проверку.
 * @param options.secureCookies — добавлять ли `Secure` к cookie ключа (TLS терминируется снаружи).
 */
export function createBridge({ resolveTarget, pinnedAuthority, accessKey = '', secureCookies = true }) {
  const gated = accessKey !== ''

  const isGranted = (req) => {
    if (!gated) return true
    const url = new URL(req.url ?? '/', 'http://bridge.invalid')
    const fromQuery = url.searchParams.get('key')
    if (fromQuery !== null && safeEqual(fromQuery, accessKey)) return true
    return safeEqual(readCookie(req.headers.cookie, COOKIE_NAME), accessKey)
  }

  const keyCookie = () =>
    `${COOKIE_NAME}=${accessKey}; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax` +
    (secureCookies ? '; Secure' : '')

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://bridge.invalid')
    const viaQuery = gated && safeEqual(url.searchParams.get('key') ?? '', accessKey)
    if (!isGranted(req)) {
      writeText(res, 404, 'Not found\n')
      return
    }

    let target
    try {
      target = resolveTarget()
    } catch (error) {
      writeText(res, 503, `bridge unavailable: ${String(error?.message ?? error)}\n`)
      return
    }

    const upstream = http.request(
      {
        host: target.host,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: rewriteHeaders(req.headers, pinnedAuthority),
        agent: false,
      },
      (upstreamResponse) => {
        const headers = { ...upstreamResponse.headers }
        delete headers.connection
        delete headers['keep-alive']
        delete headers['transfer-encoding']
        const existing = headers['set-cookie']
        const cookies = Array.isArray(existing) ? [...existing] : existing === undefined ? [] : [existing]
        if (viaQuery) cookies.push(keyCookie())
        if (cookies.length > 0) headers['set-cookie'] = cookies
        res.writeHead(upstreamResponse.statusCode ?? 502, headers)
        upstreamResponse.pipe(res)
      },
    )

    upstream.on('error', (error) => {
      if (res.headersSent) {
        res.destroy(error)
        return
      }
      writeText(res, 502, `bridge upstream error: ${String(error?.message ?? error)}\n`)
    })

    req.on('aborted', () => upstream.destroy())
    req.pipe(upstream)
  })

  // Долгие agent-ходы и SSE не должны обрываться таймаутами транспорта.
  server.requestTimeout = 0
  server.headersTimeout = 120_000
  server.keepAliveTimeout = 72_000

  server.on('upgrade', (req, clientSocket, clientHead) => {
    const url = new URL(req.url ?? '/', 'http://bridge.invalid')
    const viaQuery = gated && safeEqual(url.searchParams.get('key') ?? '', accessKey)
    if (!isGranted(req)) {
      failSocket(clientSocket, 404, 'Not Found')
      return
    }

    let target
    try {
      target = resolveTarget()
    } catch {
      failSocket(clientSocket, 503, 'Service Unavailable')
      return
    }

    const headers = { ...req.headers, host: pinnedAuthority }
    if (headers.origin !== undefined) headers.origin = `http://${pinnedAuthority}`

    const upstream = http.request({
      host: target.host,
      port: target.port,
      method: req.method,
      path: req.url,
      headers,
      agent: false,
    })

    upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 ${upstreamResponse.statusCode} ${upstreamResponse.statusMessage ?? 'Switching Protocols'}`]
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
      }
      if (viaQuery) lines.push(`set-cookie: ${keyCookie()}`)
      clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (upstreamHead !== undefined && upstreamHead.length > 0) clientSocket.write(upstreamHead)
      if (clientHead !== undefined && clientHead.length > 0) upstreamSocket.write(clientHead)

      upstreamSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upstreamSocket.destroy())
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })

    upstream.on('response', (upstreamResponse) => {
      clientSocket.write(
        `HTTP/1.1 ${upstreamResponse.statusCode} ${upstreamResponse.statusMessage ?? 'Refused'}\r\nConnection: close\r\n\r\n`,
      )
      clientSocket.destroy()
    })

    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
    upstream.end()
  })

  return server
}

export { COOKIE_NAME }
