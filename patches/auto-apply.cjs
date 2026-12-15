#!/usr/bin/env node
'use strict'
/**
 * Install-time prompt for the dsh-im patches shipped in patches/.
 *
 * Runs after `npm install` (package.json -> scripts.postinstall). It prints what
 * each patch does and ASKS the user whether to apply them now. Applying is
 * always non-fatal: idempotent, verified by a bundle marker, never breaks the
 * install, and never assumes a profile directory name.
 *
 * Non-interactive (no TTY): prints the same description plus the manual
 * commands and skips. Override with DSH_IM_BUBBLE_APPLY_PATCHES=1 (apply) or
 * =0 (skip). Force-skip everything with DSH_IM_BUBBLE_SKIP_PATCH=1.
 */
const { spawnSync } = require('node:child_process')
const { existsSync, readFileSync, readdirSync, statSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const HERE = __dirname
const PROMPT_TIMEOUT_MS = 60000

const PATCHES = [
  {
    id: 'gate',
    file: 'patch-dsh-im-group-scope.ps1',
    marker: '__qqScopeData',
    title: '群消息闸门 group-scope',
    summary: '让 dsh-im 的入站闸门读 qq-group-scope.json：档位为 all 时，群里没 @ 机器人的消息也能起 turn。不打的话，未 @ 消息即使被平台推过来也会被一律拦掉。',
    requires: [],
  },
  {
    id: 'coalesce',
    file: 'patch-dsh-im-qq-coalesce.ps1',
    marker: '__qqCob',
    title: 'QQ 连发合并 qq-coalesce',
    summary: '同一个人 2.5 秒内连发的纯文本先缓冲、再合并成一条交给模型（窗口可用 DSH_QQ_COALESCE_MS 调，0..3000，0 为关闭）。带附件、机器人发的、/ 和 ! 开头的消息不合并。依赖上面的闸门补丁，所以必须后打。',
    requires: ['gate'],
  },
]

function log(msg) { process.stdout.write('[dsh-im-bubble] ' + msg + '\n') }

function dshRoot() {
  return join(process.env.USERPROFILE || homedir(), '.dsh')
}

// Discover every profile that has dsh-im installed. No profile name is assumed.
function findBundles() {
  const out = []
  const explicit = process.env.DSH_PROFILE_DIR
  const candidates = []
  if (explicit) {
    candidates.push(explicit)
  } else {
    const root = join(dshRoot(), 'profiles')
    try {
      for (const name of readdirSync(root)) {
        const dir = join(root, name)
        try { if (statSync(dir).isDirectory()) candidates.push(dir) } catch {}
      }
    } catch {}
  }
  for (const profile of candidates) {
    const lib = join(profile, 'node_modules', '@xmanrui', 'dsh-im', 'lib', 'index.js')
    if (existsSync(lib)) out.push({ profile, lib })
  }
  return out
}

function markerState(lib, marker) {
  try { return readFileSync(lib, 'utf8').includes(marker) } catch { return null }
}

function applyPatch(patch, profile) {
  const script = join(HERE, patch.file)
  if (!existsSync(script)) return 'script-missing'
  // stdio:'ignore' also works where piped stdio is restricted.
  const r = spawnSync('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ProfilePath', profile],
    { stdio: 'ignore' })
  const lib = join(profile, 'node_modules', '@xmanrui', 'dsh-im', 'lib', 'index.js')
  const now = markerState(lib, patch.marker)
  if (now === true) return 'ok'
  if (now === false) return r.error ? ('spawn ' + (r.error.code || r.error.message)) : ('exit ' + r.status)
  return 'unverified'
}

function describe() {
  log('随包带了 ' + PATCHES.length + ' 个 dsh-im 补丁（作用于 @xmanrui/dsh-im 的 lib/index.js）：')
  PATCHES.forEach((p, i) => {
    log('  ' + (i + 1) + '. ' + p.title + ' —— ' + p.summary)
  })
}

function manualHint() {
  log('之后想手动打，可用：')
  log('  powershell -NoProfile -ExecutionPolicy Bypass -File patches/patch-dsh-im-group-scope.ps1')
  log('  powershell -NoProfile -ExecutionPolicy Bypass -File patches/patch-dsh-im-qq-coalesce.ps1')
  log('或 npm run patch:all / patch:all:dry（dry 只校验锚点，不动文件）。')
}

