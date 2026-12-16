// 守护进程生命周期辅助：配置目录定位、state 目录、control.json / daemon.json、
// 健康探测、ensureDaemon / shutdownDaemon。只用 node: 内置模块。

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const PLUGIN_NAME = "agentscope-tasks"
export const PACKAGE_NAME = "magpie-agentscope-tasks"
export const DEFAULT_PORT = 4391

// plugins.json 里本插件的 spec 可能是 github:owner/AgentScope-magpie-plugs、
// 本地路径 /tmp/AgentScope-magpie-plugs，或 npm 包名 magpie-agentscope-tasks——
// 统一按「spec 里含 agentscope-tasks 或 agentscope-magpie-plugs」识别（忽略大小写）。
export function isOurSpec(spec) {
  const s = String(spec ?? "").toLowerCase()
  return s.includes(PLUGIN_NAME) || s.includes("agentscope-magpie-plugs") || s.includes(PACKAGE_NAME)
}
const SPAWN_BUDGET_MS = 8000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true })
  } catch {}
}

function writeJsonAtomic(file, data, mode) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8")
  if (mode) {
    try {
      chmodSync(tmp, mode)
    } catch {}
  }
  renameSync(tmp, file)
}

function readTextSync(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

export function resolveCfgDir(env = process.env) {
  const explicit = typeof env.AG_CONFIG_DIR === "string" ? env.AG_CONFIG_DIR.trim() : ""
  if (explicit) return explicit
  const mg = typeof env.MAGPIE_CONFIG_DIR === "string" ? env.MAGPIE_CONFIG_DIR.trim() : ""
  if (mg) return mg
  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  if (xdg) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

export function stateDirFor(cfgDir) {
  return join(cfgDir, PLUGIN_NAME, "state")
}

// ---- control.json ---------------------------------------------------------

export function readControl(stateDir) {
  try {
    const raw = JSON.parse(readTextSync(join(stateDir, "control.json")) ?? "{}")
    return { ...raw, desired: raw.desired === "off" ? "off" : "on" }
  } catch {
    return { desired: "on" }
  }
}

export function writeControl(stateDir, desired, extra = {}) {
  writeJsonAtomic(join(stateDir, "control.json"), {
    ...extra,
    desired: desired === "off" ? "off" : "on",
    updatedAt: new Date().toISOString(),
  })
}

// ---- daemon.json ----------------------------------------------------------

export function readDaemonInfo(stateDir) {
  try {
    const raw = JSON.parse(readTextSync(join(stateDir, "daemon.json")) ?? "null")
    if (!raw || typeof raw !== "object") return null
    const port = Number(raw.port)
    if (!raw.pid || !Number.isFinite(port) || port <= 0) return null
    return {
      pid: Number(raw.pid),
      port,
      key: String(raw.key ?? ""),
      version: raw.version,
      startedAt: raw.startedAt,
      host: typeof raw.host === "string" && raw.host ? raw.host : "127.0.0.1",
    }
  } catch {
    return null
  }
}

export function writeDaemonInfo(stateDir, info) {
  writeJsonAtomic(join(stateDir, "daemon.json"), { ...info, writtenAt: new Date().toISOString() }, 0o600)
}

export function daemonKey() {
  return randomBytes(24).toString("base64url")
}

// ---- 进程与健康探测 -------------------------------------------------------

export function pidAlive(pid) {
  const p = Number(pid)
  if (!Number.isFinite(p) || p <= 0) return false
  try {
    process.kill(p, 0)
  } catch (e) {
    return e?.code === "EPERM"
  }
  if (process.platform !== "linux") return true
  try {
    const stat = readFileSync(`/proc/${p}/stat`, "utf8")
    const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0]
    return !(state === "Z" || state === "X" || state === "x")
  } catch (e) {
    if (e?.code === "ENOENT" && existsSync("/proc/self/stat")) return false
    return true
  }
}

export function probeHostFor(host) {
  const h = String(host ?? "").trim().replace(/^\[|\]$/g, "")
  if (!h || h === "0.0.0.0") return "127.0.0.1"
  if (h === "::") return "::1"
  return h
}

export function formatHttpHost(host) {
  const h = String(host ?? "").trim().replace(/^\[|\]$/g, "") || "127.0.0.1"
  return h.includes(":") ? `[${h}]` : h
}

export async function probeDaemon(port, key, timeoutMs = 1500, host = "127.0.0.1") {
  try {
    const res = await fetch(`http://${formatHttpHost(probeHostFor(host))}:${port}/api/hello`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: key ? { authorization: `Bearer ${key}` } : undefined,
    })
    if (!res.ok) return null
    const j = await res.json()
    return j && j.name === PLUGIN_NAME ? j : null
  } catch {
    return null
  }
}

