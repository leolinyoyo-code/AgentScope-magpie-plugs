import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createApi, beijingDayKey, beijingClock } from "../engine/api.mjs"
import { loadAccounts, publicAccount, isAgentscopeKey } from "../engine/accounts.mjs"
import { saveAccountTokens, backupAuthFile } from "../engine/store.mjs"
import { runCheckin, readRunnerOptions, makeSession } from "../engine/runner.mjs"
import { normalizeSettings, isDue } from "../engine/schedule.mjs"

const NOW = Date.UTC(2026, 11, 16, 9, 0, 0) // 北京 2026-12-16 17:00
const TODAY = "2026-12-16"

function tmpCfg(obj) {
  const dir = mkdtempSync(join(tmpdir(), "ag-test-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(obj, null, 2))
  return dir
}

function acct(over = {}) {
  return {
    acctKey: "agentscope",
    accountId: "codeyoyo@sohu.com",
    email: "codeyoyo@sohu.com",
    username: "user_x",
    uid: "uid-1",
    access: "at-1",
    refresh: "rt-1",
    expires: NOW + 3600_000,
    password: "secret",
    hasPassword: true,
    type: "oauth",
    ...over,
  }
}

function fakeApi(handlers) {
  const calls = []
  const make = (name) => async (...args) => {
    calls.push({ name, args })
    const h = handlers[name]
    if (!h) throw new Error(`unexpected api call ${name}`)
    return typeof h === "function" ? h(...args) : h
  }
  return {
    calls,
    api: {
      login: make("login"),
      refresh: make("refresh"),
      credits: make("credits"),
      campaigns: make("campaigns"),
      claimCampaign: make("claimCampaign"),
      redeem: make("redeem"),
      contributionEvents: make("contributionEvents"),
    },
  }
}

test("beijingDayKey / beijingClock", () => {
  assert.equal(beijingDayKey(Date.UTC(2026, 11, 16, 15, 59, 59)), "2026-12-16")
  assert.equal(beijingDayKey(Date.UTC(2026, 11, 16, 16, 0, 0)), "2026-12-17")
  assert.equal(beijingClock(NOW), "17:00")
})

test("isAgentscopeKey and loadAccounts only pick agentscope* entries", () => {
  assert.ok(isAgentscopeKey("agentscope"))
  assert.ok(isAgentscopeKey("agentscope#33j515"))
  assert.ok(!isAgentscopeKey("agentscope-tasks"))
  assert.ok(!isAgentscopeKey("workbuddy"))

  const dir = tmpCfg({
    agentscope: { accountId: "a@x.com", email: "a@x.com", access: "at", refresh: "rt", expires: 123, password: "p", uid: "u1" },
    "agentscope#33j515": { accountId: "b@x.com", email: "b@x.com", access: "at2", refresh: "rt2", expires: 456, password: "p2", uid: "u2" },
    workbuddy: { accountId: "wb", access: "x" },
    "foo#abc": { accountId: "foo" },
  })
  const res = loadAccounts(dir)
  assert.equal(res.ok, true)
  assert.equal(res.accounts.length, 2)
  assert.equal(res.accounts[0].acctKey, "agentscope")
  assert.equal(res.accounts[1].acctKey, "agentscope#33j515")
  const pub = publicAccount(res.accounts[0])
  assert.equal(pub.password, undefined)
  assert.equal(pub.access, undefined)
  assert.equal(pub.hasPassword, true)
})

test("loadAccounts reports missing / broken file", () => {
  const dir = mkdtempSync(join(tmpdir(), "ag-test-"))
  const r = loadAccounts(dir)
  assert.equal(r.ok, false)
  assert.match(r.error, /ENOENT|no such/i)
  writeFileSync(join(dir, "plugin-auth.json"), "{broken")
  const r2 = loadAccounts(dir)
  assert.equal(r2.ok, false)
})

test("saveAccountTokens only patches token fields and keeps siblings", () => {
  const dir = tmpCfg({
    agentscope: { accountId: "a@x.com", access: "old", refresh: "old-rt", expires: 1, password: "p", custom: "keep" },
    "agentscope#b": { accountId: "b@x.com", access: "b", refresh: "b-rt", expires: 2 },
    workbuddy: { access: "wb", refresh: "wb-rt" },
  })
  const res = saveAccountTokens(dir, "agentscope", { access: "new", refresh: "new-rt", expires: 999 })
  assert.equal(res.ok, true)
  const data = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
  assert.equal(data.agentscope.access, "new")
  assert.equal(data.agentscope.refresh, "new-rt")
  assert.equal(data.agentscope.expires, 999)
  assert.equal(data.agentscope.password, "p")
  assert.equal(data.agentscope.custom, "keep")
  assert.equal(data["agentscope#b"].access, "b")
  assert.equal(data.workbuddy.access, "wb")
})

test("saveAccountTokens refuses unknown account", () => {
  const dir = tmpCfg({ agentscope: { access: "a" } })
  const res = saveAccountTokens(dir, "agentscope#nope", { access: "x" })
  assert.equal(res.ok, false)
})

test("backupAuthFile copies the file", () => {
  const dir = tmpCfg({ agentscope: { access: "a" } })
  const target = backupAuthFile(dir, "unit-test")
  assert.ok(target && existsSync(target))
  assert.equal(readFileSync(target, "utf8"), readFileSync(join(dir, "plugin-auth.json"), "utf8"))
})

test("readRunnerOptions defaults", () => {
  assert.deepEqual(readRunnerOptions(undefined), {
    redeemThreshold: 10,
    autoRedeem: true,
    autoClaimCampaigns: true,
  })
  assert.equal(readRunnerOptions({ redeemThreshold: 25 }).redeemThreshold, 25)
  assert.equal(readRunnerOptions({ autoRedeem: false }).autoRedeem, false)
})

test("runCheckin: already logged in today -> done, redeems above threshold", async () => {
  const saved = []
  const { api, calls } = fakeApi({
    contributionEvents: { items: [{ action: "daily_login", points: 1, score_date: TODAY }] },
    credits: { balance_credits: 1000, redeemable_score: 12, lifetime_score: 20, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 5000 },
    redeem: { ok: true },
  })
  const r = await runCheckin(acct(), {
    api,
    now: () => NOW,
    saveTokens: async (a) => saved.push(a),
    options: {},
  })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 0)
  const redeemCall = calls.find((c) => c.name === "redeem")
  assert.deepEqual(redeemCall.args, ["at-1", 12])
  assert.match(r.message, /已兑换 12 贡献值/)
  assert.equal(saved.length, 0)
})

test("runCheckin: not logged in today -> password login, then claimed", async () => {
  let logged = false
  const saved = []
  const { api, calls } = fakeApi({
    contributionEvents: () => ({ items: logged ? [{ action: "daily_login", points: 1, score_date: TODAY }] : [] }),
    login: (account, password) => {
      logged = true
      assert.equal(account, "codeyoyo@sohu.com")
      assert.equal(password, "secret")
      return { accessToken: "at-new", refreshToken: "rt-new", expiresIn: 7200 }
    },
    credits: { balance_credits: 1000, redeemable_score: 1, lifetime_score: 20, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 5000 },
    campaigns: { items: [] },
  })
  const r = await runCheckin(acct(), { api, now: () => NOW, saveTokens: async (a) => saved.push(a), options: {} })
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 1)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].access, "at-new")
  assert.equal(saved[0].refresh, "rt-new")
  // credits called with the NEW access token
  const creditsCall = calls.find((c) => c.name === "credits")
  assert.equal(creditsCall.args[0], "at-new")
})

