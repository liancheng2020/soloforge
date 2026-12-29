// Loopback-only HTTP bridge so the sidebar panel can show balance/alert state,
// save webhook + thresholds and trigger test pushes. Binds 127.0.0.1; never
// returns the webhook url or secret. CORS is not '*' for blocked origins — a
// random page must not be able to repoint someone's webhook or spam their IM.
// Degrades gracefully: if the port is taken or the client can't reach it, the
// panel shows the reason and a manual state.json path.

import http from 'node:http'
import { withSignature, signatureEnabled, effectiveNotify, isWebhookConfigured as configured } from './notify.js'
import { effectiveThresholds, thresholdsMisconfigured } from './balance.js'
import { mergeStateFromDisk, stateLockHeld, webhookFingerprint } from './state.js'

export const LOCAL_API_PORT = 17430

const CHANNELS = new Set(['none', 'wecom', 'dingtalk', 'feishu', 'bark', 'serverchan', 'telegram', 'generic'])
const MAX_URL = 2048
const MAX_BODY = 8192

// What the panel is allowed to see of a verdict: no fingerprint, since it is
// derived from the url/secret and /status must never help reconstruct those.
const publicVerify = (v) => (v
  ? { at: v.at, ok: v.ok, channel: v.channel, error: v.error, persisted: v.persisted !== false }
  : null)

// Show only the host so the panel can confirm the endpoint without exposing it.
function hostOf(wh) {
  if (!wh?.url) return ''
  if (wh.channel === 'telegram') return 'api.telegram.org'
  try { return new URL(wh.url).host } catch { return '' }
}

// Loopback origins (dev server / desktop webview) plus opaque origins — a
// file:// page or a custom app scheme arrives as the literal "null".
function originAllowed(origin) {
  if (!origin || origin === 'null') return true
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
  } catch { return false }
}

// A non-http(s) scheme is the host shell itself (dsh-app://app, tape://…).
// It always looks "cross-site" to the browser when it calls 127.0.0.1, so the
// Sec-Fetch-Site rule must not apply to it.
function shellOrigin(origin) {
  if (!origin || origin === 'null') return false
  try {
    const u = new URL(origin)
    return u.protocol !== 'http:' && u.protocol !== 'https:'
  } catch { return false }
}

const fail = (code, message) => ({ ok: false, code, message })
const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0, raw = ''
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) { resolve(null); req.destroy(); return }
      raw += chunk
    })
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve(null) } })
    req.on('error', () => resolve(null))
  })
}

// Validate the panel submission before it touches state (never trust the client).
function validate(body) {
  const channel = String(body?.channel || '').trim()
  if (!CHANNELS.has(channel)) return { error: fail('bad-channel', '不支持的推送通道') }
  if (channel === 'none') return { value: { channel: 'none', url: '', secret: '' } }

  const url = String(body?.url ?? '').trim()
  if (!url) return { error: fail('bad-url', channel === 'telegram' ? '请填写 Bot Token' : '请填写 webhook 地址') }
  if (url.length > MAX_URL) return { error: fail('bad-url', `地址过长（上限 ${MAX_URL} 字符）`) }

  if (channel === 'telegram') {
    if (!/^[A-Za-z0-9_:.-]{8,200}$/.test(url)) return { error: fail('bad-url', 'Bot Token 格式不正确，形如 123456789:AA...') }
    const chat = String(body?.secret ?? '').trim()
    if (!chat) return { error: fail('bad-secret', '请填写 chat_id') }
    return { value: { channel, url, secret: chat } }
  }

  let parsed
  try { parsed = new URL(url) } catch { return { error: fail('bad-url', '地址格式不正确，需要以 http(s):// 开头') } }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: fail('bad-url', '只支持 http/https 地址') }
  const secret = channel === 'dingtalk' ? String(body?.secret ?? '').trim().slice(0, 256) : ''
  return { value: { channel, url, secret } }
}

