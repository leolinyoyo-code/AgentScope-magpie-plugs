import test from "node:test"
import assert from "node:assert/strict"

import AgentscopePlugin, { testables } from "../index.mjs"

const { beijingDate, readOptions, createPlugin } = testables

const NOW = Date.UTC(2026, 11, 16, 9, 0, 0) // 2026-12-16 17:00 Beijing
const TODAY = "2026-12-16"

function makeFetch(routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const key = `${init.method ?? "GET"} ${u.pathname}${u.search}`
    calls.push({ key, url: String(url), init })
    for (const [pattern, handler] of routes) {
      if (typeof pattern === "string" ? key.startsWith(pattern) : pattern.test(key)) {
        const out = typeof handler === "function" ? await handler({ url: u, init, calls }) : handler
        const status = out?.status ?? 200
        const body = out?.body ?? out
        return new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        })
      }
    }
    throw new Error(`unexpected request: ${key}`)
  }
  return { fetchImpl, calls }
}

const ok = (data) => ({ status: 200, body: { data, meta: {}, request_id: "t" } })
const fail = (status, code, message) => ({
  status,
  body: { error: { code, message, retryable: false, type: "AUTH" }, request_id: "t" },
})

function baseAuth(over = {}) {
  return {
    type: "oauth",
    access: "access-1",
    refresh: "refresh-1",
    expires: NOW + 3600_000,
    accountId: "codeyoyo@sohu.com",
    email: "codeyoyo@sohu.com",
    password: "secret",
    ...over,
  }
}

function creditsBody(over = {}) {
  return {
    lifetime_score: 26,
    redeemable_score: 0,
    balance_credits: 1260,
    redeem_min: 10,
    redeem_max: 5000,
    daily_redeemed_score: 0,
    daily_redeem_remaining: 5000,
    ...over,
  }
}

function eventsBody(hasToday, extra = []) {
  const items = [...extra]
  if (hasToday) {
    items.push({ action: "daily_login", points: 1, score_date: TODAY })
  }
  return { items }
}

function hooksWith({ auth = baseAuth(), routes = [], options = {}, client } = {}) {
  const { fetchImpl, calls } = makeFetch(routes)
  const saved = []
  const hooks = createPlugin(
    {
      client: {
        auth: {
          set: async (arg) => {
            saved.push(arg)
          },
        },
      },
      ...(client ?? {}),
    },
    options,
    { fetchImpl, now: () => NOW }
  )
  const getAuth = async () => auth
  return { hooks, calls, saved, getAuth }
}

test("beijingDate follows UTC+8", () => {
  assert.equal(beijingDate(Date.UTC(2026, 11, 16, 15, 59, 59)), "2026-12-16")
  assert.equal(beijingDate(Date.UTC(2026, 11, 16, 16, 0, 0)), "2026-12-17")
})

test("readOptions defaults and overrides", () => {
  assert.deepEqual(readOptions(undefined), {
    redeemThreshold: 10,
    autoRedeem: true,
    autoClaimCampaigns: true,
  })
  assert.deepEqual(readOptions({ redeemThreshold: 25, autoRedeem: false, autoClaimCampaigns: false }), {
    redeemThreshold: 25,
    autoRedeem: false,
    autoClaimCampaigns: false,
  })
  assert.equal(readOptions({ redeemThreshold: "abc" }).redeemThreshold, 10)
  assert.equal(readOptions({ redeemThreshold: 0 }).redeemThreshold, 10)
})

test("config hook registers provider name and keeps a user rename", async () => {
  const { hooks } = hooksWith()
  const cfg = { provider: {} }
  await hooks.config(cfg)
  assert.equal(cfg.provider.agentscope.name, "AgentScope Platform")

  const renamed = { provider: { agentscope: { name: "我的平台" } } }
  await hooks.config(renamed)
  assert.equal(renamed.provider.agentscope.name, "我的平台")
})

test("authorize: account+password login stores tokens and password", async () => {
  const routes = [
    [
      "POST /api/v1/auth/login",
      ok({ accessToken: "at-1", refreshToken: "rt-1", expiresIn: 7200 }),
    ],
    ["GET /api/v1/auth/userinfo", ok({ id: "uid-1", username: "user_abc", account: "codeyoyo@sohu.com" })],
  ]
  const { hooks } = hooksWith({ routes })
  const method = hooks.auth.methods[0]
  const res = await method.authorize({ account: "codeyoyo@sohu.com", password: "secret" })
  assert.equal(res.type, "success")
  assert.equal(res.access, "at-1")
  assert.equal(res.refresh, "rt-1")
  assert.equal(res.accountId, "codeyoyo@sohu.com")
  assert.equal(res.uid, "uid-1")
  assert.equal(res.username, "user_abc")
  assert.equal(res.password, "secret")
  assert.equal(res.expires, NOW + 7200_000)
})

