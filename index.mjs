// AgentScope 每日签到插件入口（不声明 provider，不起 HTTP 服务）
//
// 结构：
//   - 插件宿主（magpie 的 Bun 进程）里跑一个 2 秒的轻量轮询（timer.unref，不阻塞 CLI）：
//       1) 每隔一会儿看是否到了北京时间 settings.at，到了且今天没跑过 → 对每个账号签到
//       2) 读 plugins.json 里本插件的选项，看页面是否写入了「命令」（options.cmd）
//   - tools（MCP）：status / run / history / settings，直接调本进程里的函数，不走网络
//   - 页面（page/index.html）：沙盒 iframe 不能 fetch，所以读宿主写出的 page/state.js
//     （window.__AGENTSCOPE_TASKS_STATE__），按钮通过 magpie.options.set 写 cmd 回来
//
// 账号来自 plugin-auth.json 的 agentscope* 条目（只读），回写 token 走 store 的
// 原子写 + 写前复查。

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { createApi, beijingDayKey, beijingClock } from "./engine/api.mjs"
import { loadAccounts } from "./engine/accounts.mjs"
import { saveAccountTokens } from "./engine/store.mjs"
import { runCheckin } from "./engine/runner.mjs"
import { normalizeSettings, isDue } from "./engine/schedule.mjs"
import {
  PACKAGE_NAME,
  PLUGIN_DIR_NAME,
  isOurSpec,
  publishPageState,
  readJsonFile,
  readPluginOptions,
  resolveCfgDir,
  stateDirFor,
  writeJsonFile,
} from "./engine/state.mjs"

const VERSION = "0.2.0"
const TOOL_PREFIX = "agentscope_tasks"
const TICK_MS = 2000

function hereDir() {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return "."
  }
}

const short = (e) => String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 200)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fmtState(s) {
  const lines = []
  const accts = s.accounts ?? []
  lines.push(`AgentScope 账号：${accts.length} 个`)
  for (const a of accts) {
    const t = a.today
    const st = !t
      ? "今天还没跑"
      : t.outcome === "claimed"
        ? `今天已签到（+${t.credit ?? 1} 贡献值）`
        : t.outcome === "done"
          ? "今天已签过"
          : `今天失败：${t.message || "?"}`
    const bal = t?.balance != null ? `，余额 ${t.balance} Credits` : ""
    lines.push(`  · ${a.accountId}（${a.acctKey}）：${st}${bal}`)
  }
  const st = s.settings ?? {}
  lines.push(
    `排程：${st.enabled ? "开启" : "关闭"}，每天 ${st.at}（北京）` +
      `，兑换阈值 ${st.redeemThreshold} 贡献值，自动兑换 ${st.autoRedeem ? "开" : "关"}`
  )
  if (s.running) lines.push("当前有一轮签到正在运行")
  return lines.join("\n")
}

function fmtResults(r) {
  const rows = r?.results ?? []
  if (!rows.length) return "没有可签到的账号（plugin-auth.json 里没找到 agentscope* 条目）"
  const lines = [`本次签到完成（${rows.length} 个账号）：`]
  for (const x of rows) {
    const mark = x.outcome === "claimed" ? "✓" : x.outcome === "done" ? "·" : "✗"
    lines.push(`  ${mark} ${x.accountId}：${x.message}`)
  }
  return lines.join("\n")
}

// ---- 运行时（每个插件宿主进程一份；用 globalThis 防止同一进程里重复起 timer）----

const RUNTIME_KEY = Symbol.for("magpie.agentscope-tasks.runtime")