test("runCheckin: claims claimable campaigns only", async () => {
  const { api, calls } = fakeApi({
    contributionEvents: { items: [{ action: "daily_login", score_date: TODAY }] },
    campaigns: {
      items: [
        { code: "c1", name: "礼包一", credits: 100, claimable: true, claimed: false },
        { code: "c2", name: "礼包二", credits: 50, claimable: false, claimed: false },
        { code: "c3", name: "礼包三", credits: 30, claimable: true, claimed: true },
      ],
    },
    claimCampaign: { ok: true },
    credits: { balance_credits: 1000, redeemable_score: 0, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 5000 },
  })
  const r = await runCheckin(acct(), { api, now: () => NOW, options: {} })
  const claimCalls = calls.filter((c) => c.name === "claimCampaign")
  assert.equal(claimCalls.length, 1)
  assert.equal(claimCalls[0].args[1], "c1")
  assert.match(r.message, /礼包一 \+100/)
})

test("runCheckin: below threshold no redeem; autoRedeem off honoured", async () => {
  const h = () => ({
    contributionEvents: { items: [{ action: "daily_login", score_date: TODAY }] },
    credits: { balance_credits: 1000, redeemable_score: 9, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 5000 },
  })
  let fake = fakeApi(h())
  let r = await runCheckin(acct(), { api: fake.api, now: () => NOW, options: {} })
  assert.ok(!fake.calls.some((c) => c.name === "redeem"))
  assert.match(r.message, /达到 10 自动兑换/)

  fake = fakeApi(h())
  r = await runCheckin(acct(), { api: fake.api, now: () => NOW, options: { autoRedeem: false } })
  assert.ok(!fake.calls.some((c) => c.name === "redeem"))
  assert.match(r.message, /自动兑换已关闭/)
})