export function interpreter() {
  const p = process.execPath
  if (typeof p === "string" && p.trim()) return p
  return process.platform === "win32" ? "node.exe" : "node"
}

function isPluginDisabledInConfig(cfgDir) {
  try {
    const raw = JSON.parse(readTextSync(join(cfgDir, "plugins.json")) ?? "null")
    if (!raw || !Array.isArray(raw.plugins)) return false
    return raw.plugins.some((x) => isOurSpec(x?.spec) && x?.off === true)
  } catch {
    return false
  }
}

// ensureDaemon({ cfgDir, pluginDir, log, budgetMs, addr, port, version })
export async function ensureDaemon({
  cfgDir,
  pluginDir,
  log = () => {},
  budgetMs = SPAWN_BUDGET_MS,
  addr = "",
  port = "",
  version = "",
} = {}) {
  if (!cfgDir) return { info: null, spawned: false, error: "无法定位 magpie 配置目录" }
  const stateDir = stateDirFor(cfgDir)
  ensureDir(stateDir)

  if (readControl(stateDir).desired === "off") {
    return { info: null, spawned: false, off: true }
  }
  if (isPluginDisabledInConfig(cfgDir)) return { info: null, spawned: false, off: true }

  const wantPort = Number(port) > 0 && Number(port) < 65536 ? Number(port) : DEFAULT_PORT

  const prev = readDaemonInfo(stateDir)
  if (prev && pidAlive(prev.pid)) {
    const hello = await probeDaemon(prev.port, prev.key, 1500, prev.host).catch(() => null)
    if (hello) return { info: prev, spawned: false }
  }

  const daemonPath = join(pluginDir, "daemon.mjs")
  if (!existsSync(daemonPath)) {
    return { info: null, spawned: false, error: `找不到守护进程脚本：${daemonPath}` }
  }

  const key = prev?.key || daemonKey()
  const env = {
    ...process.env,
    AG_CONFIG_DIR: cfgDir,
    AG_STATE_DIR: stateDir,
    AG_DAEMON_KEY: key,
    AG_DAEMON_PORT: String(wantPort),
    ...(addr ? { AG_DAEMON_ADDR: String(addr) } : {}),
    AG_MANAGED: "1",
  }
  let child
  try {
    child = spawn(interpreter(), [daemonPath], {
      detached: true,
      stdio: "ignore",
      env,
      cwd: pluginDir,
      windowsHide: true,
    })
  } catch (e) {
    return { info: null, spawned: false, error: `拉起守护进程失败：${e?.message ?? e}` }
  }
  let childExited = false
  child.once?.("exit", () => {
    childExited = true
  })
  child.unref?.()

  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    await sleep(400)
    const info = readDaemonInfo(stateDir)
    if (info && Number(info.pid) === Number(child.pid)) {
      const hello = await probeDaemon(info.port, info.key || key, 1500, info.host).catch(() => null)
      if (hello && (hello.pid == null || Number(hello.pid) === Number(child.pid))) {
        return { info, spawned: true }
      }
    }
    if (childExited || !pidAlive(child.pid)) break
  }
  const finalInfo = readDaemonInfo(stateDir)
  if (finalInfo && Number(finalInfo.pid) !== Number(child.pid) && pidAlive(finalInfo.pid)) {
    const hello = await probeDaemon(finalInfo.port, finalInfo.key || key, 1500, finalInfo.host).catch(() => null)
    if (hello) return { info: finalInfo, spawned: false }
  }
  return {
    info: finalInfo,
    spawned: true,
    error: "守护进程未能在时限内就绪（详情见 magpie 日志）",
  }
}

export async function shutdownDaemon(info, timeoutMs = 2500) {
  if (!info?.port) return false
  try {
    const res = await fetch(`http://${formatHttpHost(probeHostFor(info.host))}:${info.port}/api/shutdown`, {
      method: "POST",
      headers: info.key ? { authorization: `Bearer ${info.key}` } : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    return res.ok
  } catch {
    return false
  }
}
