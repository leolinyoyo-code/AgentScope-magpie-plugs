// AgentScope 每日签到 —— 本地守护进程
//
// 职责：
//   - 只读 magpie 的 plugin-auth.json 里的 agentscope* 账号（不声明 provider、不碰对话链路）
//   - 每天北京时间 settings.at（默认 09:00）对每个账号跑一次签到：
//       登录触发 daily_login +1 -> 核对贡献值流水 -> 领活动礼包 -> 达阈值自动兑换 Credits
//   - 回写轮换后的 token 用 store.saveAccountTokens（原子、写前复查、不覆盖别的账号）
//   - 本地看板 + JSON API（默认 127.0.0.1:4391），无鉴权，靠网络边界

import http from "node:http"
import net from "node:net"
import crypto from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, extname, join, normalize, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { createApi, beijingDayKey, beijingClock } from "./engine/api.mjs"
import { loadAccounts, publicAccount } from "./engine/accounts.mjs"
import { saveAccountTokens } from "./engine/store.mjs"
import { runCheckin, readRunnerOptions } from "./engine/runner.mjs"
import {
  DEFAULT_PORT,
  PLUGIN_NAME,
  formatHttpHost,
  pidAlive,
  probeDaemon,
  probeHostFor,
  readControl,
  readDaemonInfo,
  resolveCfgDir,
  stateDirFor,
  writeDaemonInfo,
} from "./lifecycle.mjs"

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const VERSION = "0.1.0"
const DAY_MS = 86400000

const DEFAULT_SETTINGS = {
  enabled: true,
  at: "09:00", // 北京时间
  redeemThreshold: 10,
  autoRedeem: true,
  autoClaimCampaigns: true,
  gapMs: 1500, // 账号之间的最小间隔
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
}
const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nowIso = () => new Date().toISOString()
const shortErr = (e) => String(e?.message ?? e ?? "").replace(/\s+/g, " ").slice(0, 240)

function readJson(file, fallback) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    return raw ?? fallback
  } catch {
    return fallback
  }
}

function writeJson(file, data, mode) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8")
  if (mode) {
    try {
      chmodSync(tmp, mode)
    } catch {}
  }
  renameSync(tmp, file)
}