test("runCheckin: custom threshold + redeem capped by remaining", async () => {
  const { api, calls } = fakeApi({
    contributionEvents: { items: [{ action: "daily_login", score_date: TODAY }] },
    credits: { balance_credits: 1000, redeemable_score: 80, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 15 },
    redeem: {},
  })
  const r = await runCheckin(acct(), { api, now: () => NOW, options: { redeemThreshold: 50 } })
  const redeemCall = calls.find((c) => c.name === "redeem")
  assert.deepEqual(redeemCall.args, ["at-1", 15])
  assert.match(r.message, /已兑换 15 贡献值/)
})

test("runCheckin: expired access token refreshes first and saves rotated pair", async () => {
  const saved = []
  const { api, calls } = fakeApi({
    refresh: { accessToken: "at-2", refreshToken: "rt-2", expiresIn: 7200 },
    contributionEvents: { items: [{ action: "daily_login", score_date: TODAY }] },
    credits: { balance_credits: 1000, redeemable_score: 0, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 5000 },
  })
  const r = await runCheckin(acct({ expires: NOW - 1000 }), {
    api,
    now: () => NOW,
    saveTokens: async (a) => saved.push(a),
    options: {},
  })
  assert.equal(r.outcome, "done")
  assert.ok(calls.some((c) => c.name === "refresh"))
  assert.equal(saved.at(-1).access, "at-2")
  assert.equal(saved.at(-1).refresh, "rt-2")
})

test("runCheckin: 401 on first call refreshes and retries", async () => {
  let first = true
  const { api } = fakeApi({
    contributionEvents: () => {
      if (first) {
        first = false
        const e = new Error("token expired")
        e.signIn = "expired"
        throw e
      }
      return { items: [{ action: "daily_login", score_date: TODAY }] }
    },
    refresh: { accessToken: "at-2", refreshToken: "rt-2", expiresIn: 7200 },
    credits: { balance_credits: 1000, redeemable_score: 0, redeem_min: 10, redeem_max: 5000, daily_redeem_remaining: 5000 },
  })
  const r = await runCheckin(acct(), { api, now: () => NOW, options: {} })
  assert.equal(r.outcome, "done")
})

test("runCheckin: no credentials -> failed; missing password -> failed", async () => {
  const { api } = fakeApi({})
  let r = await runCheckin(acct({ access: "", refresh: "" }), { api, now: () => NOW, options: {} })
  assert.equal(r.outcome, "failed")

  const f = fakeApi({ contributionEvents: { items: [] } })
  r = await runCheckin(acct({ password: "" }), { api: f.api, now: () => NOW, options: {} })
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /缺少账号密码/)
})

test("runCheckin: login succeeds but no daily_login recorded -> failed with message", async () => {
  const { api } = fakeApi({
    contributionEvents: { items: [] },
    login: { accessToken: "at-new", refreshToken: "rt-new", expiresIn: 7200 },
  })
  const r = await runCheckin(acct(), { api, now: () => NOW, options: {} })
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /未查到今日 daily_login/)
})

test("normalizeSettings / isDue (Beijing time)", () => {
  const s = normalizeSettings({})
  assert.deepEqual(s, { enabled: true, at: "09:00", redeemThreshold: 10, autoRedeem: true, autoClaimCampaigns: true, gapMs: 1500 })
  assert.equal(normalizeSettings({ at: "25:00" }).at, "09:00")
  assert.equal(normalizeSettings({ redeemThreshold: 0 }).redeemThreshold, 10)

  const before = Date.UTC(2026, 11, 16, 0, 59, 0) // 北京 08:59
  const after = Date.UTC(2026, 11, 16, 1, 0, 0) // 北京 09:00
  assert.equal(isDue(s, before, null), false)
  assert.equal(isDue(s, after, null), true)
  assert.equal(isDue(s, after, "2026-12-16"), false) // already ran today
  assert.equal(isDue({ ...s, enabled: false }, after, null), false)
})

test("api client unwraps data and maps 401 to signIn expired", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.includes("/auth/login")) {
      return new Response(JSON.stringify({ data: { accessToken: "a", refreshToken: "r", expiresIn: 7200 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: { code: "ASP.AUTH.UNAUTHORIZED", message: "invalid credentials" } }), { status: 401 })
  }
  const api = createApi({ fetchImpl })
  const out = await api.login("a@b.c", "pw")
  assert.equal(out.accessToken, "a")
  assert.equal(JSON.parse(calls[0].init.body).account, "a@b.c")
  await assert.rejects(() => api.credits("bad"), (e) => e.signIn === "expired" && e.code === "ASP.AUTH.UNAUTHORIZED")
})
