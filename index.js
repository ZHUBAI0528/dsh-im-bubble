/**
 * dsh-im-bubble —— 依托 @xmanrui/dsh-im 的子插件
 *
 * 目的：让回复"一条一条"发出去，更像真人聊天，而不是甩一大段。
 * 三条策略：
 *   1) 路由跟随会话：工具拿 sessionId → 反查 dsh-im 的会话键（group:<openid> / c2c:<openid>）
 *      → 用 draft 目标直接发到当前群/当前私聊；找不到就不发。
 *   2) 单轮去重：同一轮对话里同样的内容只发一次（气泡 + 终稿重复的问题在提示层兜住）。
 *   3) 群消息范围声明：读 dsh-im 的群归档库判断本群"全部消息 / 仅 @"，注入给模型。
 * 全程不改动 dsh-im 本体。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const name = 'dsh-im-bubble'
export const inject = ['tools', 'dshIm']

const MAX_BUBBLES = 8
const MAX_BUBBLE_CHARS = 500
const DEFAULT_INTERVAL_MS = 1500
const JITTER_MS = 500
const DEFAULT_GROUP_MAX_BUBBLES = 5
const DEFAULT_PRIVATE_MAX_BUBBLES = 8
const STATE_TTL_MS = 30_000
const SCOPE_TTL_MS = 60_000
const DEDUPE_TTL_MS = 120_000
const DEFAULT_RECENT_COUNT = 10
const RECENT_TTL_MS = 5_000
const SCOPE_STORE_TTL_MS = 3_000
const AMBIENT_NEAR = 3

/** 群消息范围三档，对齐 QQ 群机器人设置里的「机器人可获取的群聊消息范围」 */
const SCOPE_ALL = 'all' // 全部消息：非 @ 也起 turn、也回复
const SCOPE_RECENT = 'mention-recent' // 仅 @ 回复，但能看到 @ 前后最近的消息
const SCOPE_ONLY = 'mention-only' // 仅 @ 消息可见，且只回 @ 的那条

/** dsh-im 的会话键scope前缀：group / c2c / p2p / direct（各渠道私聊键不同） */
const CONVERSATION_KEY_RE = /^(group|c2c|p2p|direct):(\S+)$/
/** 会话键的 thread 后缀（Telegram topic / Slack thread / Feishu topic）：先剥掉再路由，本插件不进主题 */
const CONVERSATION_KEY_THREAD_RE = /^(group):([^:\s]+)(?::thread:\S+|:[^\s:]+)$/
/** 归档文本里的 @ 标注形如 <@openid> */
const MENTION_RE = /<@[0-9A-Za-z_-]+>/

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** dsh-im 只认 plain 与 markdown */
function normalizeFormat(value) {
  return value === 'markdown' ? 'markdown' : 'plain'
}

/**
 * 行尾是这些符号时，换行不算消息边界（下一句还属于同一句话）。
 * 例：`现在写进记忆了：` 后面接 `日常对话默认…` 必须并成同一条。
 */
const NO_SPLIT_TAIL = /[：:，,、；;（(【\[《“‘"'\u2014\u2013\-/]$/u

/**
 * 把一段文本切成若干条消息：一行一条，但只在不"半句话"的行尾断开。
 * - 行尾是 句号/感叹/问号/省略号/表情/普通文字 → 收一条
 * - 行尾是 冒号/逗号/顿号/分号/开括号/破折号/开引号 → 继续攒，不拆
 * - 空行永远收条
 * 单条过长再硬切，保证不塞爆一条消息。
 */
export function splitBubbles(text) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!raw) return []
  const parts = []
  let current = ''
  const flushPart = () => {
    const trimmed = current.trim()
    if (trimmed) parts.push(trimmed)
    current = ''
  }
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    if (!line) {
      flushPart()
      continue
    }
    current = current ? `${current}\n${line}` : line
    if (!NO_SPLIT_TAIL.test(line)) flushPart()
  }
  flushPart()

  const out = []
  for (const part of parts) {
    if (part.length <= MAX_BUBBLE_CHARS) {
      out.push(part)
      continue
    }
    let rest = part
    while (rest.length > MAX_BUBBLE_CHARS) {
      out.push(rest.slice(0, MAX_BUBBLE_CHARS))
      rest = rest.slice(MAX_BUBBLE_CHARS)
    }
    if (rest) out.push(rest)
  }
  return out.filter(Boolean).slice(0, MAX_BUBBLES)
}

/** 取 dshIm 服务，兼容 ctx.dshIm 与 ctx.get('dshIm') */
function imService(ctx) {
  try {
    if (ctx.dshIm && typeof ctx.dshIm.send === 'function') return ctx.dshIm
  } catch { /* 忽略 */ }
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get('dshIm') : null
    if (viaGet && typeof viaGet.send === 'function') return viaGet
  } catch { /* 忽略 */ }
  return null
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** dsh-im 每个机器人的会话状态文件：integrations/dsh-<channel>/bots/<botId>/state.json */
function botStatePath(botId, channel) {
  const ch = String(channel || 'qq')
  // weixin 的 state 布局例外：accounts/<botId>/state.json（其它渠道是 bots/<botId>/state.json）
  const dir = ch === 'weixin' ? 'accounts' : 'bots'
  return join(dshHome(), 'integrations', `dsh-${ch}`, dir, String(botId), 'state.json')
}

/**
 * 会话键 → dsh-im draft 投递目标。
 * 各渠道 route 字段（对齐 dsh-im delivery-adapter normalizeRoute）：
 *   qq      group→groupOpenId / c2c→userOpenId
 *   feishu  group→chatId / p2p(ou_)→openId
 *   dingtalk group→openConversationId / p2p→userId
 *   wecom    direct|group→chatId
 *   wecom-app p2p→chatId
 *   weixin   p2p→toUserId
 *   telegram direct|group→chatId
 *   discord  direct|group→channelId
 *   whatsapp direct|group→jid
 *   matrix   direct:dm:→dm userId / group:room:→room roomId（见键形白名单）
 *   slack    direct→channelId（conversation）
 * 只允许 kind + route 两个键；认不出的键形返回 null。
 */
