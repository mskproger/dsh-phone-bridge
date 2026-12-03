import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createBridge } from './bridge.js'

/** Стабильное имя плагина в логах и загрузчике. */
export const name = 'phone-bridge'

/** Веб-сервер обязателен: мост проксирует именно его. */
export const inject = ['webServer']

const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|\[::1\]|::1)(?::\d{1,5})?$/

function text(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function port(value, fallback) {
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback
}

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return join(homedir(), '.dsh')
}

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Публикует мост: поднимает слушатель и пишет файл состояния с ссылкой входа.
 * @param ctx — контекст Host-плагина.
 * @param rawConfig — конфигурация строки плагина из патча профиля.
 */
export function apply(ctx, rawConfig) {
  const config = rawConfig ?? {}
  const listenHost = text(config.listenHost, '127.0.0.1')
  const listenPort = port(config.listenPort, 8788)
  const pinnedAuthority = text(config.pinnedAuthority, '127.0.0.1:8080')
  if (!LOOPBACK.test(pinnedAuthority)) {
    throw new Error(`phone-bridge: pinnedAuthority должен быть loopback-адресом, получено ${JSON.stringify(pinnedAuthority)}`)
  }
  const configuredKey = text(config.accessKey, '')
  const publicUrl = text(config.publicUrl, '')
  const stateFile = text(config.stateFile, join(dshHome(), 'phone-bridge.json'))
  const secureCookies = config.secureCookies !== false

  const previous = readState(stateFile)
  const accessKey =
    configuredKey !== ''
      ? configuredKey
      : typeof previous?.accessKey === 'string' && previous.accessKey !== ''
        ? previous.accessKey
        : randomBytes(16).toString('hex')

  const bridge = createBridge({
    resolveTarget: () => ({ host: '127.0.0.1', port: ctx.webServer.port }),
    pinnedAuthority,
    accessKey,
    secureCookies,
  })

  let published = false
  const publish = () => {
    if (published) return true
    if (!bridge.listening) return false
    const base = publicUrl !== '' ? publicUrl : `http://${listenHost}:${listenPort}/`
    const connection = ctx.get('connection')
    if (connection === undefined || typeof connection.authenticatedUrl !== 'function') return false
    const url = new URL(connection.authenticatedUrl(base))
    if (accessKey !== '') url.searchParams.set('key', accessKey)
    published = true
    try {
      mkdirSync(dirname(stateFile), { recursive: true })
      writeFileSync(
        stateFile,
        `${JSON.stringify(
          {
            url: url.toString(),
            publicUrl: base,
            listen: `${listenHost}:${listenPort}`,
            pinnedAuthority,
            accessKey,
            updatedAt: new Date().toISOString(),
          },
          undefined,
          2,
        )}\n`,
        'utf8',
      )
      console.log(`[phone-bridge] ссылка для телефона: ${url.toString()}`)
    } catch (error) {
      console.error('[phone-bridge] не удалось записать файл состояния:', String(error?.message ?? error))
    }
    return true
  }

  ctx.effect(() => {
    const onError = (error) => {
      console.error(`[phone-bridge] слушатель ${listenHost}:${listenPort} не поднялся:`, String(error?.message ?? error))
    }
    bridge.on('error', onError)
    bridge.listen(listenPort, listenHost)
    return () => {
      bridge.off('error', onError)
      bridge.close()
    }
  }, 'phone-bridge: слушатель')

  // Connection монтируется позже webServer: ссылка с токеном появляется,
  // как только сервис доступен, и переживает перезапуск вместе с cookie.
  ctx.effect(() => {
    let attempts = 0
    const timer = setInterval(() => {
      attempts += 1
      if (publish() || attempts >= 60) clearInterval(timer)
    }, 1_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'phone-bridge: публикация ссылки')
}