test("authorize: bad credentials return failed", async () => {
  const routes = [["POST /api/v1/auth/login", fail(401, "ASP.AUTH.UNAUTHORIZED", "invalid credentials")]]
  const { hooks } = hooksWith({ routes })
  const res = await hooks.auth.methods[0].authorize({ account: "a@b.c", password: "x" })
  assert.equal(res.type, "failed")
  assert.match(res.error, /invalid credentials/)
})

test("refresh rotates the token pair", async () => {
  const routes = [
    ["POST /api/v1/auth/refresh", ok({ accessToken: "at-2", refreshToken: "rt-2", expiresIn: 7200 })],
  ]
  const { hooks, calls } = hooksWith({ routes })
  const out = await hooks.auth.refresh(baseAuth())
  assert.deepEqual(out, { access: "at-2", refresh: "rt-2", expires: NOW + 7200_000 })
  const body = JSON.parse(calls[0].init.body)
  assert.deepEqual(body, { refreshToken: "refresh-1" })
})

test("refresh: refused refresh token throws signIn expired", async () => {
  const routes = [
    ["POST /api/v1/auth/refresh", fail(401, "ASP.AUTH.UNAUTHORIZED", "invalid refresh token")],
  ]
  const { hooks } = hooksWith({ routes })
  await assert.rejects(
    () => hooks.auth.refresh(baseAuth()),
    (e) => e.signIn === "expired"
  )
})

test("checkin: already signed in today -> done, still redeems when above threshold", async () => {
  const routes = [
    ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 12 }))],
    ["POST /api/v1/users/me/credits/redeem", ok({ ok: true })],
  ]
  const { hooks, calls } = hooksWith({ routes })
  const res = await hooks.auth.checkin(async () => baseAuth())
  assert.equal(res.outcome, "done")
  assert.equal(res.credit, undefined)
  const redeemCall = calls.find((c) => c.key.startsWith("POST /api/v1/users/me/credits/redeem"))
  assert.ok(redeemCall, "redeem should be called")
  assert.deepEqual(JSON.parse(redeemCall.init.body), { amount: 12 })
  assert.match(res.message, /已兑换 12 贡献值/)
})

test("checkin: no daily login yet -> password login, then claimed", async () => {
  let loggedIn = false
  const routes = [
    [
      "GET /api/v1/community/me/contribution/events",
      () => ok(eventsBody(loggedIn)),
    ],
    [
      "POST /api/v1/auth/login",
      () => {
        loggedIn = true
        return ok({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 7200 })
      },
    ],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 1 }))],
    ["GET /api/v1/users/me/credits/campaigns", ok({ items: [] })],
  ]
  const { hooks, saved, calls } = hooksWith({ routes })
  const res = await hooks.auth.checkin(async () => baseAuth())
  assert.equal(res.outcome, "claimed")
  assert.equal(res.credit, 1)
  assert.ok(calls.some((c) => c.key.startsWith("POST /api/v1/auth/login")))
  // rotated tokens saved back to the account
  assert.equal(saved.length, 1)
  assert.equal(saved[0].body.access, "at-new")
  assert.equal(saved[0].body.refresh, "rt-new")
  assert.equal(saved[0].body.password, "secret")
  assert.equal(saved[0].path.id, "agentscope")
})

test("checkin: claims claimable campaigns and ignores claimed ones", async () => {
  const routes = [
    ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
    [
      "GET /api/v1/users/me/credits/campaigns",
      ok({
        items: [
          { code: "c1", name: "礼包一", credits: 100, claimable: true, claimed: false },
          { code: "c2", name: "礼包二", credits: 50, claimable: false, claimed: false, status: "ended" },
          { code: "c3", name: "礼包三", credits: 30, claimable: true, claimed: true },
        ],
      }),
    ],
    ["POST /api/v1/users/me/credits/campaigns/c1/claim", ok({})],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 0 }))],
  ]
  const { hooks, calls } = hooksWith({ routes })
  const res = await hooks.auth.checkin(async () => baseAuth())
  assert.equal(res.outcome, "done")
  const claimCalls = calls.filter((c) => c.key.includes("/campaigns/") && c.key.includes("/claim"))
  assert.equal(claimCalls.length, 1)
  assert.ok(claimCalls[0].key.includes("/campaigns/c1/claim"))
  assert.match(res.message, /礼包一 \+100 Credits/)
})

