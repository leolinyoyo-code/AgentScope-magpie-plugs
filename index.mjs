// AgentScope 每日签到插件入口
//
// 设计参考 magpie-workbuddy-tasks：
//   - 不声明 provider / auth：不碰模型与对话链路，只复用 magpie 已登录的 agentscope 账号
//   - tool 钩子：MCP 工具（状态 / 立即签到 / 历史 / 改设置）
//   - 生命周期：插件被加载时 ensureDaemon() 拉起本地守护进程（每天北京时间定时签到）
//   - 页面：package.json 的 magpie.page 提供入口卡，看板在守护进程端口（默认 4391）

import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_PORT,
  ensureDaemon,
  probeDaemon,
  readDaemonInfo,
  resolveCfgDir,
  stateDirFor,
} from "./lifecycle.mjs"

const VERSION = "0.1.0"
const TOOL_PREFIX = "agentscope_tasks"

function hereDir() {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return "."
  }
}

const short = (e) => String(e?.message ?? e).slice(0, 180)

async function importPluginSdk(timeoutMs = 6000) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, why: "加载 @opencode-ai/plugin 超时" }), timeoutMs)
  })
  const load = Promise.resolve()
    .then(() => import("@opencode-ai/plugin"))
    .then((mod) => ({ ok: true, mod }))
    .catch((e) => ({ ok: false, why: `加载 @opencode-ai/plugin 失败：${short(e)}` }))
  try {
    return await Promise.race([load, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function makeClient(getInfo) {
  const call = async (method, path, body, timeoutMs = 60000, signal) => {
    const info = await getInfo()
    if (!info?.port) throw Object.assign(new Error("守护进程未运行"), { code: "AG_NO_DAEMON" })
    const host = info.host === "0.0.0.0" || info.host === "::" ? "127.0.0.1" : info.host || "127.0.0.1"
    const hh = String(host).includes(":") ? `[${host}]` : host
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) signals.push(signal)
    const res = await fetch(`http://${hh}:${info.port}${path}`, {
      method,
      headers: {
        ...(info.key ? { authorization: `Bearer ${info.key}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: typeof AbortSignal.any === "function" ? AbortSignal.any(signals) : signals[0],
    })
    let data = null
    try {
      data = await res.json()
    } catch {}
    return { status: res.status, ok: res.ok, data }
  }
  return { call }
}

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

export default async function AgentscopeTasksPlugin(input, options) {
  const cfgDir = input?.directory || input?.worktree || resolveCfgDir(process.env) || null
  const dir = hereDir()
  const stateDir = cfgDir ? stateDirFor(cfgDir) : null

  const log = (...a) => {
    try {
      input?.client?.app?.log?.({ body: { service: "agentscope-tasks", level: "info", message: a.join(" ") } })
    } catch {}
  }

  const portOpt = Number(options?.port) > 0 && Number(options?.port) < 65536 ? Number(options.port) : DEFAULT_PORT
  const listenAddress = typeof options?.listenAddress === "string" ? options.listenAddress.trim() : ""

  let ensuring = null
  let lastInfo = null
  const ensureOnce = (budgetMs) => {
    if (ensuring) return ensuring
    ensuring = ensureDaemon({
      cfgDir,
      pluginDir: dir,
      log,
      ...(budgetMs ? { budgetMs } : {}),
      addr: listenAddress,
      port: portOpt,
      version: VERSION,
    })
      .then((r) => {
        lastInfo = r?.info ?? null
        if (r?.error) log("守护进程：" + r.error)
        else if (r?.info) log(`守护进程就绪：${r.info.host}:${r.info.port}`)
        return r
      })
      .catch((e) => {
        lastInfo = null
        return { info: null, error: short(e) }
      })
      .finally(() => {
        ensuring = null
      })
    return ensuring
  }

  const boot = ensureOnce()
  let watchdog = null
  const scheduleWatchdog = () => {
    watchdog = setTimeout(() => {
      ensureOnce()
        .catch(() => {})
        .finally(scheduleWatchdog)
    }, 60000)
    watchdog.unref?.()
  }
  boot.then(() => scheduleWatchdog())
  process.once("exit", () => {
    if (watchdog) clearTimeout(watchdog)
  })

  const resolveInfo = async () => {
    await boot
    if (lastInfo && stateDir) {
      const disk = readDaemonInfo(stateDir)
      if (disk && disk.pid && disk.port) return disk
    }
    if (lastInfo) return lastInfo
    const r = await ensureOnce(3000)
    return r?.info ?? null
  }
  const client = makeClient(resolveInfo)

  let toolHook
  try {
    const sdkRes = await importPluginSdk()
    const sdk = sdkRes.mod
    if (!sdkRes.ok) log(sdkRes.why)
    const tool = sdk?.tool
    const schema = tool?.schema
    if (typeof tool === "function" && schema) {
      toolHook = {
        [`${TOOL_PREFIX}_status`]: tool({
          description: "查看 AgentScope 每日签到插件状态：已登录账号、今天是否已签到、余额、排程设置。",
          args: {},
          async execute() {
            try {
              const r = await client.call("GET", "/api/state", undefined, 10000)
              if (!r.ok) return `读取状态失败（HTTP ${r.status}）`
              return fmtState(r.data)
            } catch (e) {
              return `读取状态失败：${short(e)}`
            }
          },
        }),
        [`${TOOL_PREFIX}_run`]: tool({
          description: "立即对所有 AgentScope 账号跑一轮签到（登录触发 daily_login +1、领礼包、按阈值兑换 Credits）。",
          args: {
            acctKey: schema.string().optional().describe("只跑指定账号的 acctKey；不填 = 全部账号"),
          },
          async execute(args) {
            try {
              const body = args?.acctKey ? { acctKey: String(args.acctKey) } : {}
              const r = await client.call("POST", "/api/run", body, 55000)
              if (r.status === 409) return "已有签到批次在运行，稍后再试。"
              if (!r.ok) return `执行失败：${r.data?.error ?? `HTTP ${r.status}`}`
              return fmtResults(r.data)
            } catch (e) {
              return `执行失败：${short(e)}`
            }
          },
        }),
        [`${TOOL_PREFIX}_history`]: tool({
          description: "查看 AgentScope 每日签到的历史记录（最近若干条）。",
          args: {},
          async execute() {
            try {
              const r = await client.call("GET", "/api/history", undefined, 10000)
              if (!r.ok) return `读取失败（HTTP ${r.status}）`
              const rows = r.data?.history ?? []
              if (!rows.length) return "还没有签到记录。"
              return rows
                .slice(0, 15)
                .map((x) => `${x.at} ${x.accountId} ${x.outcome} ${x.message}`)
                .join("\n")
            } catch (e) {
              return `读取失败：${short(e)}`
            }
          },
        }),
        [`${TOOL_PREFIX}_settings`]: tool({
          description: "查看或修改 AgentScope 签到设置：enabled、at（北京时间 HH:MM）、redeemThreshold、autoRedeem、autoClaimCampaigns、gapMs。",
          args: {
            enabled: schema.boolean().optional().describe("是否开启每日定时签到"),
            at: schema.string().optional().describe("每天签到时间，北京时间 HH:MM"),
            redeemThreshold: schema.number().optional().describe("贡献值达到多少时自动兑换 Credits（默认 10）"),
            autoRedeem: schema.boolean().optional().describe("是否自动兑换贡献值"),
            autoClaimCampaigns: schema.boolean().optional().describe("是否自动领取活动礼包"),
          },
          async execute(args) {
            try {
              const body = {}
              for (const k of ["enabled", "at", "redeemThreshold", "autoRedeem", "autoClaimCampaigns"]) {
                if (args && args[k] !== undefined) body[k] = args[k]
              }
              const r = await client.call("POST", "/api/settings", body, 10000)
              if (!r.ok) return `设置失败：${r.data?.error ?? `HTTP ${r.status}`}`
              return `设置已更新：${JSON.stringify(r.data.settings)}`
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
  DEFAULT_PORT,
  ensureDaemon,
  probeDaemon,
  readDaemonInfo,
  stateDirFor,
  resolveCfgDir,
  makeClient,
  fmtState,
  fmtResults,
  hereDir,
}
