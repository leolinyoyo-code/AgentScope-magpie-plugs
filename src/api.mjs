// AgentScope Platform HTTP API client (https://platform.agentscope.io).
//
// Endpoints used by this plugin:
//   POST /api/v1/auth/login                               {account, password} -> {accessToken, refreshToken, expiresIn}
//   POST /api/v1/auth/refresh                             {refreshToken}      -> {accessToken, refreshToken, expiresIn}
//   GET  /api/v1/auth/userinfo
//   GET  /api/v1/users/me/credits
//   GET  /api/v1/users/me/credits/campaigns
//   POST /api/v1/users/me/credits/campaigns/{code}/claim
//   POST /api/v1/users/me/credits/redeem                  {amount}
//   GET  /api/v1/community/me/contribution/events?page=1&page_size=20
//
// Responses are wrapped as {data: ..., meta: ..., request_id: ...}; errors as
// {error: {code, message, retryable, type}, request_id}. apiRequest unwraps `data`.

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

export async function apiRequest(
  path,
  { method = "GET", token, body, signal, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}
) {
  const headers = { accept: "application/json" }
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers["content-type"] = "application/json"

  const timeout = AbortSignal.timeout(timeoutMs)
  const merged = signal ? AbortSignal.any([signal, timeout]) : timeout

  let res
  try {
    res = await fetchImpl(`${BASE_URL}${path}`, {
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
    const message =
      typeof err.message === "string" && err.message ? err.message : `HTTP ${res.status}`
    const signIn = res.status === 401 || SIGN_IN_CODES.has(code) ? "expired" : ""
    throw new ApiError(message, { status: res.status, code, signIn })
  }

  if (payload && typeof payload === "object" && "data" in payload) return payload.data
  return payload
}

export const api = {
  login(account, password, opts = {}) {
    return apiRequest("/api/v1/auth/login", {
      method: "POST",
      body: { account, password },
      ...opts,
    })
  },

  refresh(refreshToken, opts = {}) {
    return apiRequest("/api/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken },
      ...opts,
    })
  },

  userinfo(token, opts = {}) {
    return apiRequest("/api/v1/auth/userinfo", { token, ...opts })
  },

  credits(token, opts = {}) {
    return apiRequest("/api/v1/users/me/credits", { token, ...opts })
  },

  campaigns(token, opts = {}) {
    return apiRequest("/api/v1/users/me/credits/campaigns", { token, ...opts })
  },

  claimCampaign(token, code, opts = {}) {
    return apiRequest(
      `/api/v1/users/me/credits/campaigns/${encodeURIComponent(code)}/claim`,
      { method: "POST", token, ...opts }
    )
  },

  redeem(token, amount, opts = {}) {
    return apiRequest("/api/v1/users/me/credits/redeem", {
      method: "POST",
      token,
      body: { amount },
      ...opts,
    })
  },

  contributionEvents(token, { page = 1, pageSize = 20 } = {}, opts = {}) {
    return apiRequest(
      `/api/v1/community/me/contribution/events?page=${page}&page_size=${pageSize}`,
      { token, ...opts }
    )
  },
}