function applyAndReport(chosen, bundles) {
  const order = PATCHES.filter(p => chosen.includes(p.id))
  order.sort((a, b) => a.requires.length - b.requires.length)
  for (const bundle of bundles) {
    log('目标 profile: ' + bundle.profile)
    for (const p of order) {
      if (p.requires.some(id => !chosen.includes(id))) {
        log('  - ' + p.title + ': 跳过（缺少前置补丁）')
        continue
      }
      const state = markerState(bundle.lib, p.marker)
      if (state === true) { log('  - ' + p.title + ': 已经打过，跳过'); continue }
      const result = applyPatch(p, bundle.profile)
      if (result === 'ok') log('  - ' + p.title + ': 打好了')
      else if (result === 'script-missing') log('  - ' + p.title + ': 补丁脚本缺失')
      else log('  - ' + p.title + ': 没打成（' + result + '）；多半是 bundle 换版导致锚点变了，先跑 -DryRun 看')
    }
  }
  log('打完记得重启 DSH，补丁才会加载。')
}

function ask(question, choices) {
  const readline = require('node:readline')
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let done = false
    const finish = value => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { rl.close() } catch {}
      resolve(value)
    }
    const timer = setTimeout(() => {
      process.stdout.write('\n')
      log('等了 60 秒没收到选择，按跳过处理。')
      finish(null)
    }, PROMPT_TIMEOUT_MS)
    if (timer.unref) timer.unref()
    rl.question(question + ' [' + choices.join('/') + '] ', answer => {
      const v = String(answer || '').trim()
      if (!v) return finish('3')
      if (choices.includes(v)) return finish(v)
      finish(v)
    })
  })
}

async function main() {
  if (process.env.DSH_IM_BUBBLE_SKIP_PATCH === '1') {
    log('skip requested (DSH_IM_BUBBLE_SKIP_PATCH=1)')
    return
  }
  describe()

  if (process.platform !== 'win32') {
    log('当前不是 Windows：补丁不改本机文件，请在跑 dsh-im 的 Windows 机器上手动执行。')
    manualHint()
    return
  }
  const bundles = findBundles()
  if (!bundles.length) {
    log('还没找到 @xmanrui/dsh-im 的安装位置，先装好 dsh-im 再跑一次 npm run patch:all 即可。')
    return
  }

  const env = String(process.env.DSH_IM_BUBBLE_APPLY_PATCHES || '').trim().toLowerCase()
  const envYes = ['1', 'yes', 'y', 'true', 'on'].includes(env)
  const envNo = ['0', 'no', 'n', 'false', 'off'].includes(env)
  if (envNo) {
    log('DSH_IM_BUBBLE_APPLY_PATCHES=0：跳过补丁。')
    manualHint()
    return
  }
  if (envYes) {
    log('DSH_IM_BUBBLE_APPLY_PATCHES=1：直接执行补丁。')
    applyAndReport(PATCHES.map(p => p.id), bundles)
    return
  }

  if (!process.stdin.isTTY) {
    log('当前安装是非交互环境，没有弹提示：按默认只打闸门补丁 group-scope。')
    log('连发合并补丁不会自动打；想打就 npm run patch:coalesce，或设 DSH_IM_BUBBLE_APPLY_PATCHES=1 让两个都打。')
    applyAndReport(['gate'], bundles)
    return
  }

  log('是否现在执行补丁安装？')
  log('  1 = 两个都打（推荐）')
  log('  2 = 只打闸门补丁（未 @ 群消息也能起 turn）')
  log('  3 = 跳过，稍后手动执行')
  const answer = await ask('请选择', ['1', '2', '3'])
  if (answer === '1') return applyAndReport(PATCHES.map(p => p.id), bundles)
  if (answer === '2') return applyAndReport(['gate'], bundles)
  log('已跳过，补丁没有执行。')
  manualHint()
}

main().catch(err => {
  log('提示环节出错但不影响安装：' + (err && err.message ? err.message : err))
  process.exitCode = 0
})