function routeFromConversationKey(botId, conversationKey, channel) {
  let raw = String(conversationKey ?? '').trim()
  // Matrix 键形先认：direct:dm:<userId> / group:room:<roomId>[$<root>]（roomId 含 ':'，通用 RE 会误吞）
  if (channel === 'matrix') {
    const mDm = /^direct:dm:(\S+)$/.exec(raw)
    if (mDm) return { botId, channel: 'matrix', conversationKey: raw, kind: 'dm', route: { userId: mDm[1] } }
    const mRoom = /^group:room:([^$\s]+)(?:\$+\S*)?$/.exec(raw)
    if (mRoom) return { botId, channel: 'matrix', conversationKey: raw, kind: 'room', route: { roomId: mRoom[1] } }
  }
  const thread = CONVERSATION_KEY_THREAD_RE.exec(raw)
  if (thread) raw = `group:${thread[2]}`
  const match = CONVERSATION_KEY_RE.exec(raw)
  if (!match) return null
  const [, type, id] = match
  const ch = String(channel || '').toLowerCase()
  switch (ch) {
    case 'qq':
      return type === 'group'
        ? { botId, channel: ch, conversationKey: raw, kind: 'group', route: { groupOpenId: id } }
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { userOpenId: id } }
    case 'feishu':
      return type === 'group'
        ? { botId, channel: ch, conversationKey: raw, kind: 'group', route: { chatId: id } }
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { openId: id } }
    case 'dingtalk':
      return type === 'group'
        ? { botId, channel: ch, conversationKey: raw, kind: 'group', route: { openConversationId: id } }
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { userId: id } }
    case 'wecom':
      return type === 'group'
        ? { botId, channel: ch, conversationKey: raw, kind: 'group', route: { chatId: id } }
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { chatId: id } }
    case 'wecom-app':
      return type === 'group' ? null : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { chatId: id } }
    case 'weixin':
      return type === 'group' ? null : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { toUserId: id } }
    case 'telegram':
      // 之前两分支都返回 kind:'chat'，会被 maxFor 当成群聊类，私聊也套 5 条上限
      return type === 'group'
        ? { botId, channel: ch, conversationKey: raw, kind: 'group', route: { chatId: id } }
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { chatId: id } }
    case 'discord':
      return { botId, channel: ch, conversationKey: raw, kind: 'channel', route: { channelId: id } }
    case 'whatsapp':
      return type === 'group'
        ? { botId, channel: ch, conversationKey: raw, kind: 'group', route: { jid: id } }
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { jid: id } }
    case 'slack':
      return type === 'group' ? null : { botId, channel: ch, conversationKey: raw, kind: 'conversation', route: { channelId: id } }
    case 'imessage':
      // 已核实：dsh-im src/channels/imessage/runtime.mjs:55 读 target.route.chatGuid
      return type === 'group'
        ? null
        : { botId, channel: ch, conversationKey: raw, kind: 'user', route: { chatGuid: id } }
    case 'email':
      // 已核实：email-runtime.mjs:419 normalizeAddress(target.route.address)、:425 subject
      // 会话键的 id 必须是邮箱地址；不是地址就返回 null，绝不猜
      if (!id.includes('@')) return null
      return { botId, channel: ch, conversationKey: raw, kind: 'user', route: { address: id } }
    default:
      return null
  }
}

const stateCache = new Map() // path -> { at, sessions: Map(sessionId -> conversationKey) }
const bindings = new Map() // sessionId -> { botId, channel, conversationKey }
const scopeCache = new Map() // groupOpenId -> { at, scope, source, total, ambient }
const sentTurns = new Map() // sessionId -> { turn, hashes:Set<string> }
let botCache = { at: 0, bots: [] }
let botCacheRefreshing = null

function sessionsOfState(path) {
  const now = Date.now()
  const cached = stateCache.get(path)
  if (cached && now - cached.at < STATE_TTL_MS) return cached.sessions
  const sessions = new Map()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const map = parsed?.sessions
    if (map && typeof map === 'object') {
      for (const [key, sessionId] of Object.entries(map)) {
        if (typeof sessionId === 'string' && sessionId) sessions.set(sessionId, key)
      }
    }
  } catch { /* 文件不存在或格式变了：当作没有映射 */ }
  stateCache.set(path, { at: now, sessions })
  return sessions
}

/**
 * 同步扫描 integrations/dsh-<channel>/{bots,accounts}/<botId>/state.json，列出全部机器人。
 * guideText 在回合开始拼装时 im.listBots() 的异步刷新多半没回来，botCache 还是空数组——
 * 二级绑定会全部 miss（微信会话被误判为「没有绑定」的缺口）。目录结构是文件系统事实。
 */
function scanBotStates() {
  const root = join(dshHome(), 'integrations')
  const out = []
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith('dsh-')) continue
      const channel = ent.name.slice(4)
      for (const layout of ['bots', 'accounts']) {
        let subs = []
        try { subs = readdirSync(join(root, ent.name, layout), { withFileTypes: true }) } catch { continue }
        for (const b of subs) {
          if (!b.isDirectory()) continue
          try { statSync(join(root, ent.name, layout, b.name, 'state.json')); out.push({ botId: b.name, channel }) } catch { /* 无 state.json 的目录不算 bot */ }
        }
      }
    }
  } catch { /* integrations 目录不存在：没有任何 bot */ }
  return out
}

/**
 * 兜底绑定：state.json 的 sessions 映射是 bot 进程的投影，可能被回滚/覆盖成旧会话。
 * 直接扫描 integrations/dsh-<channel>/workspaces.json 的投递目标推导：
 * 「所有机器人合计恰好一个群聊目标」时才认定绑定（多群/0 群一律保守返回 null，绝不瞎猜）。
 * 不依赖 botCache（guideText 在回合开始拼装时 listBots 可能还没跑过）。
 */
const fallbackBindingCache = new Map() // preferredBotId -> { at, binding }

function fallbackGroupBinding(preferredBotId = '') {
  const cacheKey = String(preferredBotId || '')
  const cached = fallbackBindingCache.get(cacheKey)
  if (cached && Date.now() - cached.at < STATE_TTL_MS) return cached.binding
  const binding = fallbackGroupBindingUncached(cacheKey)
  fallbackBindingCache.set(cacheKey, { at: Date.now(), binding })
  return binding
}

