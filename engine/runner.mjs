// 单账号的「每日签到」执行器：登录 -> 核对 daily_login -> 领礼包 -> 兑换。
//
// 所有账号状态（token）通过注入的 saveTokens 回调回写 plugin-auth.json；
// 本模块不直接碰文件，方便单测。

import { ApiError, beijingDayKey } from "./api.mjs"

const REFRESH_LEAD_MS = 60 * 1000
const DEFAULT_REDEEM_THRESHOLD = 10

export function readRunnerOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {}
  const n = Number(o.redeemThreshold)
  return {
    redeemThreshold: Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_REDEEM_THRESHOLD,
    autoRedeem: o.autoRedeem !== false,
    autoClaimCampaigns: o.autoClaimCampaigns !== false,
  }
}

function expiresAt(now, expiresIn) {
  const secs = Number(expiresIn)
  return now + (Number.isFinite(secs) && secs > 0 ? secs : 7200) * 1000
}

function hasDailyLogin(items, dayKey) {
  return Array.isArray(items) && items.some((e) => e?.action === "daily_login" && e?.score_date === dayKey)
}

function errText(e, max = 240) {
  const t = String(e?.message ?? e ?? "").replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

// makeSession: 一个账号的 token 会话；过期先刷新，401 再刷新重试一次，并把
// 轮换后的 token 通过 saveTokens 写回。
export function makeSession({ acct, api, now = () => Date.now(), saveTokens }) {
  let cur = { ...acct }

  async function refreshNow() {
    if (!cur.refresh) {
      throw new ApiError("没有 refresh token，请重新登录该账号", { status: 401, signIn: "expired" })
    }
    const t = await api.refresh(cur.refresh)
    if (!t?.accessToken) throw new ApiError("刷新登录失败：响应缺少 accessToken")
    cur = {
      ...cur,
      access: t.accessToken,
      refresh: t.refreshToken || cur.refresh,
      expires: expiresAt(now(), t.expiresIn),
    }
    if (saveTokens) await saveTokens(cur)
    return cur.access
  }

  async function token() {
    if (cur.access && (!cur.expires || now() < cur.expires - REFRESH_LEAD_MS)) return cur.access
    return refreshNow()
  }

  async function call(fn) {
    const t = await token()
    try {
      return await fn(t)
    } catch (e) {
      if (e?.signIn === "expired" && cur.refresh) {
        const t2 = await refreshNow()
        return await fn(t2)
      }
      throw e
    }
  }

  return {
    call,
    refreshNow,
    get account() {
      return cur
    },
  }
}

// runCheckin(acct, deps) -> {
//   acctKey, accountId, dayKey, outcome: 'claimed'|'done'|'failed',
//   credit, message, before, after, claimedCampaigns, redeem: {amount, gained}
// }
export async function runCheckin(acct, { api, now = () => Date.now(), saveTokens, options = {} } = {}) {
  const opts = readRunnerOptions(options)
  const dayKey = beijingDayKey(now())
  const base = {
    acctKey: acct.acctKey,
    accountId: acct.accountId || acct.email || acct.username || acct.acctKey,
    dayKey,
    outcome: "failed",
    credit: 0,
    message: "",
    before: null,
    after: null,
    claimedCampaigns: [],
    redeem: null,
  }

  // 没有 token 但有账号密码：直接用密码登录拿新 token（不依赖旧 token）
  if (!acct.access && !acct.refresh && !acct.password) {
    return { ...base, message: "账号没有可用凭据（access / refresh / 密码都为空），请在 magpie 重新登录" }
  }

  const session = makeSession({ acct, api, now, saveTokens })

  try {
    // 1) 今天是否已有 daily_login 记录（没有 token 时跳过，直接走密码登录）
    const hasToken = Boolean(acct.access || acct.refresh)
    let hadToday = false
    if (hasToken) {
      try {
        const ev = await session.call((t) => api.contributionEvents(t))
        hadToday = hasDailyLogin(ev?.items, dayKey)
      } catch (e) {
        if (e?.signIn === "expired" && !acct.password) {
          return { ...base, message: `登录已失效：${errText(e)}` }
        }
        // 流水读不到 / token 失效但有密码：继续走登录
      }
    }

    // 2) 真正登录一次（平台在登录时记 daily_login +1）
    if (!hadToday) {
      const account = acct.email || acct.accountId
      const password = acct.password
      if (!password || !account) {
        return { ...base, message: "缺少账号密码，无法触发每日登录（请在 magpie 重新登录一次）" }
      }
      let t
      try {
        t = await api.login(account, password)
      } catch (e) {
        return { ...base, message: `登录失败：${errText(e)}` }
      }
      if (!t?.accessToken) return { ...base, message: "登录响应缺少 accessToken" }
      // 把新 token 写回（同时写回账号对象，后续调用用它）
      const next = {
        ...session.account,
        access: t.accessToken,
        refresh: t.refreshToken || session.account.refresh,
        expires: expiresAt(now(), t.expiresIn),
      }
      if (saveTokens) await saveTokens(next)
      // 让 session 用新 token：重建 session
      const session2 = makeSession({ acct: next, api, now, saveTokens })
      return await finish(session2, { ...base }, { dayKey, opts, account, password, api, now, saveTokens, hadToday: false })
    }

    return await finish(session, base, { dayKey, opts, account: acct.email || acct.accountId, password: acct.password, api, now, saveTokens, hadToday: true })
  } catch (e) {
    return { ...base, message: errText(e) || "签到失败" }
  }
}

async function finish(session, base, ctx) {
  const { dayKey, opts, api, now, saveTokens, hadToday } = ctx
  const out = { ...base }

  // 3) 登录后再核对一次 daily_login
  let nowHas = hadToday
  if (!hadToday) {
    try {
      const ev = await session.call((t) => api.contributionEvents(t))
      nowHas = hasDailyLogin(ev?.items, dayKey)
    } catch (e) {
      return { ...out, message: `已登录但核对贡献值流水失败：${errText(e)}` }
    }
    if (!nowHas) {
      return { ...out, message: "已登录，但未查到今日 daily_login +1 记录（平台可能延迟记账）" }
    }
  }

  // 4) 读 Credits 状态
  let credits
  try {
    credits = await session.call((t) => api.credits(t))
  } catch (e) {
    return { ...out, outcome: nowHas ? (hadToday ? "done" : "claimed") : "failed", credit: hadToday ? 0 : 1, message: `签到${hadToday ? "已完成" : "成功"}，但读取额度失败：${errText(e)}` }
  }
  out.before = {
    balance: Number(credits?.balance_credits ?? 0),
    redeemable: Number(credits?.redeemable_score ?? 0),
    lifetime: Number(credits?.lifetime_score ?? 0),
    dailyRemaining: Number(credits?.daily_redeem_remaining ?? 0),
  }

  // 5) 领取可领的活动礼包
  if (opts.autoClaimCampaigns) {
    try {
      const camp = await session.call((t) => api.campaigns(t))
      for (const it of Array.isArray(camp?.items) ? camp.items : []) {
        if (!it?.claimable || it?.claimed || !it?.code) continue
        try {
          await session.call((t) => api.claimCampaign(t, it.code))
          out.claimedCampaigns.push({ code: it.code, name: it.name || it.code, credits: Number(it.credits ?? 0) })
        } catch {
          // 单个礼包失败不影响整体
        }
      }
    } catch {
      // 礼包列表读不到不影响签到结果
    }
  }

  // 6) 贡献值达到阈值则自动兑换
  const redeemable = Number(credits?.redeemable_score ?? 0)
  const rMin = Number(credits?.redeem_min ?? DEFAULT_REDEEM_THRESHOLD) || DEFAULT_REDEEM_THRESHOLD
  const rMax = Number(credits?.redeem_max ?? 5000) || 5000
  const remaining = Number(credits?.daily_redeem_remaining ?? 0)
  const threshold = Math.max(opts.redeemThreshold, rMin)
  let redeemNote = ""

  if (!opts.autoRedeem) {
    redeemNote = `可兑换贡献值 ${redeemable}（自动兑换已关闭）`
  } else if (redeemable >= threshold) {
    const amount = Math.max(0, Math.min(redeemable, remaining, rMax))
    if (amount >= rMin) {
      try {
        await session.call((t) => api.redeem(t, amount))
        const after = await session.call((t) => api.credits(t))
        const balAfter = Number(after?.balance_credits ?? 0)
        out.redeem = { amount, gained: Math.round((balAfter - out.before.balance) * 10000) / 10000 }
        out.after = {
          balance: balAfter,
          redeemable: Number(after?.redeemable_score ?? 0),
          lifetime: Number(after?.lifetime_score ?? 0),
        }
        redeemNote = `已兑换 ${amount} 贡献值 → 余额 ${balAfter} Credits`
      } catch (e) {
        redeemNote = `兑换失败：${errText(e)}`
      }
    } else {
      redeemNote = `可兑换贡献值 ${redeemable}，但今日剩余额度 ${remaining} 不足（单次至少 ${rMin}）`
    }
  } else {
    redeemNote = `可兑换贡献值 ${redeemable}（达到 ${threshold} 自动兑换）`
  }

  const head = hadToday ? "今日已签到" : "已签到 +1 贡献值"
  const gifts = out.claimedCampaigns.length
    ? `；领取礼包：${out.claimedCampaigns.map((c) => `${c.name} +${c.credits}`).join("、")}`
    : ""
  out.outcome = hadToday ? "done" : "claimed"
  out.credit = hadToday ? 0 : 1
  out.message = `${head}${gifts}；${redeemNote}`
  if (!out.after) out.after = out.before
  return out
}
