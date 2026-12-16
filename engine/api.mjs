// AgentScope Platform (platform.agentscope.io) HTTP 客户端。
//
// 用到的接口：
//   POST /api/v1/auth/login                                {account, password} -> {accessToken, refreshToken, expiresIn}
//   POST /api/v1/auth/refresh                              {refreshToken}      -> {accessToken, refreshToken, expiresIn}
//   GET  /api/v1/auth/userinfo
//   GET  /api/v1/users/me/credits
//   GET  /api/v1/users/me/credits/campaigns
//   POST /api/v1/users/me/credits/campaigns/{code}/claim
//   POST /api/v1/users/me/credits/redeem                   {amount}
//   GET  /api/v1/community/me/contribution/events?page=1&page_size=20
//
// 平台响应统一包在 {data, meta, request_id} 里，错误为 {error:{code,message,...}}。
// 本模块只做纯 HTTP，不读写任何本地文件。

export const BASE_URL = "https://platform.agentscope.io"
const DEFAULT_TIMEOUT_MS = 20000

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", signIn = "" } = {}) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
    if (signIn) this.signIn = signIn
  }
}

const SIGN_IN_CODES = new Set([
  "ASP.AUTH.UNAUTHORIZED",
  "ASP.AUTH.UNAUTHENTICATED",
  "ASP.AUTH.TOKEN_EXPIRED",
  "ASP.AUTH.SESSION_EXPIRED",
])

export function createApi({ fetchImpl = globalThis.fetch, baseUrl = BASE_URL, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "")

  async function request(path, { method = "GET", token, body, signal } = {}) {
    const headers = { accept: "application/json" }
    if (token) headers.authorization = `Bearer ${token}`
    if (body !== undefined) headers["content-type"] = "application/json"

    const timeout = AbortSignal.timeout(timeoutMs)
    const merged = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout

    let res
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: merged,
      })
    } catch (e) {
      throw new ApiError(`请求 AgentScope 平台失败：${e?.message ?? e}`, { status: 0 })
    }

    const text = await res.text()
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }

    if (!res.ok) {
      const err = payload && typeof payload === "object" && payload.error ? payload.error : {}
      const code = typeof err.code === "string" ? err.code : ""
      const message = typeof err.message === "string" && err.message ? err.message : `HTTP ${res.status}`
      const signIn = res.status === 401 || SIGN_IN_CODES.has(code) ? "expired" : ""
      throw new ApiError(message, { status: res.status, code, signIn })
    }

    if (payload && typeof payload === "object" && "data" in payload) return payload.data
    return payload
  }

  return {
    request,
    login: (account, password, opts = {}) =>
      request("/api/v1/auth/login", { method: "POST", body: { account, password }, ...opts }),
    refresh: (refreshToken, opts = {}) =>
      request("/api/v1/auth/refresh", { method: "POST", body: { refreshToken }, ...opts }),
    userinfo: (token, opts = {}) => request("/api/v1/auth/userinfo", { token, ...opts }),
    credits: (token, opts = {}) => request("/api/v1/users/me/credits", { token, ...opts }),
    campaigns: (token, opts = {}) => request("/api/v1/users/me/credits/campaigns", { token, ...opts }),
    claimCampaign: (token, code, opts = {}) =>
      request(`/api/v1/users/me/credits/campaigns/${encodeURIComponent(code)}/claim`, {
        method: "POST",
        token,
        ...opts,
      }),
    redeem: (token, amount, opts = {}) =>
      request("/api/v1/users/me/credits/redeem", { method: "POST", token, body: { amount }, ...opts }),
    contributionEvents: (token, { page = 1, pageSize = 20 } = {}, opts = {}) =>
      request(`/api/v1/community/me/contribution/events?page=${page}&page_size=${pageSize}`, {
        token,
        ...opts,
      }),
  }
}

export function beijingDayKey(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

export function beijingClock(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000)
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`
}