test("checkin: below threshold does not redeem", async () => {
  const routes = [
    ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 9 }))],
  ]
  const { hooks, calls } = hooksWith({ routes })
  const res = await hooks.auth.checkin(async () => baseAuth())
  assert.equal(res.outcome, "done")
  assert.ok(!calls.some((c) => c.key.startsWith("POST /api/v1/users/me/credits/redeem")))
  assert.match(res.message, /可兑换贡献值 9（达到 10 自动兑换）/)
})

test("checkin: custom threshold and autoRedeem off are honoured", async () => {
  const routes = [
    ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 30 }))],
    ["POST /api/v1/users/me/credits/redeem", ok({})],
  ]
  const { hooks, calls } = hooksWith({ routes, options: { redeemThreshold: 50 } })
  let res = await hooks.auth.checkin(async () => baseAuth())
  assert.ok(!calls.some((c) => c.key.startsWith("POST /api/v1/users/me/credits/redeem")))
  assert.match(res.message, /达到 50 自动兑换/)

  const off = hooksWith({
    routes: [
      ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
      ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 99 }))],
    ],
    options: { autoRedeem: false },
  })
  res = await off.hooks.auth.checkin(async () => baseAuth())
  assert.match(res.message, /自动兑换已关闭/)
  assert.ok(!off.calls.some((c) => c.key.startsWith("POST /api/v1/users/me/credits/redeem")))
})

test("checkin: redeem is capped by daily remaining and redeem_max", async () => {
  const routes = [
    ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
    [
      "GET /api/v1/users/me/credits",
      ok(creditsBody({ redeemable_score: 80, daily_redeem_remaining: 15, redeem_max: 5000 })),
    ],
    ["POST /api/v1/users/me/credits/redeem", ok({})],
  ]
  const { hooks, calls } = hooksWith({ routes })
  await hooks.auth.checkin(async () => baseAuth())
  const redeemCall = calls.find((c) => c.key.startsWith("POST /api/v1/users/me/credits/redeem"))
  assert.deepEqual(JSON.parse(redeemCall.init.body), { amount: 15 })
})

test("checkin: expired access token is refreshed before use", async () => {
  const routes = [
    ["POST /api/v1/auth/refresh", ok({ accessToken: "at-fresh", refreshToken: "rt-fresh", expiresIn: 7200 })],
    ["GET /api/v1/community/me/contribution/events", ok(eventsBody(true))],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 0 }))],
  ]
  const { hooks, calls, saved } = hooksWith({ routes })
  const res = await hooks.auth.checkin(async () => baseAuth({ expires: NOW - 1000 }))
  assert.equal(res.outcome, "done")
  assert.ok(calls.some((c) => c.key.startsWith("POST /api/v1/auth/refresh")))
  assert.equal(saved.at(-1).body.access, "at-fresh")
})

test("checkin: 401 on first call triggers refresh and retry", async () => {
  let first = true
  const routes = [
    [
      "GET /api/v1/community/me/contribution/events",
      () => {
        if (first) {
          first = false
          return fail(401, "ASP.AUTH.TOKEN_EXPIRED", "token expired")
        }
        return ok(eventsBody(true))
      },
    ],
    ["POST /api/v1/auth/refresh", ok({ accessToken: "at-2", refreshToken: "rt-2", expiresIn: 7200 })],
    ["GET /api/v1/users/me/credits", ok(creditsBody({ redeemable_score: 0 }))],
  ]
  const { hooks } = hooksWith({ routes })
  const res = await hooks.auth.checkin(async () => baseAuth())
  assert.equal(res.outcome, "done")
})

test("checkin: no credentials -> failed", async () => {
  const { hooks } = hooksWith()
  const res = await hooks.auth.checkin(async () => null)
  assert.equal(res.outcome, "failed")
})

test("usage: returns Credits balance and redeemable contribution points", async () => {
  const routes = [
    ["GET /api/v1/users/me/credits", ok(creditsBody({ balance_credits: 1235.5, redeemable_score: 3, lifetime_score: 29 }))],
  ]
  const { hooks } = hooksWith({ routes })
  const out = await hooks.auth.usage(async () => baseAuth())
  assert.equal(out.user, "codeyoyo@sohu.com")
  assert.equal(out.balance, "1235.5 Credits")
  assert.equal(out.windows[0].name, "Credits 余额")
  assert.equal(out.windows[0].balance, 1235.5)
  assert.equal(out.windows[1].balance, 3)
  assert.match(out.windows[1].display, /累计 29/)
})

test("usage: failure degrades with signIn kept", async () => {
  const routes = [["GET /api/v1/users/me/credits", fail(500, "ASP.UPSTREAM.ERROR", "boom")]]
  const { hooks } = hooksWith({ routes })
  const out = await hooks.auth.usage(async () => baseAuth())
  assert.match(out.error, /boom/)
  assert.equal(out.signIn, "kept")
})
