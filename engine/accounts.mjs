// 账号读取：只读 magpie 的 plugin-auth.json，找 agentscope* 条目。
//
// 账号条目（由登录时写入）形如：
//   "agentscope":        { type, refresh, access, expires, accountId, uid, username, email, password }
//   "agentscope#33j515": { ... 同上 ... }
//
// 本模块绝不修改文件；回写 token 只走 store.mjs 的 saveAccountTokens（原子、带冲突复查）。

import { readFileSync } from "node:fs"
import { join } from "node:path"

export const PROVIDER_PREFIX = "agentscope"

export function isAgentscopeKey(key) {
  return key === PROVIDER_PREFIX || String(key).startsWith(`${PROVIDER_PREFIX}#`)
}

export function authFilePath(cfgDir) {
  return join(String(cfgDir || ""), "plugin-auth.json")
}

export function readAuthFile(cfgDir) {
  let text
  try {
    text = readFileSync(authFilePath(cfgDir), "utf8")
  } catch (e) {
    return { ok: false, missing: e?.code === "ENOENT", error: String(e?.message ?? e) }
  }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, error: "plugin-auth.json 顶层不是对象" }
    }
    return { ok: true, data }
  } catch (e) {
    return { ok: false, error: `plugin-auth.json 解析失败：${String(e?.message ?? e)}` }
  }
}

function str(v) {
  return typeof v === "string" ? v : ""
}

// loadAccounts(cfgDir) -> { ok, accounts, error? }
// 只读；坏条目跳过，一个坏账号不拖死整张表。
export function loadAccounts(cfgDir) {
  const res = readAuthFile(cfgDir)
  if (!res.ok) return { ok: false, accounts: [], error: res.error }
  const accounts = []
  for (const [key, entry] of Object.entries(res.data)) {
    if (!isAgentscopeKey(key)) continue
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    accounts.push(normalizeAccount(key, entry))
  }
  return { ok: true, accounts }
}

export function normalizeAccount(key, entry) {
  return {
    acctKey: key,
    accountId: str(entry.accountId) || str(entry.email) || str(entry.username) || str(entry.uid) || key,
    email: str(entry.email) || str(entry.accountId),
    username: str(entry.username),
    uid: str(entry.uid),
    access: str(entry.access),
    refresh: str(entry.refresh),
    expires: Number(entry.expires) || 0,
    password: str(entry.password),
    hasPassword: Boolean(str(entry.password)),
    type: str(entry.type) || "oauth",
  }
}

// 给 API / 页面用的脱敏投影（绝不带 token / 密码）
export function publicAccount(acct) {
  return {
    acctKey: acct.acctKey,
    accountId: acct.accountId,
    email: acct.email,
    username: acct.username,
    uid: acct.uid,
    hasPassword: acct.hasPassword,
    expiresAt: acct.expires || null,
    expired: !acct.expires || acct.expires <= Date.now(),
  }
}
