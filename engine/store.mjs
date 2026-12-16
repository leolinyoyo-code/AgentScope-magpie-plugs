// plugin-auth.json 的原子回写：只改指定账号条目的 token 字段，其余字段与
// 兄弟条目（其它 provider / 其它账号）原样保留；写前做哈希复查，发现别的
// 写入者刚改过文件就重读重试一轮，仍冲突就放弃写（绝不覆盖别人刚轮换的凭据）。
//
// 这与 magpie-workbuddy-tasks/engine/store.mjs 的 saveAccountRefresh 同一套纪律。

import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { authFilePath } from "./accounts.mjs"

const TOKEN_FIELDS = ["access", "refresh", "expires"]

function sha256(text) {
  return createHash("sha256").update(text).digest("hex")
}

function readSnapshot(cfgDir) {
  const file = authFilePath(cfgDir)
  try {
    const text = readFileSync(file, "utf8")
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, error: "plugin-auth.json 顶层不是对象" }
    }
    return { ok: true, file, text, hash: sha256(text), data }
  } catch (e) {
    return { ok: false, file, error: String(e?.message ?? e) }
  }
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {}
  renameSync(tmp, file)
}

// saveAccountTokens(cfgDir, acctKey, patch) -> { ok, error? }
// patch 只接受 TOKEN_FIELDS 里的键；undefined 的键不碰旧值。
export function saveAccountTokens(cfgDir, acctKey, patch, { onConflict } = {}) {
  const clean = {}
  for (const k of TOKEN_FIELDS) {
    if (patch && patch[k] !== undefined) clean[k] = patch[k]
  }
  if (!Object.keys(clean).length) return { ok: true }

  for (let attempt = 1; attempt <= 2; attempt++) {
    const snap = readSnapshot(cfgDir)
    if (!snap.ok) return { ok: false, error: snap.error }
    const entry = snap.data[acctKey]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `plugin-auth.json 里找不到账号条目 ${acctKey}` }
    }
    const merged = { ...snap.data, [acctKey]: { ...entry, ...clean } }

    const verify = readSnapshot(cfgDir)
    if (verify.ok && verify.hash === snap.hash) {
      writeAtomic(snap.file, merged)
      return { ok: true }
    }
    if (typeof onConflict === "function") {
      onConflict({ attempt, file: snap.file, acctKey })
    }
  }
  return { ok: false, error: "plugin-auth.json 写前复查连续两轮不符（有别的写入者），已放弃回写" }
}

export function backupAuthFile(cfgDir, tag = "agentscope-tasks") {
  const file = authFilePath(cfgDir)
  if (!existsSync(file)) return null
  const safe = String(tag).replace(/[^A-Za-z0-9_-]/g, "") || "manual"
  const target = `${file}.bak-${safe}`
  copyFileSync(file, target)
  try {
    chmodSync(target, statSync(file).mode & 0o777)
  } catch {}
  return target
}