function getRuntime({ cfgDir, pluginDir, api, log }) {
  const existing = globalThis[RUNTIME_KEY]
  if (existing && existing.cfgDir === cfgDir) return existing

  const stateDir = stateDirFor(cfgDir)
  const settingsFile = join(stateDir, "settings.json")
  const historyFile = join(stateDir, "history.json")
  const ledgerFile = join(stateDir, "ledger.json")
  const cmdFile = join(stateDir, "cmd.json")

  let settings = normalizeSettings(readJsonFile(settingsFile, {}))
  let history = readJsonFile(historyFile, [])
  if (!Array.isArray(history)) history = []
  let ledger = readJsonFile(ledgerFile, {})
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) ledger = {}
  let lastScheduledDay = null
  let running = null
  let stopped = false

  const saveSettings = () => writeJsonFile(settingsFile, settings)
  const saveHistory = () => writeJsonFile(historyFile, history.slice(-500))
  const saveLedger = () => writeJsonFile(ledgerFile, ledger)

  const saveTokensFor = (acctKey) => async (acct) => {
    const res = saveAccountTokens(cfgDir, acctKey, {
      access: acct.access,
      refresh: acct.refresh,
      expires: acct.expires,
    })
    if (!res.ok) log(`[store] 回写 ${acctKey} token 失败：${res.error}`)
  }

  function snapshot() {
    const loaded = loadAccounts(cfgDir)
    const accounts = loaded.accounts.map((a) => ({
      acctKey: a.acctKey,
      accountId: a.accountId,
      email: a.email,
      username: a.username,
      uid: a.uid,
      hasPassword: a.hasPassword,
      today: ledger[a.acctKey] || null,
      last: [...history].reverse().find((h) => h.acctKey === a.acctKey) || null,
    }))
    return {
      ok: true,
      name: PLUGIN_DIR_NAME,
      version: VERSION,
      updatedAt: new Date().toISOString(),
      beijingTime: beijingClock(),
      today: beijingDayKey(),
      settings,
      accounts,
      accountsError: loaded.ok ? null : loaded.error,
      running: Boolean(running),
      history: history.slice(-30).reverse(),
    }
  }

  function publish() {
    publishPageState(pluginDir, snapshot())
  }

  async function runAll({ trigger = "manual", only = null } = {}) {
    if (running) return running
    const p = (async () => {
      const loaded = loadAccounts(cfgDir)
      if (!loaded.ok) return { ok: false, error: loaded.error, results: [] }
      const accounts = only ? loaded.accounts.filter((a) => a.acctKey === only) : loaded.accounts
      const results = []
      for (let i = 0; i < accounts.length; i++) {
        const acct = accounts[i]
        if (i > 0 && settings.gapMs > 0) await sleep(settings.gapMs)
        let r
        try {
          r = await runCheckin(acct, {
            api,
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
            dayKey: beijingDayKey(),
            outcome: "failed",
            credit: 0,
            message: short(e),
          }
        }
        results.push(r)
        history.push({ ...r, at: new Date().toISOString(), trigger })
        if (r.outcome === "claimed" || r.outcome === "done") {
          ledger[r.acctKey] = {
            dayKey: r.dayKey,
            outcome: r.outcome,
            credit: r.credit || 0,
            balance: r.after?.balance ?? r.before?.balance ?? null,
            redeemable: r.after?.redeemable ?? r.before?.redeemable ?? null,
            message: r.message,
            at: new Date().toISOString(),
          }
        } else {
          ledger[r.acctKey] = {
            ...(ledger[r.acctKey] || {}),
            dayKey: r.dayKey,
            outcome: "failed",
            message: r.message,
            at: new Date().toISOString(),
          }
        }
        log(`[checkin] ${acct.acctKey} ${r.outcome}：${r.message}`)
      }
      saveHistory()
      saveLedger()
      publish()
      return { ok: true, results, at: new Date().toISOString(), trigger }
    })()
    running = p.finally(() => {
      running = null
      publish()
    })
    publish()
    return running
  }

  function applySettings(patch) {
    settings = normalizeSettings({ ...settings, ...(patch || {}) })
    saveSettings()
    publish()
    return settings
  }

  function handleCmd(options) {
    const cmd = options && typeof options === "object" ? options.cmd : null
    if (!cmd || typeof cmd !== "object" || !cmd.id) return
    const last = readJsonFile(cmdFile, {})
    if (last && last.id === cmd.id) return
    writeJsonFile(cmdFile, { id: cmd.id, action: cmd.action || "", at: new Date().toISOString() })
    log(`[cmd] ${cmd.id} ${cmd.action || ""}`)
    if (cmd.action === "run") {
      runAll({ trigger: "page", only: typeof cmd.acctKey === "string" ? cmd.acctKey : null }).catch((e) =>
        log("[cmd] run failed: " + short(e))
      )
    } else if (cmd.action === "settings" && cmd.settings && typeof cmd.settings === "object") {
      applySettings(cmd.settings)
    }
  }

  function tick() {
    if (stopped) return
    try {
      // 页面写入的命令（plugins.json 的 options.cmd）
      try {
        const opts = readPluginOptions(cfgDir)
        if (opts) handleCmd(opts)
      } catch {}

      // 定时签到：当天是否成功跑过（看 ledger）或内存里记过
      const today = beijingDayKey()
      const doneToday = Object.values(ledger).some((e) => e && e.dayKey === today && e.outcome !== "failed")
      if (lastScheduledDay !== today && !doneToday && isDue(settings, Date.now(), lastScheduledDay)) {
        lastScheduledDay = today
        log(`[scheduler] 到达 ${settings.at}（北京），开始每日签到`)
        runAll({ trigger: "schedule" }).catch((e) => log("[scheduler] " + short(e)))
      } else if (doneToday && lastScheduledDay !== today) {
        lastScheduledDay = today
      }
    } catch (e) {
      log("[tick] " + short(e))
    }
    // 每次 tick 都尝试发布（publishPageState 内容不变时不写盘），让页面上的时间/状态保持新鲜
    try {
      publish()
    } catch {}
  }

  const runtime = {
    cfgDir,
    pluginDir,
    stateDir,
    settingsFile,
    historyFile,
    ledgerFile,
    cmdFile,
    runAll,
    applySettings,
    snapshot,
    publish,
    tick,
    get settings() {
      return settings
    },
    get history() {
      return history
    },
    get stopped() {
      return stopped
    },
    stop() {
      stopped = true
      clearInterval(timer)
    },
    _setSettingsForTest(v) {
      settings = normalizeSettings(v)
    },
  }

  const timer = setInterval(tick, TICK_MS)
  timer.unref?.()
  runtime.timer = timer

  // 首轮：发布一次状态，并检查是否需要补跑或处理残留命令
  publish()
  setTimeout(tick, 50).unref?.()

  globalThis[RUNTIME_KEY] = runtime
  return runtime
}