// Turn a platform business code into a next step the user can act on.
function hintFor(channel, code, error, status) {
  const e = String(error || '')
  const c = code == null ? '' : String(code)
  if (/no webhook configured/.test(e)) return '先在面板里选择通道并保存地址'
  if (/webhook url empty/.test(e)) return '请补全 webhook 地址后重试'
  if (status === 0) return '网络不可达：确认本机能访问该地址（或被代理/防火墙拦截）'
  if (channel === 'wecom') {
    if (c === '93000') return 'Webhook 地址无效或机器人已被移除，请在群机器人里重新获取'
    if (c === '45009') return '发送太频繁，等几分钟再试'
  }
  if (channel === 'dingtalk') {
    if (c === '300001') return 'access_token 无效，请重新复制机器人 Webhook'
    if (c === '310000') return '加签或关键词校验未通过：核对加签密钥，或给机器人设置关键词白名单'
  }
  if (channel === 'feishu' && (c === '19021' || c === '19024')) return '签名或关键词校验失败，请在机器人安全设置里核对'
  if (channel === 'telegram') {
    if (c === '401') return 'Bot Token 无效，请到 @BotFather 重新获取'
    if (/chat not found/i.test(e)) return 'chat_id 不正确：先把机器人拉进群并让它收到一条消息'
  }
  if (status >= 400) return '地址可达但被拒绝，请核对 URL 与机器人状态'
  return ''
}