function fallbackGroupBindingUncached(preferredBotId = '') {
  try {
    const root = join(dshHome(), 'integrations')
    const channels = ['qq', 'weixin', 'feishu', 'dingtalk', 'wecom', 'wecom-app', 'telegram', 'discord', 'whatsapp', 'slack', 'matrix', 'imessage', 'email']
    const found = []
    for (const ch of channels) {
      let parsed
      try {
        parsed = JSON.parse(readFileSync(join(root, `dsh-${ch}`, 'workspaces.json'), 'utf8'))
      } catch { /* 渠道未安装或文件不存在 */ continue }
      const all = parsed?.deliveryTargets
      if (!all || typeof all !== 'object') continue
      for (const [botId, list] of Object.entries(all)) {
        // 兼容两种存储形状：数组 [{targetId,...}] 或对象 {targetId: {...}}
        const items = Array.isArray(list)
          ? list
          : list && typeof list === 'object'
            ? Object.entries(list).map(([tid, t]) => (t && typeof t === 'object' ? { targetId: tid, ...t } : null)).filter(Boolean)
            : []
        for (const t of items) {
          if (!(t && t.kind === 'group' && t.route && typeof t.route === 'object')) continue
          const conversationKey =
            (t.sessionSync && typeof t.sessionSync.conversationKey === 'string' && t.sessionSync.conversationKey) || null
          // 有 sessionSync.conversationKey 就用它（键形白名单校验）；
          // 否则要求 route 的群字段本身合法（QQ groupOpenId 等），再补 group:<id> 形键。
          const routeId = Object.values(t.route).find((v) => typeof v === 'string' && v)
          if (conversationKey) {
            if (CONVERSATION_KEY_RE.test(conversationKey) || /^(direct:dm|group:room):/.test(conversationKey)) {
              found.push({ botId: String(botId), channel: ch, conversationKey })
            }
          } else if (routeId && routeFromConversationKey(String(botId), `group:${routeId}`, ch)?.kind === 'group') {
            found.push({ botId: String(botId), channel: ch, conversationKey: `group:${routeId}` })
          }
        }
      }
    }
    // 指定了机器人时先只看它自己的群目标：唯一就认，避免别的渠道/机器人把候选搅成多个
    const preferred = String(preferredBotId || '')
    if (preferred) {
      const mine = found.filter((item) => item.botId === preferred)
      if (mine.length === 1) return mine[0]
    }
    if (found.length !== 1) return null
    return found[0]
  } catch {
    return null
  }
}

/**
 * 第四级绑定：直接问 dsh-im 运行时服务「这个会话是哪个渠道的哪个会话」。
 * 微信(dsh-weixin) 渠道不落 integrations/dsh-weixin/bots/<botId>/state.json，也不写 deliveryTargets，
 * 前三级（事件缓存 / state.json / 唯一群目标）对它全是空的 —— 只有服务自己知道绑定。
 * 返回的 binding 若带 kind+route，可直接作为 im.send 的 destination 使用。
 */
let lastBindingDiag = ''

async function bindingFromImService(im, sessionId) {
  if (!im || !sessionId) return null
  const pick = (res) => {
    if (!res || typeof res !== 'object') return null
    const inner = res.binding && typeof res.binding === 'object' ? res.binding : res
    const conversationKey = typeof inner.conversationKey === 'string' && inner.conversationKey ? inner.conversationKey : ''
    const kind = typeof inner.kind === 'string' && inner.kind ? inner.kind : ''
    const route = inner.route && typeof inner.route === 'object' && !Array.isArray(inner.route) ? inner.route : null
    if (!conversationKey && !(kind && route)) return null
    const botId = String(res.botId ?? inner.botId ?? '')
    let channel = String(res.channel ?? inner.channel ?? '')
    if (!channel) {
      // 服务返回可能不带 channel，用机器人列表反查（微信 botId → weixin）
      const hit = botCache.bots.find((bot) => bot.botId === botId)
      if (hit) channel = hit.channel
    }
    return { botId, channel, conversationKey, kind, route }
  }
  // 方法名以 dsh-im lib 的 provide('dshIm') 为准：describeConversation / describeConversationSync
  const probes = [
    ['describeConversation', () => im.describeConversation(sessionId)],
    ['describeConversationSync', () => im.describeConversationSync(sessionId)],
    ['describeConversationBySession', () => im.describeConversationBySession(sessionId)],
    ['describeConversationBySessionSync', () => im.describeConversationBySessionSync(sessionId)],
  ]
  const diag = []
  for (const [name, call] of probes) {
    if (typeof im[name] !== 'function') {
      diag.push(name + ':absent')
      continue
    }
    try {
      const raw = await call()
      if (!raw) {
        diag.push(name + ':null')
        continue
      }
      diag.push(name + ':hit')
      const got = pick(raw)
      if (got) {
        lastBindingDiag = diag.join(' ')
        return got
      }
      diag.push('shape=' + JSON.stringify(raw).slice(0, 160))
    } catch (error) {
      diag.push(name + ':err=' + String(error?.message || error).slice(0, 80))
    }
  }
  lastBindingDiag = diag.join(' ')
  return null
}

function bindingForSession(sessionId, configBotId) {
  if (!sessionId) return null
  const live = bindings.get(sessionId)
  if (live) return live
  for (const bot of (botCache.bots.length ? botCache.bots : scanBotStates())) {
    if (configBotId && bot.botId !== configBotId) continue
    const key = sessionsOfState(botStatePath(bot.botId, bot.channel)).get(sessionId)
    if (!key) continue
    const binding = { botId: bot.botId, channel: bot.channel, conversationKey: key }
    bindings.set(sessionId, binding)
    return binding
  }
  // 第三级兜底：唯一群聊目标推导（state.json 被 bot 回滚、pre-bind 事件又没赶上时的保险）。
  // 注意：结果不写入 bindings 缓存——映射恢复后以 state.json / 事件为准。
  // 第三级兜底仅在 configBotId 明确指定时启用：空 configBotId 的调用方（guideText 等）
  // 无法验证会话归属，多渠道环境下「唯一群目标」会跨渠道乱猜（微信会话被认成 QQ 群的事故源头）。
  if (!configBotId) return null
  const binding = fallbackGroupBinding(configBotId)
  if (binding && binding.botId === configBotId) return binding
  return null
}