function normalizeAt(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? "").trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`
}

export function normalizeSettings(raw) {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const n = Number(o.redeemThreshold)
  const gap = Number(o.gapMs)
  return {
    enabled: o.enabled !== false,
    at: normalizeAt(o.at) ?? DEFAULT_SETTINGS.at,
    redeemThreshold: Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SETTINGS.redeemThreshold,
    autoRedeem: o.autoRedeem !== false,
    autoClaimCampaigns: o.autoClaimCampaigns !== false,
    gapMs: Number.isFinite(gap) && gap >= 200 ? Math.floor(gap) : DEFAULT_SETTINGS.gapMs,
  }
}

// 是否到了今天的签到时间（北京时间）
export function isDue(settings, nowMs, lastRunDay) {
  if (!settings.enabled) return false
  const dayKey = beijingDayKey(nowMs)
  if (lastRunDay === dayKey) return false
  const [h, m] = settings.at.split(":").map(Number)
  const bj = new Date(nowMs + 8 * 3600 * 1000)
  const mins = bj.getUTCHours() * 60 + bj.getUTCMinutes()
  return mins >= h * 60 + m
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--addr" || a === "--port" || a === "--cfg" || a === "--state" || a === "--key") {
      out[a.slice(2)] = argv[++i]
    }
  }
  return out
}

export async function startDaemon(opts = {}) {
  const log = opts.log ?? ((...a) => console.log(new Date().toISOString(), ...a))
  const now = opts.now ?? (() => Date.now())
  const api = opts.api ?? createApi()
  const args = opts.args ?? parseArgs()

  const cfgDir = opts.cfgDir || args.cfg || process.env.AG_CONFIG_DIR || resolveCfgDir(process.env)
  const stateDir = opts.stateDir || args.state || process.env.AG_STATE_DIR || stateDirFor(cfgDir)
  mkdirSync(stateDir, { recursive: true })
  const dashDir = join(PLUGIN_DIR, "dashboard")

  const wantPort = Number.isFinite(opts.port)
    ? opts.port
    : args.port !== undefined
      ? Number(args.port)
      : Number(process.env.AG_DAEMON_PORT) || DEFAULT_PORT
  const host = opts.host || process.env.AG_DAEMON_ADDR || "127.0.0.1"
  const managed = process.env.AG_MANAGED === "1" || opts.managed === true

  // ---- 状态文件 ----
  const settingsFile = join(stateDir, "settings.json")
  const historyFile = join(stateDir, "history.json")
  const ledgerFile = join(stateDir, "ledger.json")

  let settings = normalizeSettings({ ...DEFAULT_SETTINGS, ...readJson(settingsFile, {}) })
  let history = readJson(historyFile, [])
  if (!Array.isArray(history)) history = []
  let ledger = readJson(ledgerFile, {})
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) ledger = {}

  const saveSettings = () => writeJson(settingsFile, settings)
  const saveHistory = () => writeJson(historyFile, history.slice(-500))
  const saveLedger = () => writeJson(ledgerFile, ledger)

  let stopped = false
  let port = 0
  let server = null
  let whenStoppedResolve = null
  const whenStopped = new Promise((r) => (whenStoppedResolve = r))
  const timers = []
  let running = null // 当前签到批次（Promise）

  const saveTokensFor = (acctKey) => async (acct) => {
    const res = saveAccountTokens(cfgDir, acctKey, {
      access: acct.access,
      refresh: acct.refresh,
      expires: acct.expires,
    })
    if (!res.ok) log(`[store] 回写 ${acctKey} token 失败：${res.error}`)
  }

  async function runAll({ trigger = "manual", only = null } = {}) {
    if (running) return running
    const p = (async () => {
      const loaded = loadAccounts(cfgDir)
      if (!loaded.ok) {
        return { ok: false, error: loaded.error, results: [] }
      }
      const accounts = only ? loaded.accounts.filter((a) => a.acctKey === only) : loaded.accounts
      const results = []
      for (let i = 0; i < accounts.length; i++) {
        const acct = accounts[i]
        if (i > 0 && settings.gapMs > 0) await sleep(settings.gapMs)
        let r
        try {
          r = await runCheckin(acct, {
            api,
            now,
            saveTokens: saveTokensFor(acct.acctKey),
            options: {
              redeemThreshold: settings.redeemThreshold,
              autoRedeem: settings.autoRedeem,
              autoClaimCampaigns: settings.autoClaimCampaigns,
            },
          })
        } catch (e) {
          r = {
            acctKey: acct.acctKey,
            accountId: acct.accountId,
            dayKey: beijingDayKey(now()),
            outcome: "failed",
            credit: 0,
            message: shortErr(e),
          }
        }
        results.push(r)
        history.push({ ...r, at: nowIso(), trigger })
        if (r.outcome === "claimed" || r.outcome === "done") {
          ledger[r.acctKey] = {
            dayKey: r.dayKey,
            outcome: r.outcome,
            credit: r.credit || 0,
            balance: r.after?.balance ?? r.before?.balance ?? null,
            redeemable: r.after?.redeemable ?? r.before?.redeemable ?? null,
            message: r.message,
            at: nowIso(),
          }
        } else {
          ledger[r.acctKey] = {
            ...(ledger[r.acctKey] || {}),
            dayKey: r.dayKey,
            outcome: "failed",
            message: r.message,
            at: nowIso(),
          }
        }
        log(`[checkin] ${acct.acctKey} ${r.outcome}：${r.message}`)
      }
      saveHistory()
      saveLedger()
      return { ok: true, results, at: nowIso(), trigger }
    })()
    running = p.finally(() => {
      running = null
    })
    return running
  }

  // ---- 定时检查（每 30s 看是否到点）----
  // 去重依据是「当天是否已经跑过排程」：优先看 ledger 里是否已有今天的记录
  // （重启不重复跑），否则看内存里的 lastScheduledDay。
  let lastScheduledDay = null
  const ranTodayInLedger = (today) =>
    Object.values(ledger).some((e) => e && e.dayKey === today && e.outcome !== "failed")
  async function schedulerTick() {
    if (stopped) return
    const today = beijingDayKey(now())
    if (lastScheduledDay === today) return
    if (ranTodayInLedger(today)) {
      lastScheduledDay = today
      return
    }
    if (!isDue(settings, now(), lastScheduledDay)) return
    lastScheduledDay = today
    log(`[scheduler] 到达 ${settings.at}（北京），开始每日签到`)
    try {
      await runAll({ trigger: "schedule" })
    } catch (e) {
      log("[scheduler] " + shortErr(e))
    }
  }

  // ---- HTTP ----
  function json(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store",
    })
    res.end(text)
  }

  const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  }

  function serveStatic(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "只支持 GET" })
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
    let decoded
    try {
      decoded = decodeURIComponent(rel)
    } catch {
      return json(res, 400, { error: "URL 编码不合法" })
    }
    if (decoded.startsWith("/") || decoded.includes("\\") || decoded.split("/").includes("..")) {
      return json(res, 403, { error: "路径不合法" })
    }
    const full = normalize(join(dashDir, decoded))
    if (full !== dashDir && !full.startsWith(dashDir + sep)) {
      return json(res, 403, { error: "路径不合法" })
    }
    if (!existsSync(full) || !statSync(full).isFile()) return json(res, 404, { error: "文件不存在" })
    const body = readFileSync(full)
    const ext = extname(full).toLowerCase()
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...(ext === ".html" ? { "Content-Security-Policy": HTML_CSP } : {}),
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    })
    res.end(req.method === "HEAD" ? undefined : body)
  }

  async function readBody(req, cap = 1024 * 1024) {
    const chunks = []
    let n = 0
    for await (const c of req) {
      n += c.length
      if (n > cap) throw new Error("请求体过大")
      chunks.push(c)
    }
    const text = Buffer.concat(chunks).toString("utf8").trim()
    if (!text) return {}
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== "object") return {}
    return parsed
  }

  function statePayload() {
    const loaded = loadAccounts(cfgDir)
    const accounts = loaded.accounts.map((a) => ({
      ...publicAccount(a),
      today: ledger[a.acctKey] || null,
      last: [...history].reverse().find((h) => h.acctKey === a.acctKey) || null,
    }))
    return {
      ok: true,
      name: PLUGIN_NAME,
      version: VERSION,
      port,
      host,
      now: nowIso(),
      beijingTime: beijingClock(now()),
      today: beijingDayKey(now()),
      settings,
      accounts,
      accountsError: loaded.ok ? null : loaded.error,
      running: Boolean(running),
      history: history.slice(-50).reverse(),
    }
  }

  async function handleApi(req, res, u) {
    const path = u.pathname
    if (path === "/api/hello") {
      return json(res, 200, { name: PLUGIN_NAME, version: VERSION, pid: process.pid, port })
    }
    if (path === "/api/state" && req.method === "GET") {
      return json(res, 200, statePayload())
    }
    if (path === "/api/settings" && req.method === "POST") {
      let body
      try {
        body = await readBody(req)
      } catch (e) {
        return json(res, 400, { error: `请求体不是合法 JSON：${shortErr(e)}` })
      }
      const next = { ...settings }
      if (typeof body.enabled === "boolean") next.enabled = body.enabled
      if (body.at !== undefined) {
        const at = normalizeAt(body.at)
        if (!at) return json(res, 400, { error: "at 必须是 HH:MM" })
        next.at = at
      }
      if (body.redeemThreshold !== undefined) {
        const n = Number(body.redeemThreshold)
        if (!Number.isFinite(n) || n < 1) return json(res, 400, { error: "redeemThreshold 必须是正整数" })
        next.redeemThreshold = Math.floor(n)
      }
      if (typeof body.autoRedeem === "boolean") next.autoRedeem = body.autoRedeem
      if (typeof body.autoClaimCampaigns === "boolean") next.autoClaimCampaigns = body.autoClaimCampaigns
      if (body.gapMs !== undefined) {
        const n = Number(body.gapMs)
        if (!Number.isFinite(n) || n < 200) return json(res, 400, { error: "gapMs 不能小于 200" })
        next.gapMs = Math.floor(n)
      }
      settings = normalizeSettings(next)
      saveSettings()
      return json(res, 200, { ok: true, settings })
    }
    if (path === "/api/run" && req.method === "POST") {
      if (running) return json(res, 409, { error: "已有签到批次在运行" })
      let body = {}
      try {
        body = await readBody(req)
      } catch (e) {
        return json(res, 400, { error: `请求体不是合法 JSON：${shortErr(e)}` })
      }
      const only = typeof body.acctKey === "string" && body.acctKey ? body.acctKey : null
      const p = runAll({ trigger: only ? "manual-one" : "manual", only })
      // 单账号等待完成返回结果；全部账号也直接等（几秒级）
      const result = await p
      if (!result.ok) return json(res, 500, { error: result.error })
      return json(res, 200, { ok: true, results: result.results, at: result.at })
    }
    if (path === "/api/history" && req.method === "GET") {
      return json(res, 200, { history: history.slice(-200).reverse() })
    }
    if (path === "/api/shutdown" && req.method === "POST") {
      json(res, 200, { ok: true })
      setTimeout(() => shutdown("收到 /api/shutdown"), 50)
      return
    }
    return json(res, 404, { error: "未知接口" })
  }

  async function handler(req, res) {
    try {
      const u = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`)
      if (u.pathname.startsWith("/api/")) return await handleApi(req, res, u)
      return serveStatic(req, res, u.pathname)
    } catch (e) {
      log("[http] " + shortErr(e))
      try {
        json(res, 500, { error: "守护进程内部错误" })
      } catch {}
    }
  }

  function shutdown(reason) {
    if (stopped) return whenStopped
    stopped = true
    log("[shutdown] " + reason)
    for (const t of timers) clearInterval(t)
    try {
      server?.close()
    } catch {}
    try {
      const info = readDaemonInfo(stateDir)
      if (info && info.pid === process.pid && existsSync(join(stateDir, "daemon.json"))) {
        writeJson(join(stateDir, "daemon.json"), { ...info, stoppedAt: nowIso() }, 0o600)
      }
    } catch {}
    whenStoppedResolve()
    return whenStopped
  }

  // ---- 拒双开 + 启动 ----
  const prev = readDaemonInfo(stateDir)
  if (prev && prev.pid !== process.pid && pidAlive(prev.pid)) {
    const alive = await probeDaemon(prev.port, prev.key, 1500, prev.host).catch(() => null)
    if (alive) {
      throw Object.assign(new Error(`已有守护进程在运行（pid ${prev.pid}，端口 ${prev.port}）`), {
        code: "AG_DAEMON_ALREADY_RUNNING",
      })
    }
  }

  server = http.createServer(handler)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(wantPort, host, resolve)
  })
  port = server.address().port

  const writeInfo = () => {
    writeDaemonInfo(stateDir, {
      pid: process.pid,
      port,
      host,
      key: process.env.AG_DAEMON_KEY || "",
      version: VERSION,
      startedAt: nowIso(),
    })
  }
  writeInfo()

  const heartbeat = setInterval(() => {
    if (stopped) return
    try {
      const cur = readDaemonInfo(stateDir)
      if (cur && cur.pid !== process.pid && pidAlive(cur.pid)) {
        // 另一个守护进程接管了 daemon.json：让位退出
        const other = cur
        if (other.pid && other.port) {
          shutdown("daemon.json 被另一守护进程接管")
          return
        }
      }
      writeInfo()
    } catch (e) {
      log("[heartbeat] " + shortErr(e))
    }
  }, 5000)
  timers.push(heartbeat)

  const sched = setInterval(() => {
    schedulerTick().catch(() => {})
  }, 30000)
  timers.push(sched)
  // 启动时立刻检查一次是否已过点（补跑当天）
  setTimeout(() => {
    schedulerTick().catch(() => {})
  }, 1500)

  // 插件被关闭 / 移除 / magpie 失联 的守卫
  let magpieFails = 0
  const guard = setInterval(async () => {
    if (stopped) return
    try {
      if (readControl(stateDir).desired === "off") return shutdown("control.json desired=off")
      const raw = readJson(join(cfgDir, "plugins.json"), null)
      if (raw && Array.isArray(raw.plugins)) {
        const mine = raw.plugins.filter((x) => String(x?.spec ?? "").includes(PLUGIN_NAME))
        if (mine.some((x) => x.off === true)) return shutdown("插件在 magpie 里已关闭")
        if (managed && !mine.length) return shutdown("插件已从 magpie 移除")
      }
      if (managed) {
        const addr = String(process.env.MAGPIE_ADDR || "").trim()
        const cands = []
        if (addr) {
          const i = addr.lastIndexOf(":")
          cands.push({ host: i > 0 ? addr.slice(0, i) : "127.0.0.1", port: Number(i > 0 ? addr.slice(i + 1) : addr) || 3425 })
        } else {
          cands.push({ host: "127.0.0.1", port: 3425 }, { host: "127.0.0.1", port: 3430 })
        }
        let ok = false
        for (const c of cands) {
          ok = await new Promise((resolve) => {
            const s = net.connect({ host: c.host, port: c.port })
            const done = (v) => {
              try {
                s.destroy()
              } catch {}
              resolve(v)
            }
            s.setTimeout(1500, () => done(false))
            s.once("connect", () => done(true))
            s.once("error", () => done(false))
          })
          if (ok) break
        }
        if (ok) magpieFails = 0
        else if (++magpieFails >= 4) return shutdown("连续探测不到 magpie，退出")
      }
    } catch (e) {
      log("[guard] " + shortErr(e))
    }
  }, 15000)
  timers.push(guard)

  return {
    host,
    port,
    version: VERSION,
    stateDir,
    cfgDir,
    whenStopped,
    stop: () => shutdown("stop()"),
    runAll,
    getSettings: () => settings,
    ticks: { schedulerTick },
  }
}

// ---- 作为脚本运行 ----
const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] ?? "").href
  } catch {
    return false
  }
})()

if (isMain) {
  const log = (...a) => console.log(new Date().toISOString(), ...a)
  startDaemon({ log })
    .then((h) => {
      log(`看板地址：http://${formatHttpHost(probeHostFor(h.host))}:${h.port}/`)
      const bye = (sig) => () => {
        log(`收到 ${sig}，退出`)
        h.stop()
        setTimeout(() => process.exit(0), 500)
      }
      process.on("SIGINT", bye("SIGINT"))
      process.on("SIGTERM", bye("SIGTERM"))
      process.on("uncaughtException", (e) => log("[uncaught] " + shortErr(e)))
      process.on("unhandledRejection", (e) => log("[unhandled] " + shortErr(e)))
      h.whenStopped.then(() => setTimeout(() => process.exit(0), 50))
    })
    .catch((e) => {
      log("启动失败：" + shortErr(e))
      process.exit(1)
    })
}