export function startLocalApi({ port = LOCAL_API_PORT, state, notifier, config, logger, save, diag, poke, onListening, onListenError }) {
  let lastTest = 0
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin
    const crossSite = req.headers['sec-fetch-site'] === 'cross-site'
    const blocked = !originAllowed(origin) || (crossSite && !shellOrigin(origin))
    // '*' (not the echoed origin) because the host shell uses a custom scheme
    // where browser origin serialisation is not guaranteed to round-trip. The
    // Origin gate above is what actually decides access.
    if (!blocked) res.setHeader('Access-Control-Allow-Origin', '*')
    if (blocked) {
      logger?.debug?.(`本地桥接拒绝了来源 ${origin || '(none)'}${crossSite ? '（cross-site）' : ''}`)
      return json(res, 403, fail('forbidden', '仅允许本机面板访问'))
    }

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      res.setHeader('Access-Control-Max-Age', '600')
      res.writeHead(204); res.end(); return
    }

    const path = (req.url || '').split('?')[0]
    const needJson = () => String(req.headers['content-type'] || '').includes('application/json')
    try {
      if (req.method === 'GET' && path === '/status') {
        const wh = state.webhook || {}
        const p = state.pending
        return json(res, 200, {
          channel: wh.channel || 'none',
          configured: configured(wh),
          urlHost: hostOf(wh),
          secretSet: !!wh.secret,
          balance: state.balance || null,
          alert: state.alert || null,
          pending: p ? { kind: p.kind, cause: p.cause || null, hold: !!p.hold, ambiguous: !!p.ambiguous, attempts: p.attempts || 0, lastError: p.lastError || null } : null,
          thresholds: effectiveThresholds(state, config),
          // An equal warn/critical pair in YAML cannot be rejected without
          // disabling the plugin; it falls back to the defaults and the panel
          // tells the user the config needs fixing.
          thresholdsAdjusted: thresholdsMisconfigured(state, config),
          quiet: config.balance?.quiet || { start: '', end: '' },
          enabled: config.balance?.enabled !== false,
          // Report what the sender will actually do: the user's custom footer
          // text, minus any explicit opt-out. There is no built-in line and no
          // switch left, so an untouched config reads as "off".
          signature: signatureEnabled(effectiveNotify(config.notify, state)),
          // Most recent "send test" outcome. `configured` only says a webhook is
          // stored; this is the only field that can say the channel ever worked.
          verify: publicVerify(state.verify),
          sourceDiag: diag ? diag() : null,
        })
      }

      // Save a webhook. The monitor reads state.webhook at send time and the
      // poke re-evaluates now, so no host restart is needed.
      if (req.method === 'POST' && path === '/webhook') {
        if (!needJson()) return json(res, 415, fail('bad-content-type', '请求格式不正确'))
        const body = await readJson(req)
        if (!body) return json(res, 400, fail('bad-json', '请求体不是合法 JSON'))
        const { value, error } = validate(body)
        if (error) return json(res, 400, error)

        // Transaction on a private clone: the shared monitor object must never
        // be rewritten mid-cycle, and non-owned sections come from disk.
        const tx = { ...state }
        mergeStateFromDisk(tx)
        const wasConfigured = configured(tx.webhook)
        // Any change to channel / url / secret invalidates the previous test: an
        // old "verified" badge must never survive a repointed webhook.
        const prev = tx.webhook || {}
        const changed = prev.channel !== value.channel
          || String(prev.url || '') !== String(value.url || '')
          || String(prev.secret || '') !== String(value.secret || '')
        tx.webhook = value
        const own = ['webhook']
        if (changed) { tx.verify = null; own.push('verify') }
        // First connect while already in an alert state: supplement ONE current
        // state notice — never while a monitor cycle holds the lock, so an
        // in-flight pending cannot be overwritten through the shared object.
        if (!wasConfigured && configured(value) && tx.alert?.level !== 'normal' && !tx.pending && !stateLockHeld()) {
          tx.pending = { kind: 'current', attempts: 0, hold: false, ambiguous: false, nextAt: Date.now(), lastError: null }
          own.push('pending')
        }
        if (save && save(tx, own) === false) {
          return json(res, 503, fail('busy', '状态文件被占用，请稍后重试'))
        }
        state.webhook = tx.webhook
        if (own.includes('verify')) state.verify = null
        if (own.includes('pending')) state.pending = tx.pending
        logger?.info?.(`推送通道已更新：${value.channel}`) // never log url/secret
        poke?.()
        return json(res, 200, {
          ok: true, channel: value.channel, configured: configured(value),
          urlHost: hostOf(value), secretSet: !!value.secret,
          // Echo the surviving test result: re-saving an unchanged webhook keeps
          // it, any edit drops it, and the panel must not have to guess which.
          verify: tx.verify ?? null,
        })
      }

      // Threshold prefs. Panel-owned; monitor re-reads them every cycle.
      if (req.method === 'POST' && path === '/prefs') {
        if (!needJson()) return json(res, 415, fail('bad-content-type', '请求格式不正确'))
        const body = await readJson(req)
        if (!body) return json(res, 400, fail('bad-json', '请求体不是合法 JSON'))
        const warn = Number(body?.warn)
        const critical = Number(body?.critical)
        if (!Number.isFinite(warn) || !Number.isFinite(critical) || warn <= 0 || critical <= 0) {
          return json(res, 400, fail('bad-thresholds', '阈值需为正数'))
        }
        if (warn <= critical) return json(res, 400, fail('bad-thresholds', '预警阈值需大于告急阈值'))
        const tx = { ...state }
        mergeStateFromDisk(tx)
        tx.prefs = { warn, critical }
        // Config-only transaction: pending belongs to the monitor's state
        // machine; a prefs save never owns it, even mid-delivery.
        if (save && save(tx, ['prefs']) === false) {
          return json(res, 503, fail('busy', '状态文件被占用，请稍后重试'))
        }
        state.prefs = tx.prefs
        logger?.info?.(`告警阈值已更新：预警 ${warn} / 告急 ${critical}`)
        poke?.()
        return json(res, 200, { ok: true, thresholds: effectiveThresholds(state, config) })
      }

      // There is no footer switch any more: the panel used to write
      // state.notify.signature here, and the value is now read-only legacy. The
      // route is gone rather than kept as a no-op so nothing can turn the old
      // install line back on.

      // Manual retry for a held / unconfirmed pending alert. Refused while a
      // monitor cycle is in flight: resetting the shared pending mid-send would
      // corrupt the delivery transaction.
      if (req.method === 'POST' && path === '/alert/retry') {
        if (stateLockHeld()) return json(res, 503, fail('busy', '监控周期进行中，请稍后重试'))
        const tx = { ...state }
        mergeStateFromDisk(tx)
        if (!tx.pending) return json(res, 400, fail('no-pending', '当前没有待发送的告警'))
        if (!configured(tx.webhook)) return json(res, 400, fail('not-configured', '还没有配置推送通道'))
        tx.pending = { ...tx.pending, attempts: 0, hold: false, ambiguous: false, nextAt: Date.now(), lastError: null }
        if (save && save(tx, ['pending']) === false) {
          return json(res, 503, fail('busy', '状态文件被占用，请稍后重试'))
        }
        state.pending = tx.pending
        poke?.()
        return json(res, 200, { ok: true })
      }

      if (req.method === 'POST' && path === '/test-push') {
        if (!configured(state.webhook)) return json(res, 400, fail('not-configured', '还没有配置推送通道'))
        const now = Date.now()
        if (now - lastTest < 3000) return json(res, 429, fail('too-frequent', '操作太频繁，请 3 秒后再试'))
        lastTest = now
        // Pin the exact configuration being tested. A send can take up to the
        // notifier timeout, and another page may save a different webhook in the
        // meantime: without this pin, A's success gets stamped on B's badge.
        const target = state.webhook
        const targetFp = webhookFingerprint(target)
        const channel = target.channel
        const r = await notifier.send(target, '余额哨兵 · 测试推送',
          withSignature('这是一条测试消息：webhook 通道工作正常。', effectiveNotify(config.notify, state)))
        const hint = r.ok ? '' : hintFor(channel, r.code, r.error, r.status || 0)

        // The saved config is the source of truth. If it moved while the request
        // was in flight, this verdict describes an endpoint nobody uses any more:
        // discard it instead of certifying the new one.
        const tx = { ...state }
        mergeStateFromDisk(tx)
        if (webhookFingerprint(tx.webhook) !== targetFp) {
          logger?.info?.('测试推送返回时推送配置已变更，本次结果已丢弃')
          return json(res, 200, {
            ok: r.ok, error: r.ok ? null : (r.error || ''), chunks: r.chunks || 0,
            status: r.status || 0, code: r.code ?? null, channel,
            hint, stale: true, verify: publicVerify(state.verify),
          })
        }

        // A stored webhook proves nothing about delivery, so the verdict is the
        // only thing that can turn the badge green. Memory is updated even when
        // the file write fails: leaving yesterday's green "succeeded" up for a
        // test that just failed is worse than a result that may not survive a
        // restart, as long as the panel says it was not persisted.
        const verify = { at: Date.now(), ok: !!r.ok, channel, error: r.ok ? null : (r.error || ''), fp: targetFp }
        let persisted = true
        tx.verify = verify
        try {
          if (save && save(tx, ['verify']) === false) persisted = false
        } catch (err) {
          persisted = false
          logger?.warn?.(`测试推送结果写入失败：${String(err?.message || err)}`)
        }
        state.verify = { ...verify, persisted }
        if (!persisted) logger?.warn?.('测试推送结果未能写入状态文件（文件被占用），本次仅在内存中生效')
        return json(res, 200, {
          ok: r.ok, error: r.ok ? null : (r.error || ''), chunks: r.chunks || 0,
          status: r.status || 0, code: r.code ?? null, channel,
          hint, persisted, verify: publicVerify(state.verify),
        })
      }

      return json(res, 404, fail('not-found', '未知接口'))
    } catch (err) {
      return json(res, 500, fail('internal', String(err?.message || err)))
    }
  })

  server.on('error', (err) => {
    logger?.warn?.(`本地桥接端口 ${port} 不可用（${err.code || err.message}），面板将显示降级说明`)
    onListenError?.(err)
  })
  server.listen(port, '127.0.0.1', () => {
    const boundPort = server.address().port
    logger?.info?.(`本地桥接已监听 127.0.0.1:${boundPort}`)
    onListening?.(boundPort)
  })
  return () => { try { server.close() } catch { /* already closed */ } }
}