function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id
  return typeof id === 'string' && id ? id : ''
}

async function listBots(im) {
  const now = Date.now()
  if (now - botCache.at < STATE_TTL_MS && botCache.bots.length) return botCache.bots
  if (!botCacheRefreshing) {
    botCacheRefreshing = (async () => {
      try {
        const raw = await im.listBots()
        const list = Array.isArray(raw) ? raw : []
        botCache = {
          at: Date.now(),
          bots: list
            .map((bot) => ({ botId: String(bot?.botId ?? ''), channel: String(bot?.channel ?? '') }))
            .filter((bot) => bot.botId),
        }
      } catch {
        botCache = { at: Date.now(), bots: botCache.bots }
      } finally {
        botCacheRefreshing = null
      }
      return botCache.bots
    })()
  }
  await botCacheRefreshing.catch(() => null)
  return botCache.bots
}

/** 兼容两种返回形状：老版本直接给数组，新版本给 { botId, channel, targets } */
function targetsOf(payload) {
  if (Array.isArray(payload)) return payload
  if (Array.isArray(payload?.targets)) return payload.targets
  return []
}

/**
 * 解析投递目标。
 * 默认跟随当前会话；配置 followSession:false 时退回静态 targetId（旧行为）。
 */
async function resolveRoute(ctx, config, exec) {
  const im = imService(ctx)
  if (!im) return { error: '没摸到 dshIm 服务——dsh-im 没启用，或版本太老不支持同 Host 投递。' }

  const configBotId = String(config?.botId ?? '').trim()
  await listBots(im)

  if (config?.followSession !== false) {
    let botId = configBotId
    if (!botId) {
      // 机器人优先选：QQ 等国内渠道 > 其它；同级取先见
      const priority = ['qq', 'weixin', 'feishu', 'dingtalk', 'wecom', 'wecom-app']
      const bots = botCache.bots
      const picked = bots.find((bot) => priority.includes(String(bot.channel).toLowerCase()))
        ?? bots.find((bot) => bot.channel.toLowerCase() === 'qq') ?? bots[0]
      botId = String(picked?.botId ?? '')
    }
    if (!botId) {
      return { error: '找不到可用的机器人。请在插件配置里填 botId，或到 dsh-im 设置页确认机器人已连接。' }
    }
    const sessionId = sessionIdOf(exec)
    let binding = bindingForSession(sessionId || null, configBotId || botId)
    if (!binding?.conversationKey) {
      // 仍有渠道不落盘（如微信私聊），问运行时服务要绑定
      const live = await bindingFromImService(im, sessionId)
      if (live) binding = live
    }
    if (binding?.kind && binding?.route) {
      // 服务直接给了可用的 kind+route，不必再走「会话键文本 → route」的解析
      return { im, target: { botId: binding.botId || botId, kind: binding.kind, route: binding.route } }
    }
    if (!binding?.conversationKey) {
      return {
        error:
          '当前会话没有绑定任何 IM 会话（可能是从桌面端发起的对话）。按规则这一条不发。' +
          '诊断：sessionId=' + (sessionId || '(空)') + ' 机器人=' + (botId || '(无)') +
          ' 已保存的群目标=' + (fallbackGroupBinding(configBotId || botId) ? '有' : '无') +
          ' 服务探测=' + (lastBindingDiag || '(未调用)'),
      }
    }
    const target = routeFromConversationKey(binding.botId || botId, binding.conversationKey, binding.channel)
    if (!target) {
      return { error: `认不出当前会话的会话键：${binding.conversationKey}。这条不发。` }
    }
    return { im, target }
  }

  // 静态模式（旧行为）
  let botId = configBotId
  if (!botId && typeof im.listBots === 'function') {
    const priority = ['qq', 'weixin', 'feishu', 'dingtalk', 'wecom', 'wecom-app']
    const bots = botCache.bots
    const picked = bots.find((bot) => priority.includes(String(bot.channel).toLowerCase()))
      ?? bots.find((bot) => bot.channel.toLowerCase() === 'qq') ?? bots[0]
    botId = String(picked?.botId ?? '')
  }
  if (!botId) {
    return { error: '找不到可用的机器人。请在插件配置里填 botId，或到 dsh-im 设置页确认机器人已连接。' }
  }
  let targetId = String(config?.targetId ?? '').trim()
  if (!targetId && typeof im.listTargets === 'function') {
    const list = targetsOf(await im.listTargets(botId))
    targetId = String(list[0]?.targetId ?? '')
  }
  if (!targetId) {
    return {
      error: '这个机器人下还没有保存的投递目标。请到 dsh-im 设置页 → 主动投递 → 新建目标，保存后把 targetId 填进本插件配置。',
    }
  }
  return { im, target: { botId, targetId } }
}

/**
 * 占位符识别：模型想表达「正文保持空白」时爱写（正文留空）/正文已留空/（无内容）这类说明。
 * 这类文本一旦进了气泡或正文通道，就会被当成真实消息发出去，看起来像故障。
 * 归一化后按白名单判定，命中就不发。
 */
const PLACEHOLDER_CORES = new Set([
  '正文留空', '正文已留空', '正文为空', '正文空白', '留空', '已留空',
  '无内容', '无正文', '空', '略', '省略', '无', '空消息', '正文', '此处留白', '留白',
])

