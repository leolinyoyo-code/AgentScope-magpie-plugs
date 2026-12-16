// 本插件的状态目录与「页面状态发布」。
//
// 页面（magpie 插件页）跑在沙盒 iframe 里（CSP connect-src 'none'，不能 fetch），
// 但可以加载自己目录里的脚本。所以宿主把最新状态写成 page/state.js
// （window.__AGENTSCOPE_TASKS_STATE__ = {...}），页面用 <script src> 读它。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const PLUGIN_DIR_NAME = "agentscope-tasks"
export const PACKAGE_NAME = "magpie-agentscope-tasks"

export function isOurSpec(spec) {
  const s = String(spec ?? "").toLowerCase()
  return s.includes(PLUGIN_DIR_NAME) || s.includes("agentscope-magpie-plugs") || s.includes(PACKAGE_NAME)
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
  return join(String(cfgDir || ""), PLUGIN_DIR_NAME, "state")
}

export function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true })
  } catch {}
}

export function readJsonFile(file, fallback) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"))
    return raw ?? fallback
  } catch {
    return fallback
  }
}

export function writeJsonFile(file, data, mode) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8")
  if (mode) {
    try {
      chmodSync(tmp, mode)
    } catch {}
  }
  renameSync(tmp, file)
}

// 读 plugins.json 里本插件条目的 options（页面通过 magpie.options.set 写进去的
// 「命令」也在这里）。文件不存在/解析失败时返回 null。
export function readPluginOptions(cfgDir) {
  try {
    const raw = JSON.parse(readFileSync(join(String(cfgDir), "plugins.json"), "utf8"))
    if (!raw || !Array.isArray(raw.plugins)) return null
    const mine = raw.plugins.find((x) => x && isOurSpec(x.spec))
    if (!mine) return null
    return mine.options && typeof mine.options === "object" && !Array.isArray(mine.options)
      ? mine.options
      : null
  } catch {
    return null
  }
}

// 把状态写成 page/state.js（原子写）。写失败（比如只读目录）返回 false，不抛。
export function publishPageState(pluginDir, payload) {
  try {
    const file = join(pluginDir, "page", "state.js")
    const text = `window.__AGENTSCOPE_TASKS_STATE__ = ${JSON.stringify(payload)};\n`
    const prev = existsSync(file) ? readFileSync(file, "utf8") : ""
    if (prev === text) return true
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, text, "utf8")
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}
