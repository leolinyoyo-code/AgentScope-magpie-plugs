// The plugin itself: magpie hooks for AgentScope Platform (platform.agentscope.io).
//
// What it does:
//   - sign in with account (email) + password, one or many accounts
//   - daily check-in (auth.checkin): trigger the platform's daily login
//     (+1 contribution point), claim any claimable gift campaigns, and redeem
//     contribution points into Credits once the redeemable score reaches the
//     configured threshold (default 10, 10 贡献值 = 100 Credits)
//   - auth.refresh: renew the rotating refresh token before the access token
//     (about 2 hours) runs out
//   - auth.usage: show Credits balance and redeemable contribution points

import { ApiError, api } from "./api.mjs"

export const PROVIDER = "agentscope"
export const NAME = "AgentScope Platform"

const DEFAULT_EXPIRES_MS = 7200 * 1000
const REFRESH_LEAD_MS = 60 * 1000
const DEFAULT_REDEEM_THRESHOLD = 10

export function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

export function readOptions(raw) {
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

function errorText(e, max = 300) {
  const text = String(e?.message ?? e ?? "").replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function createPlugin(input = {}, options = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const now = deps.now ?? (() => Date.now())
  const client = input?.client
  const opts = readOptions(options)

  const saveAuth = async (auth) => {
    try {
      await client?.auth?.set?.({ path: { id: PROVIDER }, body: auth })
    } catch {
      // saving is best effort: a failed save must not turn a check-in into an error
    }
  }

  const withTokens = (auth, tokens) => ({
    ...auth,
    type: auth?.type || "oauth",
    access: tokens?.accessToken ?? "",
    refresh: tokens?.refreshToken ?? auth?.refresh ?? "",
    expires: expiresAt(now(), tokens?.expiresIn),
  })

  // session keeps one account's tokens fresh: refresh when expired, retry once
  // on a 401 and save the rotated pair back to the account.
  const makeSession = (initial) => {
    let auth = { ...(initial ?? {}) }

    const refreshNow = async () => {
      if (!auth.refresh) {
        throw new ApiError("没有可用的 refresh token，请重新登录", { status: 401, signIn: "expired" })
      }
      const t = await api.refresh(auth.refresh, { fetchImpl })
      if (!t?.accessToken) throw new ApiError("刷新登录失败：响应缺少 accessToken", { status: 0 })
      auth = withTokens(auth, t)
      await saveAuth(auth)
      return auth.access
    }

    const token = async () => {
      if (auth.access && (!auth.expires || now() < auth.expires - REFRESH_LEAD_MS)) return auth.access
      return refreshNow()
    }

    const call = async (fn) => {
      const t = await token()
      try {
        return await fn(t)
      } catch (e) {
        if (e?.signIn === "expired" && auth.refresh) {
          const t2 = await refreshNow()
          return await fn(t2)
        }
        throw e
      }
    }

    return {
      call,
      refreshNow,
      save: () => saveAuth(auth),
      get auth() {
        return auth
      },
      set auth(v) {
        auth = { ...v }
      },
    }
  }

  const hasDailyLogin = (items, today) =>
    Array.isArray(items) && items.some((e) => e?.action === "daily_login" && e?.score_date === today)

  return {
    async config(cfg) {
      if (!cfg.provider || typeof cfg.provider !== "object") cfg.provider = {}
      const was =
        cfg.provider[PROVIDER] && typeof cfg.provider[PROVIDER] === "object" ? cfg.provider[PROVIDER] : {}
      cfg.provider[PROVIDER] = {
        ...was,
        name: typeof was.name === "string" && was.name ? was.name : NAME,
      }
    },

    auth: {
      provider: PROVIDER,
      refreshLead: REFRESH_LEAD_MS,

      methods: [
        {
          type: "api",
          keyless: true,
          label: "AgentScope 账号密码登录",
          labels: {
            en: "AgentScope account (email + password)",
            zh: "AgentScope 账号密码登录",
          },
          prompts: [
            {
              type: "text",
              key: "account",
              message: "AgentScope 账号（邮箱）",
              placeholder: "you@example.com",
              validate: (v) => (String(v ?? "").trim() ? undefined : "请输入账号"),
            },
            {
              type: "password",
              key: "password",
              message: "密码",
              validate: (v) => (String(v ?? "") ? undefined : "请输入密码"),
            },
          ],
          async authorize(inputs) {
            const account = String(inputs?.account ?? "").trim()
            const password = String(inputs?.password ?? "")
            if (!account || !password) return { type: "failed", error: "请输入账号和密码" }
            try {
              const t = await api.login(account, password, { fetchImpl })
              if (!t?.accessToken) return { type: "failed", error: "登录响应里没有 accessToken" }
              let info = null
              try {
                info = await api.userinfo(t.accessToken, { fetchImpl })
              } catch {
                info = null
              }
              return {
                type: "success",
                access: t.accessToken,
                refresh: t.refreshToken ?? "",
                expires: expiresAt(now(), t.expiresIn),
                accountId: account,
                uid: info?.id ?? "",
                username: info?.username ?? "",
                email: account,
                // kept so the daily check-in can perform a real password login
                // (the platform records `daily_login` on sign-in)
                password,
              }
            } catch (e) {
              return { type: "failed", error: errorText(e, 400) || "登录失败" }
            }
          },
        },
      ],

      async refresh(auth) {
        if (!auth?.refresh) return undefined
        try {
          const t = await api.refresh(auth.refresh, { fetchImpl })
          if (!t?.accessToken) return undefined
          return {
            access: t.accessToken,
            refresh: t.refreshToken ?? auth.refresh,
            expires: expiresAt(now(), t.expiresIn),
          }
        } catch (e) {
          if (e?.signIn === "expired") {
            throw Object.assign(new Error(`AgentScope 登录已失效：${errorText(e)}`), { signIn: "expired" })
          }
          throw e
        }
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        if (!auth || (!auth.access && !auth.refresh)) {
          return { outcome: "failed", message: "尚未登录 AgentScope 账号" }
        }

        const session = makeSession(auth)
        const today = beijingDate(now())

        try {
          // 1) is today's daily login already recorded?
          let hadToday = false
          try {
            const ev = await session.call((t) => api.contributionEvents(t, {}, { fetchImpl }))
            hadToday = hasDailyLogin(ev?.items, today)
          } catch {
            hadToday = false
          }

          // 2) trigger the daily login (a real sign-in, when we hold the password)
          if (!hadToday) {
            if (session.auth.password && (session.auth.accountId || session.auth.email)) {
              const t = await api.login(
                session.auth.accountId || session.auth.email,
                session.auth.password,
                { fetchImpl }
              )
              if (!t?.accessToken) {
                return { outcome: "failed", message: "登录响应里没有 accessToken" }
              }
              session.auth = withTokens(session.auth, t)
              await session.save()
            } else {
              // no stored password: touching an authenticated endpoint is the best we can do
              try {
                await session.call((t) => api.credits(t, { fetchImpl }))
              } catch {
                // ignored: the re-check below decides
              }
            }

            let hasNow = false
            try {
              const ev = await session.call((t) => api.contributionEvents(t, {}, { fetchImpl }))
              hasNow = hasDailyLogin(ev?.items, today)
            } catch (e) {
              return { outcome: "failed", message: `已登录，但核对贡献值记录失败：${errorText(e)}` }
            }
            if (!hasNow) {
              return { outcome: "failed", message: "已登录，但未查到今日 daily_login +1 记录，稍后重试" }
            }
          }

          // 3) claim claimable gift campaigns
          const claimed = []
          if (opts.autoClaimCampaigns) {
            try {
              const camp = await session.call((t) => api.campaigns(t, { fetchImpl }))
              for (const it of Array.isArray(camp?.items) ? camp.items : []) {
                if (!it?.claimable || it?.claimed || !it?.code) continue
                try {
                  await session.call((t) => api.claimCampaign(t, it.code, { fetchImpl }))
                  claimed.push(`${it.name || it.code} +${it.credits ?? "?"} Credits`)
                } catch {
                  // a campaign that fails to claim is not worth failing the check-in
                }
              }
            } catch {
              // reading campaigns is optional
            }
          }

          // 4) redeem contribution points into Credits once the threshold is reached
          let redeemNote = ""
          try {
            const c = await session.call((t) => api.credits(t, { fetchImpl }))
            const redeemable = Number(c?.redeemable_score ?? 0)
            const rMin = Number(c?.redeem_min ?? DEFAULT_REDEEM_THRESHOLD) || DEFAULT_REDEEM_THRESHOLD
            const rMax = Number(c?.redeem_max ?? 5000) || 5000
            const remaining = Number(c?.daily_redeem_remaining ?? 0)
            const threshold = Math.max(opts.redeemThreshold, rMin)

            if (!opts.autoRedeem) {
              redeemNote = `；可兑换贡献值 ${redeemable}（自动兑换已关闭）`
            } else if (redeemable >= threshold) {
              const amount = Math.max(0, Math.min(redeemable, remaining, rMax))
              if (amount >= rMin) {
                await session.call((t) => api.redeem(t, amount, { fetchImpl }))
                const after = await session.call((t) => api.credits(t, { fetchImpl }))
                const bal = after?.balance_credits
                redeemNote = `；已兑换 ${amount} 贡献值 → 余额 ${bal ?? "?"} Credits`
              } else {
                redeemNote = `；可兑换贡献值 ${redeemable}，但今日剩余额度 ${remaining} 不足（单次至少 ${rMin}）`
              }
            } else {
              redeemNote = `；可兑换贡献值 ${redeemable}（达到 ${threshold} 自动兑换）`
            }
          } catch (e) {
            redeemNote = `；兑换检查失败：${errorText(e)}`
          }

          const head = hadToday ? "今日已签到" : "已签到 +1 贡献值"
          const gift = claimed.length ? `；礼包：${claimed.join("、")}` : ""
          const message = `${head}${gift}${redeemNote}`
          return hadToday ? { outcome: "done", message } : { outcome: "claimed", credit: 1, message }
        } catch (e) {
          return {
            outcome: "failed",
            message: errorText(e) || "签到失败",
            ...(e?.signIn === "expired" ? { signIn: "expired" } : {}),
          }
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth || (!auth.access && !auth.refresh)) {
          return { error: "尚未登录 AgentScope 账号", windows: [], signIn: "expired" }
        }
        try {
          const session = makeSession(auth)
          const c = await session.call((t) => api.credits(t, { fetchImpl }))
          const balance = Number(c?.balance_credits ?? 0)
          const redeemable = Number(c?.redeemable_score ?? 0)
          const lifetime = Number(c?.lifetime_score ?? 0)
          return {
            user: auth.accountId || auth.email || auth.username || "",
            balance: `${balance} Credits`,
            windows: [
              {
                name: "Credits 余额",
                unit: "Credits",
                balance,
                balanceText: String(balance),
                display: `${balance} Credits`,
              },
              {
                name: "可兑换贡献值",
                unit: "贡献值",
                balance: redeemable,
                balanceText: String(redeemable),
                display: `${redeemable} 贡献值（累计 ${lifetime}）`,
              },
            ],
          }
        } catch (e) {
          return {
            error: errorText(e) || "额度查询失败",
            windows: [],
            signIn: e?.signIn === "expired" ? "expired" : "kept",
          }
        }
      },
    },
  }
}