function isPlaceholderText(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return true
  // 去掉包裹符号与所有空白、标点，只留汉字/字母/数字
  const core = raw
    .replace(/[\s\u3000]/g, '')
    .replace(/^[（(\[【<《"']+|[）)\]】>》"']+$/g, '')
    .replace(/[。！，、~～…\.!?,]+$/g, '')
  if (PLACEHOLDER_CORES.has(core)) return true
  // 纯符号/纯省略号也算占位
  return !/[\p{Script=Han}A-Za-z0-9]/u.test(core)
}

function hashBubble(text) {
  // 轻量指纹：去空白 + 小写，避免标点/换行差异被当成新内容
  return String(text ?? '').replace(/\s+/g, '').toLowerCase()
}

function dedupeBubbles(sessionId, turn, bubbles) {
  if (!sessionId) return { send: bubbles, skipped: [] }
  const state = sentTurns.get(sessionId)
  if (!state || state.turn !== turn || Date.now() - state.at > DEDUPE_TTL_MS) {
    const fresh = { turn, at: Date.now(), hashes: new Set(bubbles.map(hashBubble)) }
    sentTurns.set(sessionId, fresh)
    return { send: bubbles, skipped: [] }
  }
  const send = []
  const skipped = []
  for (const bubble of bubbles) {
    const hash = hashBubble(bubble)
    if (state.hashes.has(hash)) {
      skipped.push(bubble)
      continue
    }
    send.push(bubble)
  }
  for (const bubble of send) sentTurns.get(sessionId)?.hashes.add(hashBubble(bubble))
  return { send, skipped }
}

/** 逐条投递；任何一条失败就停下并报告，不盲目重试 */
async function sendBubbles(im, target, bubbles, { format, intervalMs, signal } = {}) {
  const base = Number.isFinite(Number(intervalMs)) ? Number(intervalMs) : DEFAULT_INTERVAL_MS
  const sent = []
  const failed = []
  for (let i = 0; i < bubbles.length; i += 1) {
    if (signal?.aborted) {
      failed.push({ index: i, reason: '调用被取消' })
      break
    }
    if (i > 0) {
      const jitter = Math.floor(Math.random() * JITTER_MS)
      await sleep(Math.max(120, base + jitter))
    }
    try {
      const payload = { format }
      if (signal) payload.signal = signal
      const destination = target.kind ? { kind: target.kind, route: target.route } : target.targetId
      const result = await im.send(target.botId, destination, bubbles[i], payload)
      if (result?.sent === true) {
        sent.push(bubbles[i])
      } else {
        failed.push({ index: i, reason: '平台没有返回 sent:true' })
        break
      }
    } catch (error) {
      failed.push({ index: i, reason: String(error?.message || error) })
      break
    }
  }
  return { sent, failed }
}

/**
 * 三档范围与 dsh-im 共用一个文件：插件负责探测与落盘，dsh-im 的 QQ 桥读它决定"谁能起 turn"。
 * 结构：{ default, detected: {群openid: 档}, overrides: {群openid: 档} }
 * 生效优先级：overrides > detected > default
 */
function scopeStorePath() {
  return join(dshHome(), 'integrations', 'dsh-im', 'qq-group-scope.json')
}

function normalizeScope(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === SCOPE_ALL) return SCOPE_ALL
  if (text === SCOPE_RECENT || text === 'recent' || text === 'mention_with_recent') return SCOPE_RECENT
  if (text === SCOPE_ONLY || text === 'mention' || text === 'mention_only') return SCOPE_ONLY
  return null
}

let scopeStoreCache = null // { at, data }

function readScopeStore() {
  const now = Date.now()
  if (scopeStoreCache && now - scopeStoreCache.at < SCOPE_STORE_TTL_MS) return scopeStoreCache.data
  let data = { default: SCOPE_RECENT, effective: {}, detected: {}, overrides: {} }
  try {
    const parsed = JSON.parse(readFileSync(scopeStorePath(), 'utf8'))
    if (parsed && typeof parsed === 'object') {
      data = {
        default: normalizeScope(parsed.default) ?? SCOPE_RECENT,
        effective: parsed.effective && typeof parsed.effective === 'object' ? { ...parsed.effective } : {},
        detected: parsed.detected && typeof parsed.detected === 'object' ? { ...parsed.detected } : {},
        overrides: parsed.overrides && typeof parsed.overrides === 'object' ? { ...parsed.overrides } : {},
      }
    }
  } catch { /* 文件还不存在或损坏：用默认档 */ }
  scopeStoreCache = { at: now, data }
  return data
}

function writeScopeStore(data) {
  try {
    mkdirSync(dirname(scopeStorePath()), { recursive: true })
    writeFileSync(scopeStorePath(), JSON.stringify({
      _comment: 'QQ 群消息范围。effective 是本群最终生效档，dsh-im 只读它（缺省回落 default）；detected 是归档推断，overrides 是 cordis.patch.yml 里 groupScopes 的镜像。',
      updatedAt: new Date().toISOString(),
      default: data.default,
      effective: data.effective ?? {},
      detected: data.detected ?? {},
      overrides: data.overrides ?? {},
    }, null, 2), 'utf8')
    scopeStoreCache = { at: Date.now(), data }
    return true
  } catch {
    return false
  }
}

/** 把默认档 / 本群探测结果 / 本群最终生效档同步进文件，供 dsh-im 读取；只在内容变化时写盘 */
function syncScopeStore({ defaultScope, groupOpenId, detected, override, effective }) {
  const store = readScopeStore()
  let changed = false
  if (defaultScope && store.default !== defaultScope) {
    store.default = defaultScope
    changed = true
  }
  if (groupOpenId && detected && store.detected?.[groupOpenId] !== detected) {
    store.detected = store.detected ?? {}
    store.detected[groupOpenId] = detected
    changed = true
  }
  if (groupOpenId && override && store.overrides?.[groupOpenId] !== override) {
    store.overrides = store.overrides ?? {}
    store.overrides[groupOpenId] = override
    changed = true
  }
  if (groupOpenId && effective && store.effective?.[groupOpenId] !== effective) {
    store.effective = store.effective ?? {}
    store.effective[groupOpenId] = effective
    changed = true
  }
  if (changed) writeScopeStore(store)
  return store
}

let scopeDbPromise = null
let scopeDbHandle = null

/** 只读打开归档库，进程内复用一份连接 */
async function scopeDb() {
  if (!scopeDbPromise) {
    scopeDbPromise = (async () => {
      try {
        const { DatabaseSync } = await import('node:sqlite')
        scopeDbHandle = new DatabaseSync(
          join(dshHome(), 'integrations', 'dsh-im', 'group-history.sqlite'),
          { readOnly: true },
        )
        return scopeDbHandle
      } catch {
        return null
      }
    })()
  }
  return scopeDbPromise
}

/**
 * 从归档推断本群档位（只看最近 200 条）：
 *   一条非 @ 都没有         → 仅 @
 *   非 @ 都紧贴在某条 @ 旁   → 仅 @ + 最近消息
 *   存在远离 @ 的非 @        → 全部消息
 */
async function detectGroupScope(groupOpenId) {
  const cached = scopeCache.get(groupOpenId)
  if (cached && Date.now() - cached.at < SCOPE_TTL_MS) return cached

  let outcome = { scope: null, source: 'archive-unavailable', total: 0, ambient: 0, far: 0, at: Date.now() }
  try {
    const db = await scopeDb()
    if (db) {
      const rows = db.prepare(
        'SELECT m.text AS text FROM messages m JOIN groups g ON g.id = m.group_id '
        + 'WHERE g.platform_group_id = ? ORDER BY m.sent_at DESC LIMIT 200',
      ).all(groupOpenId).reverse()
      const flags = rows.map((row) => MENTION_RE.test(String(row?.text ?? '')))
      const total = flags.length
      let ambient = 0
      let far = 0
      for (let index = 0; index < flags.length; index += 1) {
        if (flags[index]) continue
        ambient += 1
        const near = flags.slice(Math.max(0, index - AMBIENT_NEAR), index + AMBIENT_NEAR + 1).some(Boolean)
        if (!near) far += 1
      }
      if (total === 0) outcome = { scope: null, source: 'archive-empty', total, ambient, far, at: Date.now() }
      else if (far > 0) outcome = { scope: SCOPE_ALL, source: 'archive', total, ambient, far, at: Date.now() }
      else if (ambient > 0) outcome = { scope: SCOPE_RECENT, source: 'archive', total, ambient, far, at: Date.now() }
      else outcome = { scope: SCOPE_ONLY, source: 'archive', total, ambient, far, at: Date.now() }
    }
  } catch { /* 库不可用：落到 null，由默认档兜底 */ }
  scopeCache.set(groupOpenId, outcome)
  return outcome
}

/** 同步解析本群生效档位，并把结果同步给 dsh-im */
function resolveGroupScope(groupOpenId, settings) {
  const configOverride = normalizeScope(settings?.groupScopes?.[groupOpenId])
  const store = readScopeStore()
  const storedOverride = normalizeScope(store.overrides?.[groupOpenId])
  const detected = normalizeScope(scopeCache.get(groupOpenId)?.scope)
  const defaultScope = normalizeScope(settings?.groupScopeDefault) ?? store.default
  const scope = configOverride
    ?? storedOverride
    ?? detected
    ?? normalizeScope(store.detected?.[groupOpenId])
    ?? defaultScope
    ?? SCOPE_RECENT
  syncScopeStore({
    defaultScope,
    groupOpenId,
    detected,
    override: configOverride ?? storedOverride,
    effective: scope,
  })
  return scope
}

const recentCache = new Map() // "群openid:条数" -> { at, lines }

/** 归档里该群最近若干条消息，一行一条，给模型当上下文 */
function recentGroupLines(groupOpenId, limit) {
  const count = Math.max(1, Math.min(Number(limit) || DEFAULT_RECENT_COUNT, 30))
  const key = `${groupOpenId}:${count}`
  const cached = recentCache.get(key)
  if (cached && Date.now() - cached.at < RECENT_TTL_MS) return cached.lines
  let lines = []
  try {
    const db = scopeDbHandle
    if (db) {
      const rows = db.prepare(
        'SELECT m.sender_name AS name, m.sent_at AS at, m.text AS text FROM messages m JOIN groups g ON g.id = m.group_id '
        + 'WHERE g.platform_group_id = ? ORDER BY m.sent_at DESC LIMIT ?',
      ).all(groupOpenId, count).reverse()
      lines = rows.map((row) => {
        const time = new Date(Number(row?.at ?? 0))
        const clock = Number.isFinite(time.getTime())
          ? `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`
          : '--:--'
        const body = String(row?.text ?? '')
          .replace(/<faceType=[^>]*>/g, '')
          .replace(/<@[0-9A-Za-z_-]+>/g, '@')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300)
        const name = String(row?.name ?? '').trim() || '群成员'
        const shown = !body || body === '@' ? '（表情或附件）' : body
        return `[${clock}] ${name}：${shown}`
      }).filter((line) => line)
    }
  } catch { /* 读不到就当没有历史 */ }
  recentCache.set(key, { at: Date.now(), lines })
  return lines
}

function scopeLabel(scope) {
  if (scope === SCOPE_ALL) return '全部消息（群里任何人说话机器人都能收到，非 @ 也会回应）'
  if (scope === SCOPE_RECENT) return '仅 @ 消息 + @ 前后最近的消息'
  if (scope === SCOPE_ONLY) return '仅 @ 机器人的消息（群里其他人的日常聊天看不到）'
  return '未知（按仅 @ 处理，不要假设自己看到了全部群聊）'
}

/**
 * 正文收尾策略。旧键 finalTextPolicy 的 empty 值已废弃：它字面意思就是「正文留空」，
 * 模型照做就会写出（正文留空）占位符，被当成一条真实消息发出去（2026-11-16 事故）。
 * 现在只有两种：confirm（不超过 12 字的自然确认，默认）/ brief（不超过 6 字）。
 */
function finalTextMode(settings) {
  const mode = String(settings?.finalTextMode ?? '').trim().toLowerCase()
  if (mode === 'brief' || mode === 'confirm') return mode
  const legacy = String(settings?.finalTextPolicy ?? '').trim().toLowerCase()
  if (legacy === 'short') return 'brief'
  return 'confirm'
}

/** 给模型的常驻说明：会话类型、消息范围、气泡使用规则 */
function guideText(settings, assembly) {
  const sessionId = assembly?.agent?.session?.id
  const binding = sessionId ? bindingForSession(sessionId, '') : null
  const target = binding ? routeFromConversationKey(binding.botId, binding.conversationKey, binding.channel) : null
  const lines = ['【IM 气泡投递】']

  if (!target) {
    lines.push('当前会话没有绑定 QQ/其它 IM 会话：不要调用 im_bubble / im_bubbles，正常在正文里回答。')
    return lines.join('\n')
  }
  if (target.kind === 'group') {
    const groupOpenId = target.route.groupOpenId
    const scope = resolveGroupScope(groupOpenId, settings)
    lines.push(`当前是 IM 群聊（群 ${String(groupOpenId).slice(0, 8)}…）。`)
    lines.push(`本群机器人可获取的消息范围：${scopeLabel(scope)}。`)
    if (scope === SCOPE_ONLY) {
      lines.push('本群只收到 @ 自己的消息：不要假装知道群里其他聊天，也不要引入你没收到的上下文。')
    } else {
      const recent = recentGroupLines(groupOpenId, settings?.recentCount)
      if (recent.length) {
        lines.push('')
        lines.push(`【本群最近 ${recent.length} 条消息】（来自 dsh-im 归档，按时间先后；若其中包含本轮提问属正常，同一句话不要回两遍）`)
        lines.push(...recent)
        lines.push('以上就是你能看到的群聊上下文，不要假设还有更多。')
      }
    }
  } else {
    lines.push('当前是 IM 私聊。')
  }
  lines.push('回复需要拆成多条时才用 im_bubbles，按空行分段，每段一条，会按节奏逐条发出。')
  lines.push('内容只有一段（一段自然完整的话）时直接写在正文里回复，不要调 im_bubble / im_bubbles——正文本身就是发给对方的消息。')
  lines.push('用 im_bubbles 发了多条气泡时，最后一段必须与正文衔接：正文直接承接最后一条气泡的内容（如最后一句话、收尾或后续），不要复述气泡里已有的话。')
  lines.push('同一轮对话里，同一段内容只能出现一次：不要先在正文里说一遍、再用气泡重发；也不要重复调用同一个工具发同样的内容。')
  lines.push(
    finalTextMode(settings) === 'brief'
      ? '正文语气保持简短，不超过 6 字，不要复述气泡内容。'
      : '正文语气保持自然，不超过 12 字，不要复述气泡内容。',
  )
  // 占位符是历史事故源头：模型想「保持空白」时写出（正文留空）这类说明，正文通道会把它当真实消息发出去。
  lines.push('绝对不要在正文里写「正文留空」「（正文已留空）」「（无内容）」这类占位说明——它们会被当成一条真实消息发给对方，看起来像 AI 出故障。要么写一句自然的话，要么什么都不写。')
  const groupMax = Number(settings?.groupMaxBubbles)
  if (target.kind === 'group') {
    lines.push(`群聊单轮气泡最多 ${Number.isFinite(groupMax) ? groupMax : DEFAULT_GROUP_MAX_BUBBLES} 条，超了就要压缩条数，不要跨轮补发。`)
    lines.push('群里有人连着发好几条时，它们可能已经被合并成一条交给你；按合并后的整体回应一次，不要逐条回。')
  }
  return lines.join('\n')
}

function summarize(bubbles, outcome, skipped) {
  if (outcome.error) return '⚠️ ' + outcome.error
  const lines = [`发出去 ${outcome.sent.length}/${bubbles.length} 条气泡`]
  if (skipped.length) lines.push(`跳过 ${skipped.length} 条重复内容`)
  if (outcome.failed.length) {
    const fail = outcome.failed[0]
    lines.push(`第 ${fail.index + 1} 条卡住了：${fail.reason}`)
  }
  lines.push('正文不要复述这些内容。')
  return lines.join('；')
}

export function apply(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}

  if (typeof ctx.on === 'function') {
    // dsh-im 在绑定/解绑会话时广播，用来即时拿到 sessionId ↔ 会话键
    ctx.on('dsh-im/session-pre-bind', (payload) => {
      if (!payload?.sessionId || !payload?.conversationKey) return
      bindings.set(String(payload.sessionId), {
        botId: String(payload.botId ?? ''),
        channel: String(payload.channel ?? ''),
        conversationKey: String(payload.conversationKey),
      })
    }, { global: true })
    ctx.on('dsh-im/session-unbind', (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const known = bindings.get(sessionId)
      if (known && known.conversationKey === payload?.conversationKey) bindings.delete(sessionId)
    }, { global: true })
    // 每轮开始清掉上一轮的指纹
    ctx.on('agent/inbox/claimed', ({ agent, turn } = {}) => {
      const sessionId = String(agent?.session?.id ?? '')
      if (sessionId) sentTurns.set(sessionId, { turn, at: Date.now(), hashes: new Set() })
    }, { global: true })
  }

  const registerGuide = (target) => {
    if (typeof target?.systemPrompt?.context !== 'function') return
    target.systemPrompt.context({
      name: 'dsh-im-bubble:guide',
      order: 117,
      text: (assembly) => guideText(settings, assembly),
    })
  }
  // 先把归档库打开，保证第一轮拼提示时就能读到群聊上下文
  void scopeDb()

  if (typeof ctx.inject === 'function') ctx.inject(['systemPrompt'], registerGuide)
  else registerGuide(ctx)

  const maxFor = (kind) => {
    const groupish = kind === 'group' || kind === 'room' || kind === 'chat' || kind === 'channel' || kind === 'conversation' || kind === 'topic'
    const configured = Number(groupish ? settings.groupMaxBubbles : settings.privateMaxBubbles)
    if (Number.isFinite(configured) && configured > 0) return Math.min(configured, MAX_BUBBLES)
    return groupish ? DEFAULT_GROUP_MAX_BUBBLES : DEFAULT_PRIVATE_MAX_BUBBLES
  }

  async function deliver(exec, rawText, { format, intervalMs, single } = {}) {
    const text = String(rawText ?? '').trim()
    if (!text) return { ok: false, message: '空消息本鲸不发。' }

    const all = splitBubbles(text)
    if (!all.length) return { ok: false, message: '空消息本鲸不发。' }
    const dropped = single && all.length > 1 ? all.length - 1 : 0
    const sliced = dropped ? all.slice(0, 1) : all
    // 占位符（正文留空/（无内容）之类）一律不发：它不是聊天内容，发出去只会像故障
    const placeholders = sliced.filter((bubble) => isPlaceholderText(bubble))
    let bubbles = sliced.filter((bubble) => !isPlaceholderText(bubble))
    if (!bubbles.length) {
      return { ok: false, message: '这条只有占位说明（如「正文留空」），不是真实内容，没有发送。请发真正要说的话。' }
    }

    const route = await resolveRoute(ctx, { ...settings, format }, exec)
    if (route.error) return { ok: false, message: '⚠️ ' + route.error }

    const { im, target } = route
    const kind = target.kind ?? 'target'
    // 群聊：顺手刷新一下本群消息范围，供本轮/下一轮的提示使用
    if (target.kind === 'group') {
      await detectGroupScope(target.route.groupOpenId)
      resolveGroupScope(target.route.groupOpenId, settings)
    }
    const cap = maxFor(kind)
    // 超上限不再整轮丢弃（方案 A）：前 cap-1 条照发，余下全部合进最后一条
    let merged = 0
    if (cap > 0 && bubbles.length > cap) {
      const keep = cap > 1 ? cap - 1 : 0
      const tail = bubbles.slice(keep).join('\n')
      merged = bubbles.length - keep
      bubbles = keep ? bubbles.slice(0, keep) : []
      bubbles.push(tail.length > MAX_BUBBLE_CHARS ? `${tail.slice(0, MAX_BUBBLE_CHARS - 1)}…` : tail)
    }

    const sessionId = sessionIdOf(exec)
    // 轮次信号：优先用 exec.turn；拿不到就按 90 秒时间桶切，保证不会跨轮永久去重
    const turnKey = exec?.turn ?? exec?.agent?.turn ?? Math.floor(Date.now() / 90_000)
    const { send, skipped } = dedupeBubbles(sessionId, turnKey, bubbles)
    if (!send.length) {
      return { ok: false, message: '这一轮已经发过同样的内容，跳过重复发送。正文也不要再复述。' }
    }

    const outcome = await sendBubbles(im, target, send, {
      format: normalizeFormat(format ?? settings.format),
      intervalMs,
      signal: exec?.signal,
    })

    // 失败/未发出的那些不算已发，从本轮指纹里撤掉，允许重试
    const turnState = sessionId ? sentTurns.get(sessionId) : null
    if (turnState && outcome.failed.length) {
      for (const bubble of send.slice(outcome.sent.length)) turnState.hashes.delete(hashBubble(bubble))
    }

    return {
      ok: !outcome.failed.length,
      sent: outcome.sent.length,
      skipped: skipped.length,
      dropped,
      merged,
      placeholders: placeholders.length,
      // preview 给桌面端/Web GUI 看：气泡内容在工具卡片里完整可见，正文就不用复述
      preview: outcome.sent.map((bubble, index) => `${index + 1}. ${bubble}`).join('\n'),
      message: merged
        ? `${summarize(send, outcome, skipped)}；超上限的 ${merged} 段已并进最后一条`
        : summarize(send, outcome, skipped),
    }
  }

  ctx.tools.register(defineTool({
    name: 'im_bubble',
    description: '给**当前会话**发一条 IM 消息（一条气泡）。只想补一句话时用；内容只有一段时不要调用本工具，直接正文回复。'
      + '（终稿已自动拆条，正常回复即可，通常不需要调用本工具。）'
      + '目标自动跟随当前群聊/私聊，不能指定群或人。正文回复直接承接气泡内容，不要复述。',
    parameters: {
      text: { type: 'string', description: '这一条气泡的正文，建议不超过 200 字' },
      format: { type: 'string', description: '可选，plain（默认）或 markdown' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: [value.message, value.preview].filter(Boolean).join('\n\n') }],
    },
    async execute(args, exec) {
      const outcome = await deliver(exec, args.text, { format: args.format ?? settings.format, single: true })
      if (outcome.dropped) {
        return { ok: outcome.ok === true, message: `${outcome.message}（这段文本有 ${outcome.dropped + 1} 段，本条只发了第一段；其余请用 im_bubbles 发，或删掉）` }
      }
      return { ok: outcome.ok === true, message: outcome.message }
    },
  }))

  // 工具描述里的群聊上限跟着配置走，不再写死 5
  const configuredGroupCap = Number(settings.groupMaxBubbles)
  const shownGroupCap = Number.isFinite(configuredGroupCap) && configuredGroupCap > 0
    ? Math.min(configuredGroupCap, MAX_BUBBLES)
    : DEFAULT_GROUP_MAX_BUBBLES

  ctx.tools.register(defineTool({
    name: 'im_bubbles',
    description: '把一段文本切成多条 IM 消息，逐条按节奏发到**当前会话**，模拟真人连发。只在内容确实需要拆成多条时使用。'
      + '切分规则：逐行切，行尾是句号/感叹号/问号/表情/普通文字就断一条，行尾是冒号/逗号/顿号等未说完的符号就并到下一条。'
      + '**注意**：终稿本身已经会自动按同一规则拆条，正常回复即可，通常不需要调用本工具；内容只有一段时不要调用本工具，直接正文回复。'
      + `写的时候用空行分段，每段一个气泡；群聊单轮最多 ${shownGroupCap} 条（超出的部分会合并进最后一条发送，不会丢）。`
      + '最后一段写收尾或后续，正文将直接承接它；正文里绝对不要写「正文留空」「（无内容）」这类占位说明——那会被当成真实消息发出去。',
    parameters: {
      text: { type: 'string', description: '整段文本；用空行分隔每一段气泡' },
      format: { type: 'string', description: '可选，plain（默认）或 markdown' },
      intervalMs: { type: 'number', description: '可选，两条之间隔多少毫秒，默认 1500' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: [value.message, value.preview].filter(Boolean).join('\n\n') }],
    },
    async execute(args, exec) {
      const configured = Number(args.intervalMs)
      const intervalMs = Number.isFinite(configured) ? configured : settings.intervalMs
      const outcome = await deliver(exec, args.text, { format: args.format ?? settings.format, intervalMs })
      return { ok: outcome.ok === true, message: outcome.message }
    },
  }))
}