// ---- 插件函数 ----------------------------------------------------------------

export default async function AgentscopeTasksPlugin(input, options) {
  const cfgDir = input?.directory || input?.worktree || resolveCfgDir(process.env) || null
  const log = (...a) => {
    try {
      input?.client?.app?.log?.({ body: { service: "agentscope-tasks", level: "info", message: a.join(" ") } })
    } catch {}
  }
  if (!cfgDir) {
    log("无法定位 magpie 配置目录，签到插件未启用")
    return {}
  }

  const pluginDir = hereDir()
  const api = createApi()
  const runtime = getRuntime({ cfgDir, pluginDir, api, log })

  // 首次用这次加载拿到的 options 也处理一遍命令（万一 tick 还没跑到）
  try {
    const cmd = options && typeof options === "object" ? options.cmd : null
    if (cmd && typeof cmd === "object" && cmd.id) {
      const last = readJsonFile(runtime.cmdFile, {})
      if (!last || last.id !== cmd.id) {
        writeJsonFile(runtime.cmdFile, { id: cmd.id, action: cmd.action || "", at: new Date().toISOString() })
        if (cmd.action === "run") runtime.runAll({ trigger: "page", only: cmd.acctKey || null }).catch(() => {})
        else if (cmd.action === "settings" && cmd.settings) runtime.applySettings(cmd.settings)
      }
    }
  } catch {}

  let toolHook
  try {
    const sdk = await import("@opencode-ai/plugin").catch(() => null)
    const tool = sdk?.tool
    const schema = tool?.schema
    if (typeof tool === "function" && schema) {
      toolHook = {
        [`${TOOL_PREFIX}_status`]: tool({
          description: "查看 AgentScope 每日签到插件状态：已登录账号、今天是否已签到、余额、排程设置。",
          args: {},
          async execute() {
            return fmtState(runtime.snapshot())
          },
        }),
        [`${TOOL_PREFIX}_run`]: tool({
          description: "立即对所有 AgentScope 账号跑一轮签到（登录触发 daily_login +1、领礼包、按阈值兑换 Credits）。",
          args: {
            acctKey: schema.string().optional().describe("只跑指定账号的 acctKey；不填 = 全部账号"),
          },
          async execute(args) {
            try {
              const r = await runtime.runAll({
                trigger: "tool",
                only: args?.acctKey ? String(args.acctKey) : null,
              })
              if (!r.ok) return `执行失败：${r.error}`
              return fmtResults(r)
            } catch (e) {
              return `执行失败：${short(e)}`
            }
          },
        }),
        [`${TOOL_PREFIX}_history`]: tool({
          description: "查看 AgentScope 每日签到的历史记录（最近若干条）。",
          args: {},
          async execute() {
            const rows = runtime.history
            if (!rows.length) return "还没有签到记录。"
            return rows
              .slice(-15)
              .reverse()
              .map((x) => `${x.at} ${x.accountId} ${x.outcome} ${x.message}`)
              .join("\n")
          },
        }),
        [`${TOOL_PREFIX}_settings`]: tool({
          description:
            "查看或修改 AgentScope 签到设置：enabled、at（北京时间 HH:MM）、redeemThreshold、autoRedeem、autoClaimCampaigns、gapMs。",
          args: {
            enabled: schema.boolean().optional().describe("是否开启每日定时签到"),
            at: schema.string().optional().describe("每天签到时间，北京时间 HH:MM"),
            redeemThreshold: schema.number().optional().describe("贡献值达到多少时自动兑换 Credits（默认 10）"),
            autoRedeem: schema.boolean().optional().describe("是否自动兑换贡献值"),
            autoClaimCampaigns: schema.boolean().optional().describe("是否自动领取活动礼包"),
          },
          async execute(args) {
            try {
              const patch = {}
              for (const k of ["enabled", "at", "redeemThreshold", "autoRedeem", "autoClaimCampaigns"]) {
                if (args && args[k] !== undefined) patch[k] = args[k]
              }
              if (Object.keys(patch).length) runtime.applySettings(patch)
              return `当前设置：${JSON.stringify(runtime.settings)}`
            } catch (e) {
              return `设置失败：${short(e)}`
            }
          },
        }),
      }
    } else {
      log("未找到 @opencode-ai/plugin 的 tool 导出，工具未注册")
    }
  } catch (e) {
    log(`注册工具失败：${short(e)}`)
  }

  const hooks = {}
  if (toolHook) hooks.tool = toolHook
  return hooks
}

export const _internal = {
  VERSION,
  TOOL_PREFIX,
  fmtState,
  fmtResults,
  hereDir,
  isOurSpec,
  resolveCfgDir,
  stateDirFor,
  readPluginOptions,
  publishPageState,
  normalizeSettings,
  isDue,
  PACKAGE_NAME,
  PLUGIN_DIR_NAME,
  RUNTIME_KEY,
}
